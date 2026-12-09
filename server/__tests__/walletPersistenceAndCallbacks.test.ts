import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Firestore } from 'firebase-admin/firestore';

type DocMap = Record<string, Record<string, unknown>>;

const mockDocs: DocMap = {};

function resolveSentinels(val: unknown): unknown {
  if (val === null || val === undefined) return val;
  if (Array.isArray(val)) return val.map(resolveSentinels);
  if (typeof val === 'object') {
    const ctorName = (val as { constructor?: { name?: string } }).constructor?.name;
    if (ctorName === 'ServerTimestampTransform' || ctorName === 'FieldValue') {
      return new Date();
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = resolveSentinels(v);
      }
    }
    return out;
  }
  return val;
}

function createMockFirestore(docs: DocMap): Firestore {
  const makeDocRef = (docPath: string) => ({
    path: docPath,
    id: docPath.split('/').pop() ?? '',
    async get() {
      const data = docs[docPath];
      return {
        exists: Boolean(data),
        id: docPath.split('/').pop() ?? '',
        ref: makeDocRef(docPath),
        data: () => (data ? { ...data } : undefined),
      };
    },
    collection(subName: string) {
      return makeCollectionRef(`${docPath}/${subName}`);
    },
  });

  const makeCollectionRef = (prefix: string) => ({
    doc(id: string) {
      return makeDocRef(`${prefix}/${id}`);
    },
  });

  return {
    collection(name: string) {
      return makeCollectionRef(name);
    },
    async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      const stagedWrites: Array<
        | { type: 'set'; path: string; data: Record<string, unknown>; merge?: boolean }
        | { type: 'update'; path: string; data: Record<string, unknown> }
        | { type: 'delete'; path: string }
      > = [];

      const tx = {
        async get(target: { get: () => Promise<unknown> }) {
          return target.get();
        },
        set(ref: { path: string }, data: Record<string, unknown>, opts?: { merge?: boolean }) {
          stagedWrites.push({
            type: 'set',
            path: ref.path,
            data: resolveSentinels(data) as Record<string, unknown>,
            merge: opts?.merge,
          });
        },
        update(ref: { path: string }, data: Record<string, unknown>) {
          stagedWrites.push({
            type: 'update',
            path: ref.path,
            data: resolveSentinels(data) as Record<string, unknown>,
          });
        },
        delete(ref: { path: string }) {
          stagedWrites.push({ type: 'delete', path: ref.path });
        },
      };

      const result = await fn(tx);

      for (const op of stagedWrites) {
        if (op.type === 'delete') {
          delete docs[op.path];
        } else if (op.type === 'set') {
          if (op.merge && docs[op.path]) {
            docs[op.path] = { ...docs[op.path], ...op.data };
          } else {
            docs[op.path] = { ...op.data };
          }
        } else if (op.type === 'update') {
          docs[op.path] = { ...(docs[op.path] ?? {}), ...op.data };
        }
      }

      return result;
    },
  } as unknown as Firestore;
}

const TOKEN_USERS: Record<
  string,
  {
    uid: string;
    email: string;
    emailVerified: boolean;
    name: string;
    signInProvider: string;
  }
> = {
  'token-owner-a': {
    uid: 'owner_a_uid',
    email: 'ownera@bazaarflow.pk',
    emailVerified: true,
    name: 'Owner A',
    signInProvider: 'google.com',
  },
  'token-owner-b': {
    uid: 'owner_b_uid',
    email: 'ownerb@bazaarflow.pk',
    emailVerified: true,
    name: 'Owner B',
    signInProvider: 'google.com',
  },
};

vi.mock('../authMiddleware.ts', async () => {
  const actual = await vi.importActual<typeof import('../authMiddleware.ts')>('../authMiddleware.ts');
  return {
    ...actual,
    getFirebaseProjectId: () => 'bazaarflow-pos',
    attachOptionalAuth: async (
      req: import('../authMiddleware.ts').AuthenticatedRequest,
      _res: express.Response,
      next: express.NextFunction
    ) => {
      const header = req.headers.authorization;
      if (header?.startsWith('Bearer ')) {
        const user = TOKEN_USERS[header.slice(7).trim()];
        if (user) req.auth = user;
      }
      next();
    },
    requireAuth: async (
      req: import('../authMiddleware.ts').AuthenticatedRequest,
      res: express.Response,
      next: express.NextFunction
    ) => {
      if (req.auth?.uid) {
        next();
        return;
      }
      const header = req.headers.authorization;
      if (!header?.startsWith('Bearer ')) {
        res.status(401).json({ ok: false, error: 'Missing Bearer token.' });
        return;
      }
      const user = TOKEN_USERS[header.slice(7).trim()];
      if (!user) {
        res.status(401).json({ ok: false, error: 'Invalid Bearer token.' });
        return;
      }
      req.auth = user;
      next();
    },
  };
});

