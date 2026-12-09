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

  const makeQuery = (prefix: string, filters: Array<{ field: string; value: unknown }>) => ({
    where(field: string, _op: string, value: unknown) {
      return makeQuery(prefix, [...filters, { field, value }]);
    },
    async get() {
      const matched = Object.entries(docs)
        .filter(([k]) => {
          if (!k.startsWith(`${prefix}/`)) return false;
          const remainder = k.slice(prefix.length + 1);
          return !remainder.includes('/');
        })
        .filter(([, data]) => filters.every((f) => data[f.field] === f.value))
        .map(([k, data]) => ({
          exists: true,
          id: k.slice(prefix.length + 1),
          ref: makeDocRef(k),
          data: () => ({ ...data }),
        }));
      return { docs: matched };
    },
  });

  const makeCollectionRef = (prefix: string) => ({
    doc(id: string) {
      return makeDocRef(`${prefix}/${id}`);
    },
    where(field: string, _op: string, value: unknown) {
      return makeQuery(prefix, [{ field, value }]);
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

      // Commit staged writes only when transaction callback resolves without error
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
  'token-owner': {
    uid: 'owner_uid',
    email: 'owner@bazaarflow.pk',
    emailVerified: true,
    name: 'Store Owner',
    signInProvider: 'google.com',
  },
  'token-counter-nocred': {
    uid: 'counter_nocred_uid',
    email: 'cashier_nocred@bazaarflow.pk',
    emailVerified: true,
    name: 'No-Credit Cashier',
    signInProvider: 'password',
  },
  'token-counter-full': {
    uid: 'counter_full_uid',
    email: 'cashier_full@bazaarflow.pk',
    emailVerified: true,
    name: 'Full Cashier',
    signInProvider: 'password',
  },
  'token-waiter': {
    uid: 'waiter_uid',
    email: 'waiter@bazaarflow.pk',
    emailVerified: true,
    name: 'Ali Waiter',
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

function buildTestApp() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use('/api', attachOptionalAuth, createApiRouter());
  return app;
}

function seedFixtures() {
  for (const k of Object.keys(mockDocs)) delete mockDocs[k];
  const futureExpiry = Date.now() + 30 * 86_400_000;

  mockDocs['stores/store_rest'] = {
    ownerId: 'owner_uid',
    name: 'Karachi Spice Bistro',
    businessType: 'restaurant',
    allowWaiterApp: true,
    taxRate: 16,
    serviceChargeRate: 5,
    subscriptionStatus: 'active',
    subscriptionExpiresAt: futureExpiry,
  };

  mockDocs['stores/store_rest/products/prod_burger'] = {
    storeId: 'store_rest',
    name: 'Zinger Burger',
    sellingPrice: 500,
    costPrice: 300,
    stock: 10,
    trackStock: true,
    active: true,
    sku: 'ZB-01',
    barcode: '',
  };

  mockDocs['stores/store_rest/products/prod_fries'] = {
    storeId: 'store_rest',
    name: 'Loaded Fries',
    sellingPrice: 350,
    costPrice: 180,
    stock: 50,
    trackStock: false,
    active: true,
    sku: 'LF-02',
    barcode: '',
    variants: [
      { id: 'var_large', name: 'Large', price: 450, costPrice: 220 },
    ],
  };

  mockDocs['stores/store_rest/tables/tbl_5'] = {
    storeId: 'store_rest',
    tableNumber: '5',
    items: [
      {
        productId: 'prod_fries',
        name: 'Loaded Fries',
        quantity: 1,
        unitPrice: 350,
        costPrice: 180,
      },
    ],
    employeeId: 'emp_w1',
    employeeName: 'Ali Waiter',
  };

  mockDocs['stores/store_rest/kotQueue/kot_t5'] = {
    storeId: 'store_rest',
    tableNumber: '5',
    ticketKind: 'new',
    kitchenStatus: 'preparing',
  };

  mockDocs['stores/store_rest/counterMembers/counter_nocred_uid'] = {
    active: true,
    accessId: 'acc_counter_nocred',
  };
  mockDocs['counterAccess/acc_counter_nocred'] = {
    storeId: 'store_rest',
    active: true,
    counterEmail: 'cashier_nocred@bazaarflow.pk',
    canManageCustomers: false,
  };

  mockDocs['stores/store_rest/counterMembers/counter_full_uid'] = {
    active: true,
    accessId: 'acc_counter_full',
  };
  mockDocs['counterAccess/acc_counter_full'] = {
    storeId: 'store_rest',
    active: true,
    counterEmail: 'cashier_full@bazaarflow.pk',
    canManageCustomers: true,
  };

  mockDocs['stores/store_rest/waiterMembers/waiter_uid'] = {
    active: true,
    accessId: 'acc_waiter',
  };
  mockDocs['waiterAccess/acc_waiter'] = {
    storeId: 'store_rest',
    active: true,
    waiterEmail: 'waiter@bazaarflow.pk',
    canSettleBills: true,
  };
}

describe('POST /api/sales/complete & Firestore Rules Security', () => {
  beforeEach(() => {
    seedFixtures();
  });

  it('ignores client price/profit tampering, computes server catalog prices + profit, and increments daily token', async () => {
    const app = buildTestApp();

    const res = await request(app)
      .post('/api/sales/complete')
      .set('Authorization', 'Bearer token-owner')
      .send({
        storeId: 'store_rest',
        clientSaleId: 'sale_tamper_test_1',
        invoiceNumber: 'INV-1001',
        dateKey: '2026-12-09',
        orderType: 'takeaway',
        items: [
          {
            productId: 'prod_burger',
            quantity: 2,
            // Tampered client price ignored by server
            unitPrice: 1,
            costPrice: 1,
          },
          {
            productId: 'prod_fries',
            variantId: 'var_large',
            quantity: 1,
          },
        ],
        discount: 50,
        taxRate: 16,
        paymentMethod: 'cash',
        amountTendered: 2000,
      });

    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.idempotentReplay).toBe(false);

    // 2 * 500 + 1 * 450 = 1450; discount = 50 => taxableBase = 1400; tax 16% = 224 => total = 1624
    // totalCost = 2 * 300 + 1 * 220 = 820; profit = 1450 - 50 - 820 = 580
    expect(res.body.sale.subtotal).toBe(1450);
    expect(res.body.sale.discount).toBe(50);
    expect(res.body.sale.taxAmount).toBe(224);
    expect(res.body.sale.total).toBe(1624);
    expect(res.body.sale.totalCost).toBe(820);
    expect(res.body.sale.profit).toBe(580);
    expect(res.body.sale.changeDue).toBe(376);
    expect(res.body.sale.tokenNumber).toBe(1);

    // Tracked burger stock decremented from 10 to 8, stock log created
    expect(mockDocs['stores/store_rest/products/prod_burger'].stock).toBe(8);
    const logKeys = Object.keys(mockDocs).filter((k) => k.startsWith('stores/store_rest/stockLogs/'));
    expect(logKeys).toHaveLength(1);

    // Next restaurant order atomically allocates token #2
    const res2 = await request(app)
      .post('/api/sales/complete')
      .set('Authorization', 'Bearer token-owner')
      .send({
        storeId: 'store_rest',
        clientSaleId: 'sale_token_2',
        invoiceNumber: 'INV-1002',
        dateKey: '2026-12-09',
        orderType: 'takeaway',
        items: [{ productId: 'prod_burger', quantity: 1 }],
        paymentMethod: 'card',
      });
    expect(res2.status).toBe(200);
    expect(res2.body.sale.tokenNumber).toBe(2);
    expect(mockDocs['stores/store_rest/counters/2026-12-09'].lastToken).toBe(2);
  });

  it('rejects insufficient stock with 409 without mutating stock or creating a sale', async () => {
    const app = buildTestApp();

    const res = await request(app)
      .post('/api/sales/complete')
      .set('Authorization', 'Bearer token-owner')
      .send({
        storeId: 'store_rest',
        clientSaleId: 'sale_low_stock',
        invoiceNumber: 'INV-LOW',
        dateKey: '2026-12-09',
        orderType: 'takeaway',
        items: [{ productId: 'prod_burger', quantity: 25 }],
        paymentMethod: 'cash',
      });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('INSUFFICIENT_STOCK');
    expect(mockDocs['stores/store_rest/products/prod_burger'].stock).toBe(10);
    expect(mockDocs['stores/store_rest/sales/sale_low_stock']).toBeUndefined();
  });

  it('guarantees idempotency on duplicate clientSaleId (no double stock deduction)', async () => {
    const app = buildTestApp();
    const payload = {
      storeId: 'store_rest',
      clientSaleId: 'sale_idem_1',
      invoiceNumber: 'INV-IDEM',
      dateKey: '2026-12-09',
      orderType: 'takeaway',
      items: [{ productId: 'prod_burger', quantity: 3 }],
      paymentMethod: 'cash',
    };

    const first = await request(app)
      .post('/api/sales/complete')
      .set('Authorization', 'Bearer token-owner')
      .send(payload);
    expect(first.status).toBe(200);
    expect(first.body.idempotentReplay).toBe(false);
    expect(mockDocs['stores/store_rest/products/prod_burger'].stock).toBe(7);

    const replay = await request(app)
      .post('/api/sales/complete')
      .set('Authorization', 'Bearer token-owner')
      .send(payload);
    expect(replay.status).toBe(200);
    expect(replay.body.idempotentReplay).toBe(true);
    expect(replay.body.sale.id).toBe('sale_idem_1');
    expect(mockDocs['stores/store_rest/products/prod_burger'].stock).toBe(7);

    const logKeys = Object.keys(mockDocs).filter((k) => k.startsWith('stores/store_rest/stockLogs/'));
    expect(logKeys).toHaveLength(1);
  });

  it('settles Udhaar credit bill accurately, creates customerLedger, and enforces RBAC on credit & waiter', async () => {
    const app = buildTestApp();

    // Counter WITHOUT canManageCustomers -> 403 on credit
    const noCredRes = await request(app)
      .post('/api/sales/complete')
      .set('Authorization', 'Bearer token-counter-nocred')
      .send({
        storeId: 'store_rest',
        clientSaleId: 'sale_cred_blocked',
        invoiceNumber: 'INV-CB',
        dateKey: '2026-12-09',
        orderType: 'takeaway',
        items: [{ productId: 'prod_burger', quantity: 1 }],
        paymentMethod: 'credit',
        customerName: 'Bilal',
        customerPhone: '03001234567',
      });
    expect(noCredRes.status).toBe(403);
    expect(noCredRes.body.code).toBe('CUSTOMER_CREDIT_FORBIDDEN');

    // Waiter -> 403 on takeaway or credit
    const waiterTakeaway = await request(app)
      .post('/api/sales/complete')
      .set('Authorization', 'Bearer token-waiter')
      .send({
        storeId: 'store_rest',
        clientSaleId: 'sale_waiter_tkw',
        invoiceNumber: 'INV-WT',
        dateKey: '2026-12-09',
        orderType: 'takeaway',
        items: [{ productId: 'prod_burger', quantity: 1 }],
        paymentMethod: 'cash',
      });
    expect(waiterTakeaway.status).toBe(403);
    expect(waiterTakeaway.body.code).toBe('WAITER_ORDER_TYPE_FORBIDDEN');

    // Counter WITH canManageCustomers issues partial credit bill
    const credRes = await request(app)
      .post('/api/sales/complete')
      .set('Authorization', 'Bearer token-counter-full')
      .send({
        storeId: 'store_rest',
        clientSaleId: 'sale_cred_ok',
        invoiceNumber: 'INV-CRED-1',
        dateKey: '2026-12-09',
        orderType: 'takeaway',
        items: [{ productId: 'prod_burger', quantity: 2 }], // 1000 + 16% tax = 1160
        taxRate: 16,
        paymentMethod: 'credit',
        creditPaidAmount: 160,
        creditInitialMethod: 'cash',
        customerName: 'Usman Tariq',
        customerPhone: '0300-1122334',
      });
    expect(credRes.status).toBe(200);
    expect(credRes.body.sale.total).toBe(1160);
    expect(credRes.body.sale.creditPaidAmount).toBe(160);
    expect(credRes.body.sale.creditBalanceAdded).toBe(1000);

    const cust = mockDocs['stores/store_rest/customers/cust_03001122334'];
    expect(cust).toBeDefined();
    expect(cust.creditBalance).toBe(1000);
    expect(cust.totalCreditIssued).toBe(1000);
    expect(cust.totalCreditPaid).toBe(160);

    const ledgerKeys = Object.keys(mockDocs).filter((k) =>
      k.startsWith('stores/store_rest/customerLedger/')
    );
    expect(ledgerKeys).toHaveLength(1);
    expect(mockDocs[ledgerKeys[0]].type).toBe('credit_sale');
    expect(mockDocs[ledgerKeys[0]].amount).toBe(1000);
  });

  it('prevents double-settling a Dine-In table with 409 TABLE_ALREADY_CLEARED unless skipTableCheck=true', async () => {
    const app = buildTestApp();

    // First settle clears tbl_5 and marks kot_t5 served
    const settle1 = await request(app)
      .post('/api/sales/complete')
      .set('Authorization', 'Bearer token-waiter')
      .send({
        storeId: 'store_rest',
        clientSaleId: 'sale_tbl5_first',
        invoiceNumber: 'INV-T5-1',
        dateKey: '2026-12-09',
        orderType: 'dine_in',
        tableNumber: '5',
        expectedTableId: 'tbl_5',
        markTableKotsServed: true,
        items: [],
        paymentMethod: 'cash',
        settledBy: 'waiter_mobile',
      });
    expect(settle1.status).toBe(200);
    expect(mockDocs['stores/store_rest/tables/tbl_5']).toBeUndefined();
    expect(mockDocs['stores/store_rest/kotQueue/kot_t5'].kitchenStatus).toBe('served');

    // Second different clientSaleId for same cleared table -> 409 conflict
    const settleConflict = await request(app)
      .post('/api/sales/complete')
      .set('Authorization', 'Bearer token-owner')
      .send({
        storeId: 'store_rest',
        clientSaleId: 'sale_tbl5_second',
        invoiceNumber: 'INV-T5-2',
        dateKey: '2026-12-09',
        orderType: 'dine_in',
        tableNumber: '5',
        expectedTableId: 'tbl_5',
        items: [],
        tableFallbackItems: [{ productId: 'prod_fries', quantity: 1 }],
        paymentMethod: 'cash',
      });
    expect(settleConflict.status).toBe(409);
    expect(settleConflict.body.code).toBe('TABLE_ALREADY_CLEARED');

    // Reconcile with skipTableCheck=true -> succeeds using tableFallbackItems
    const reconcile = await request(app)
      .post('/api/sales/complete')
      .set('Authorization', 'Bearer token-owner')
      .send({
        storeId: 'store_rest',
        clientSaleId: 'sale_tbl5_second',
        invoiceNumber: 'INV-T5-2',
        dateKey: '2026-12-09',
        orderType: 'dine_in',
        tableNumber: '5',
        expectedTableId: 'tbl_5',
        skipTableCheck: true,
        items: [],
        tableFallbackItems: [{ productId: 'prod_fries', quantity: 1 }],
        paymentMethod: 'cash',
      });
    expect(reconcile.status).toBe(200);
    expect(reconcile.body.sale.subtotal).toBe(350);
  });

  it('locks client-side sales creation, counters access, and Counter credit tampering in firestore.rules', () => {
    const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
    const rules = fs.readFileSync(rulesPath, 'utf8');

    expect(rules).toContain('match /sales/{saleId}');
    expect(rules).toContain('allow create: if false;');
    expect(rules).toContain('match /counters/{dateKey}');
    expect(rules).toMatch(
      /incoming\(\)\.diff\(existing\(\)\)\.affectedKeys\(\)\.hasOnly\(\[\s*'name',\s*'phone',\s*'address',\s*'notes',\s*'updatedAt'\s*\]\)/
    );
  });
});
