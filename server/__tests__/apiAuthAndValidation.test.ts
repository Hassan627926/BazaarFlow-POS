import crypto from 'node:crypto';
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
  'token-counter-active': {
    uid: 'counter_uid_1',
    email: 'cashier1@bazaarflow.pk',
    emailVerified: true,
    name: 'Cashier 1',
    signInProvider: 'password',
  },
  'token-counter-revoked': {
    uid: 'counter_revoked_uid',
    email: 'revoked@bazaarflow.pk',
    emailVerified: true,
    name: 'Revoked Cashier',
    signInProvider: 'password',
  },
  'token-waiter-settle': {
    uid: 'waiter_settle_uid',
    email: 'waiter1@bazaarflow.pk',
    emailVerified: true,
    name: 'Waiter Settle',
    signInProvider: 'google.com',
  },
  'token-waiter-nosettle': {
    uid: 'waiter_nosettle_uid',
    email: 'waiter2@bazaarflow.pk',
    emailVerified: true,
    name: 'Waiter NoSettle',
    signInProvider: 'google.com',
  },
};

vi.mock('../authMiddleware.ts', async () => {
  const actual = await vi.importActual<typeof import('../authMiddleware.ts')>('../authMiddleware.ts');
  return {
    ...actual,
    getFirebaseProjectId: () => 'bazaarflow-pos',
    verifyFirebaseIdToken: async (token: string) => {
      const user = TOKEN_USERS[token];
      if (!user) {
        throw new Error('Invalid test token');
      }
      return user;
    },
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
import { createGlobalApiLimiter } from '../rateLimiters.ts';
import { buildWalletSecureHash } from '../walletService.ts';

function buildTestApp() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api', attachOptionalAuth, createGlobalApiLimiter(), createApiRouter());
  return app;
}

function seedBaseFixtures() {
  for (const key of Object.keys(mockDocs)) {
    delete mockDocs[key];
  }

  const futureExpiry = Date.now() + 30 * 86_400_000;
  const pastExpiry = Date.now() - 86_400_000;

  mockDocs['stores/store_a'] = {
    ownerId: 'owner_a_uid',
    name: 'Store A Restaurant',
    businessType: 'restaurant',
    allowWaiterApp: true,
    subscriptionStatus: 'active',
    subscriptionExpiresAt: futureExpiry,
  };

  mockDocs['stores/store_b'] = {
    ownerId: 'owner_b_uid',
    name: 'Store B Retail',
    businessType: 'retail',
    subscriptionStatus: 'active',
    subscriptionExpiresAt: futureExpiry,
  };

  mockDocs['stores/store_expired'] = {
    ownerId: 'owner_a_uid',
    name: 'Expired Store',
    businessType: 'retail',
    subscriptionStatus: 'active',
    subscriptionExpiresAt: pastExpiry,
  };

  mockDocs['stores/store_a/counterMembers/counter_uid_1'] = {
    active: true,
    accessId: 'acc_counter_1',
  };
  mockDocs['counterAccess/acc_counter_1'] = {
    storeId: 'store_a',
    active: true,
    counterEmail: 'cashier1@bazaarflow.pk',
  };

  mockDocs['stores/store_a/counterMembers/counter_revoked_uid'] = {
    active: false,
    accessId: 'acc_counter_revoked',
  };
  mockDocs['counterAccess/acc_counter_revoked'] = {
    storeId: 'store_a',
    active: false,
    counterEmail: 'revoked@bazaarflow.pk',
  };

  mockDocs['stores/store_a/waiterMembers/waiter_settle_uid'] = {
    active: true,
    accessId: 'acc_waiter_settle',
  };
  mockDocs['waiterAccess/acc_waiter_settle'] = {
    storeId: 'store_a',
    active: true,
    waiterEmail: 'waiter1@bazaarflow.pk',
    canSettleBills: true,
  };

  mockDocs['stores/store_a/waiterMembers/waiter_nosettle_uid'] = {
    active: true,
    accessId: 'acc_waiter_nosettle',
  };
  mockDocs['waiterAccess/acc_waiter_nosettle'] = {
    storeId: 'store_a',
    active: true,
    waiterEmail: 'waiter2@bazaarflow.pk',
    canSettleBills: false,
  };

  mockDocs['walletTxnIndex/JC-261209010101-TEST'] = {
    txnRef: 'JC-261209010101-TEST',
    storeId: 'store_a',
    provider: 'jazzcash',
    environment: 'sandbox',
  };
  mockDocs['stores/store_a/walletTransactions/JC-261209010101-TEST'] = {
    txnRef: 'JC-261209010101-TEST',
    provider: 'jazzcash',
    environment: 'sandbox',
    mode: 'sandbox_simulated',
    storeId: 'store_a',
    storeName: 'Store A Restaurant',
    amount: 500,
    currency: 'PKR',
    status: 'pending',
    qrData: 'bazaarflow-pay://jazzcash?ref=JC-261209010101-TEST',
  };
}

const VALID_FBR_REPORT_PAYLOAD = {
  storeId: 'store_a',
  storeName: 'Store A Restaurant',
  saleId: 'sale_1001',
  invoiceNumber: 'INV-1001',
  environment: 'sandbox',
  posId: '900101',
  taxRate: 16,
  taxAmount: 32,
  subtotal: 200,
  discount: 0,
  total: 232,
  paymentMethod: 'cash',
  status: 'completed',
  items: [
    {
      productId: 'prod_1',
      name: 'Zinger Burger',
      quantity: 2,
      unitPrice: 100,
      lineTotal: 200,
    },
  ],
};

describe('API Multi-Tenant Store Authorization, Zod Validation & Rate Limiting', () => {
  beforeEach(() => {
    seedBaseFixtures();
  });

  it('preserves /api/health and /api/me response contracts', async () => {
    const app = buildTestApp();

    const healthRes = await request(app).get('/api/health');
    expect(healthRes.status).toBe(200);
    expect(healthRes.body).toMatchObject({
      ok: true,
      service: 'bazaarflow-pos-api',
      authConfigured: true,
    });
    expect(typeof healthRes.body.serverTime).toBe('string');

    const meRes = await request(app)
      .get('/api/me')
      .set('Authorization', 'Bearer token-owner-a');
    expect(meRes.status).toBe(200);
    expect(meRes.body).toMatchObject({
      ok: true,
      user: {
        uid: 'owner_a_uid',
        email: 'ownera@bazaarflow.pk',
      },
    });
  });

  it('allows valid store owner (200) and blocks cross-tenant storeId with 403', async () => {
    const app = buildTestApp();

    const okRes = await request(app)
      .post('/api/fbr/report-invoice')
      .set('Authorization', 'Bearer token-owner-a')
      .send(VALID_FBR_REPORT_PAYLOAD);
    expect(okRes.status).toBe(200);
    expect(okRes.body.ok).toBe(true);
    expect(okRes.body.fbrInvoiceNumber).toBeTruthy();

    // User B tries to report/initiate against Store A -> 403
    const crossTenantFbr = await request(app)
      .post('/api/fbr/report-invoice')
      .set('Authorization', 'Bearer token-owner-b')
      .send(VALID_FBR_REPORT_PAYLOAD);
    expect(crossTenantFbr.status).toBe(403);
    expect(crossTenantFbr.body.ok).toBe(false);

    const crossTenantWallet = await request(app)
      .post('/api/payments/initiate')
      .set('Authorization', 'Bearer token-owner-b')
      .send({
        provider: 'jazzcash',
        environment: 'sandbox',
        storeId: 'store_a',
        storeName: 'Store A Restaurant',
        amount: 500,
      });
    expect(crossTenantWallet.status).toBe(403);
    expect(crossTenantWallet.body.ok).toBe(false);
  });

  it('allows active counter staff (200) and rejects revoked counter staff (403)', async () => {
    const app = buildTestApp();

    const activeRes = await request(app)
      .post('/api/fbr/test-connection')
      .set('Authorization', 'Bearer token-counter-active')
      .send({
        storeId: 'store_a',
        environment: 'sandbox',
        posId: '900101',
      });
    expect(activeRes.status).toBe(200);
    expect(activeRes.body.ok).toBe(true);

    const revokedRes = await request(app)
      .post('/api/fbr/test-connection')
      .set('Authorization', 'Bearer token-counter-revoked')
      .send({
        storeId: 'store_a',
        environment: 'sandbox',
        posId: '900101',
      });
    expect(revokedRes.status).toBe(403);
    expect(revokedRes.body.ok).toBe(false);
  });

  it('blocks waiters from /fbr/test-connection (403) and enforces canSettleBills on bill settlement', async () => {
    const app = buildTestApp();

    // Waiters cannot run FBR/wallet settings connection checks
    const waiterTestFbr = await request(app)
      .post('/api/fbr/test-connection')
      .set('Authorization', 'Bearer token-waiter-settle')
      .send({
        storeId: 'store_a',
        environment: 'sandbox',
        posId: '900101',
      });
    expect(waiterTestFbr.status).toBe(403);

    // Waiter WITH canSettleBills can initiate & verify wallet payment for their store
    const settleWaiterInit = await request(app)
      .post('/api/payments/initiate')
      .set('Authorization', 'Bearer token-waiter-settle')
      .send({
        provider: 'jazzcash',
        environment: 'sandbox',
        storeId: 'store_a',
        storeName: 'Store A Restaurant',
        amount: 320,
      });
    expect(settleWaiterInit.status).toBe(200);
    expect(settleWaiterInit.body.txnRef).toBeTruthy();

    // Waiter WITHOUT canSettleBills gets 403 on bill settlement routes
    const noSettleWaiterInit = await request(app)
      .post('/api/payments/initiate')
      .set('Authorization', 'Bearer token-waiter-nosettle')
      .send({
        provider: 'jazzcash',
        environment: 'sandbox',
        storeId: 'store_a',
        storeName: 'Store A Restaurant',
        amount: 320,
      });
    expect(noSettleWaiterInit.status).toBe(403);
  });

  it('enforces storeId session matching on /api/payments/verify with uniform 403 (no txnRef leak)', async () => {
    const app = buildTestApp();

    const initRes = await request(app)
      .post('/api/payments/initiate')
      .set('Authorization', 'Bearer token-owner-a')
      .send({
        provider: 'easypaisa',
        environment: 'sandbox',
        storeId: 'store_a',
        storeName: 'Store A Restaurant',
        amount: 750,
      });
    expect(initRes.status).toBe(200);
    const txnRef = initRes.body.txnRef as string;

    // Owner B verifies Store A's txnRef under Store B -> uniform 403
    const crossStoreVerify = await request(app)
      .post('/api/payments/verify')
      .set('Authorization', 'Bearer token-owner-b')
      .send({
        storeId: 'store_b',
        provider: 'easypaisa',
        environment: 'sandbox',
        txnRef,
        action: 'simulate_paid',
      });
    expect(crossStoreVerify.status).toBe(403);

    // Owner B verifies a non-existent txnRef -> exact same 403 & error message (no leak)
    const missingTxnVerify = await request(app)
      .post('/api/payments/verify')
      .set('Authorization', 'Bearer token-owner-b')
      .send({
        storeId: 'store_b',
        provider: 'easypaisa',
        environment: 'sandbox',
        txnRef: 'EP-999999999999-ABCD',
        action: 'check',
      });
    expect(missingTxnVerify.status).toBe(403);
    expect(missingTxnVerify.body.error).toBe(crossStoreVerify.body.error);

    // Owner A verifies their own store's txnRef -> 200
    const ownerVerify = await request(app)
      .post('/api/payments/verify')
      .set('Authorization', 'Bearer token-owner-a')
      .send({
        storeId: 'store_a',
        provider: 'easypaisa',
        environment: 'sandbox',
        txnRef,
        action: 'simulate_paid',
      });
    expect(ownerVerify.status).toBe(200);
    expect(ownerVerify.body.status).toBe('paid');
  });

  it('returns 402 for expired store subscription (owner) while keeping 403 for outsiders', async () => {
    const app = buildTestApp();

    const ownerExpiredRes = await request(app)
      .post('/api/fbr/report-invoice')
      .set('Authorization', 'Bearer token-owner-a')
      .send({ ...VALID_FBR_REPORT_PAYLOAD, storeId: 'store_expired' });
    expect(ownerExpiredRes.status).toBe(402);

    const outsiderExpiredRes = await request(app)
      .post('/api/fbr/report-invoice')
      .set('Authorization', 'Bearer token-owner-b')
      .send({ ...VALID_FBR_REPORT_PAYLOAD, storeId: 'store_expired' });
    expect(outsiderExpiredRes.status).toBe(403);
  });

  it('rejects invalid Zod payloads with 400 (mismatched lineTotal, missing storeId on verify)', async () => {
    const app = buildTestApp();

    const tamperedLineRes = await request(app)
      .post('/api/fbr/report-invoice')
      .set('Authorization', 'Bearer token-owner-a')
      .send({
        ...VALID_FBR_REPORT_PAYLOAD,
        items: [
          {
            productId: 'prod_1',
            name: 'Zinger Burger',
            quantity: 2,
            unitPrice: 100,
            lineTotal: 10, // Mismatched (expected 200)
          },
        ],
      });
    expect(tamperedLineRes.status).toBe(400);
    expect(tamperedLineRes.body.ok).toBe(false);

    const missingStoreVerify = await request(app)
      .post('/api/payments/verify')
      .set('Authorization', 'Bearer token-owner-a')
      .send({
        provider: 'jazzcash',
        environment: 'sandbox',
        txnRef: 'JC-261209010101-AB12',
        action: 'check',
      });
    expect(missingStoreVerify.status).toBe(400);
  });

  it('keeps /api/payments/callback/:provider without Bearer auth (uses HMAC verification)', async () => {
    const app = buildTestApp();
    const prevSecret = process.env.JAZZCASH_INTEGRITY_SALT;
    const testSecret = crypto.randomBytes(16).toString('hex');
    process.env.JAZZCASH_INTEGRITY_SALT = testSecret;

    try {
      const fields = {
        pp_TxnRefNo: 'JC-261209010101-TEST',
        pp_ResponseCode: '000',
        pp_Amount: '50000',
      };
      const sig = buildWalletSecureHash(fields, testSecret);
      const callbackRes = await request(app)
        .post('/api/payments/callback/jazzcash')
        .send({ ...fields, pp_SecureHash: sig });
      expect(callbackRes.status).toBe(200);
      expect(callbackRes.body).toMatchObject({
        ok: true,
        txnRef: 'JC-261209010101-TEST',
        status: 'paid',
      });
    } finally {
      if (prevSecret === undefined) {
        delete process.env.JAZZCASH_INTEGRITY_SALT;
      } else {
        process.env.JAZZCASH_INTEGRITY_SALT = prevSecret;
      }
    }
  });

  it('enforces strict rate limiting (40 burst requests -> HTTP 429)', async () => {
    const app = buildTestApp();
    const statuses: number[] = [];

    for (let i = 0; i < 40; i++) {
      const res = await request(app)
        .post('/api/fbr/report-invoice')
        .set('Authorization', 'Bearer token-owner-a')
        .send(VALID_FBR_REPORT_PAYLOAD);
      statuses.push(res.status);
    }

    expect(statuses.slice(0, 30).every((s) => s === 200)).toBe(true);
    expect(statuses.slice(30).every((s) => s === 429)).toBe(true);
  });
});