vi.mock('../firebaseAdmin.ts', () => ({
  getAdminDb: () => createMockFirestore(mockDocs),
}));

import { attachOptionalAuth } from '../authMiddleware.ts';
import { createApiRouter } from '../apiRouter.ts';
import { buildWalletSecureHash } from '../walletService.ts';

function buildFreshTestApp() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api', attachOptionalAuth, createApiRouter());
  return app;
}

function seedFixtures() {
  for (const key of Object.keys(mockDocs)) {
    delete mockDocs[key];
  }
  const futureExpiry = Date.now() + 30 * 86_400_000;

  mockDocs['stores/store_a'] = {
    ownerId: 'owner_a_uid',
    name: 'Karachi Biryani House',
    businessType: 'restaurant',
    subscriptionStatus: 'active',
    subscriptionExpiresAt: futureExpiry,
  };

  mockDocs['stores/store_b'] = {
    ownerId: 'owner_b_uid',
    name: 'Lahore Mart',
    businessType: 'retail',
    subscriptionStatus: 'active',
    subscriptionExpiresAt: futureExpiry,
  };

  mockDocs['stores/store_a/sales/sale_linked_1'] = {
    ownerId: 'owner_a_uid',
    storeId: 'store_a',
    total: 2000,
    status: 'completed',
    digitalPaymentStatus: 'pending',
  };
}

describe('Persistent Wallet Transactions, Webhook Idempotency & Order Sync', () => {
  beforeEach(() => {
    seedFixtures();
  });

  it('persists txn in Firestore across server restarts and handles valid HMAC callback + linked sale sync', async () => {
    const prevSecret = process.env.JAZZCASH_INTEGRITY_SALT;
    const secret = crypto.randomBytes(16).toString('hex');
    process.env.JAZZCASH_INTEGRITY_SALT = secret;

    try {
      const app1 = buildFreshTestApp();
      const initRes = await request(app1)
        .post('/api/payments/initiate')
        .set('Authorization', 'Bearer token-owner-a')
        .send({
          provider: 'jazzcash',
          environment: 'sandbox',
          storeId: 'store_a',
          storeName: 'Karachi Biryani House',
          amount: 2000,
          currency: 'PKR',
          saleId: 'sale_linked_1',
        });

      expect(initRes.status).toBe(200);
      const txnRef = initRes.body.txnRef as string;
      expect(mockDocs[`stores/store_a/walletTransactions/${txnRef}`]).toMatchObject({
        txnRef,
        storeId: 'store_a',
        saleId: 'sale_linked_1',
        amount: 2000,
        status: 'pending',
      });
      expect(mockDocs[`walletTxnIndex/${txnRef}`]).toMatchObject({
        txnRef,
        storeId: 'store_a',
      });

      // Simulate fresh server instance after restart
      const app2 = buildFreshTestApp();
      const checkRes = await request(app2)
        .post('/api/payments/verify')
        .set('Authorization', 'Bearer token-owner-a')
        .send({
          storeId: 'store_a',
          provider: 'jazzcash',
          environment: 'sandbox',
          txnRef,
          action: 'check',
        });
      expect(checkRes.status).toBe(200);
      expect(checkRes.body.status).toBe('pending');

      // Valid HMAC callback for Rs. 2,000 (200000 paisa)
      const fields = {
        pp_TxnRefNo: txnRef,
        pp_ResponseCode: '000',
        pp_Amount: '200000',
        pp_MobileNumber: '03001234567',
      };
      const sig = buildWalletSecureHash(fields, secret);
      const cbRes = await request(app2)
        .post('/api/payments/callback/jazzcash')
        .send({ ...fields, pp_SecureHash: sig });

      expect(cbRes.status).toBe(200);
      expect(cbRes.body).toMatchObject({
        ok: true,
        idempotent: false,
        txnRef,
        status: 'paid',
        saleId: 'sale_linked_1',
      });

      const savedTxn = mockDocs[`stores/store_a/walletTransactions/${txnRef}`];
      expect(savedTxn.status).toBe('paid');
      expect(typeof savedTxn.paidAt).toBe('string');

      const linkedSale = mockDocs['stores/store_a/sales/sale_linked_1'];
      expect(linkedSale.digitalProvider).toBe('jazzcash');
      expect(linkedSale.digitalTxnRef).toBe(txnRef);
      expect(linkedSale.digitalPaymentStatus).toBe('paid');
      expect(linkedSale.digitalPayerMobile).toBe('03001234567');
      expect(linkedSale.digitalPaidAt).toBe(savedTxn.paidAt);

      // Duplicate callbacks (hit 2 more times) -> strict idempotent 200 without mutating paidAt
      const originalPaidAt = savedTxn.paidAt;
      const dup1 = await request(app2)
        .post('/api/payments/callback/jazzcash')
        .send({ ...fields, pp_SecureHash: sig });
      const dup2 = await request(app2)
        .post('/api/payments/callback/jazzcash')
        .send({ ...fields, pp_SecureHash: sig });

      expect(dup1.status).toBe(200);
      expect(dup1.body.idempotent).toBe(true);
      expect(dup2.status).toBe(200);
      expect(dup2.body.idempotent).toBe(true);
      expect(mockDocs[`stores/store_a/walletTransactions/${txnRef}`].paidAt).toBe(originalPaidAt);
    } finally {
      if (prevSecret === undefined) {
        delete process.env.JAZZCASH_INTEGRITY_SALT;
      } else {
        process.env.JAZZCASH_INTEGRITY_SALT = prevSecret;
      }
    }
  });

  it('rejects tampered callback amount with 400 and flags amountMismatchWarning', async () => {
    const prevSecret = process.env.EASYPAISA_HASH_KEY;
    const secret = crypto.randomBytes(16).toString('hex');
    process.env.EASYPAISA_HASH_KEY = secret;

    try {
      const app = buildFreshTestApp();
      const initRes = await request(app)
        .post('/api/payments/initiate')
        .set('Authorization', 'Bearer token-owner-a')
        .send({
          provider: 'easypaisa',
          environment: 'sandbox',
          storeId: 'store_a',
          storeName: 'Karachi Biryani House',
          amount: 2000,
          currency: 'PKR',
          saleId: 'sale_linked_1',
        });

      const txnRef = initRes.body.txnRef as string;

      // Tampered amount: Rs. 10 instead of Rs. 2,000 (even with valid HMAC)
      const fields = {
        orderRefNum: txnRef,
        responseCode: '0000',
        transactionAmount: '10.00',
      };
      const sig = buildWalletSecureHash(fields, secret);
      const cbRes = await request(app)
        .post('/api/payments/callback/easypaisa')
        .send({ ...fields, secureHash: sig });

      expect(cbRes.status).toBe(400);
      expect(cbRes.body.ok).toBe(false);

      const savedTxn = mockDocs[`stores/store_a/walletTransactions/${txnRef}`];
      expect(savedTxn.status).toBe('pending');
      expect(savedTxn.amountMismatchWarning).toBe(true);
      expect(String(savedTxn.mismatchDetails)).toContain('2000.00');
      expect(mockDocs['stores/store_a/sales/sale_linked_1'].digitalPaymentStatus).toBe('pending');
    } finally {
      if (prevSecret === undefined) {
        delete process.env.EASYPAISA_HASH_KEY;
      } else {
        process.env.EASYPAISA_HASH_KEY = prevSecret;
      }
    }
  });

  it('blocks cross-store verify with uniform 403 and forbids simulate actions in production mode', async () => {
    const app = buildFreshTestApp();

    const prodInit = await request(app)
      .post('/api/payments/initiate')
      .set('Authorization', 'Bearer token-owner-a')
      .send({
        provider: 'jazzcash',
        environment: 'production',
        storeId: 'store_a',
        storeName: 'Karachi Biryani House',
        amount: 750,
        currency: 'PKR',
      });
    expect(prodInit.status).toBe(200);
    const txnRef = prodInit.body.txnRef as string;

    // Cross-store verify probe -> 403
    const crossVerify = await request(app)
      .post('/api/payments/verify')
      .set('Authorization', 'Bearer token-owner-b')
      .send({
        storeId: 'store_b',
        provider: 'jazzcash',
        environment: 'production',
        txnRef,
        action: 'check',
      });
    expect(crossVerify.status).toBe(403);

    // Production simulate_paid blocked even if caller spoofs environment: 'sandbox' -> 400
    const spoofedSim = await request(app)
      .post('/api/payments/verify')
      .set('Authorization', 'Bearer token-owner-a')
      .send({
        storeId: 'store_a',
        provider: 'jazzcash',
        environment: 'sandbox',
        txnRef,
        action: 'simulate_paid',
      });
    expect(spoofedSim.status).toBe(400);
    expect(mockDocs[`stores/store_a/walletTransactions/${txnRef}`].status).toBe('pending');
  });

  it('enforces read-only client access on walletTransactions and full server-only lock on walletTxnIndex in firestore.rules', () => {
    const rules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
    expect(rules).toContain('match /walletTransactions/{txnRef}');
    expect(rules).toContain('allow list: if false;');
    expect(rules).toContain('allow write: if false;');
    expect(rules).toContain('match /walletTxnIndex/{txnRef}');
    expect(rules).toContain('allow read, write: if false;');
  });
});
