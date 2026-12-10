import fs from 'node:fs';
import path from 'node:path';
import type { DocumentReference, Firestore } from 'firebase/firestore';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Sale } from '../../types';
import { calculateSaleNetProfit, computeTopProductsAnalytics } from '../posHelpers';
import {
  configureSaleVoidForTests,
  executeSaleVoidTx,
  resetSaleVoidForTests,
  SaleVoidError,
  type VoidTxLike,
} from '../saleVoidTransaction';

const STORE_ID = 'store_rest_1';
const OWNER_ID = 'owner_1';
const ACTOR_UID = 'cashier_1';

interface StoredRecord {
  version: number;
  data: Record<string, unknown>;
}

interface BufferedOp {
  type: 'set' | 'update';
  path: string;
  data: Record<string, unknown>;
}

interface MockRef {
  path: string;
  id: string;
}

class OptimisticConflictError extends Error {
  constructor(pathStr: string) {
    super(`Aborted transaction due to concurrent modification on ${pathStr}`);
  }
}

function createMockVoidFirestore(initialDocs: Record<string, Record<string, unknown>> = {}) {
  const store = new Map<string, StoredRecord>();
  let retryCount = 0;

  for (const [docPath, raw] of Object.entries(initialDocs)) {
    store.set(docPath, {
      version: 1,
      data: structuredClone(raw),
    });
  }

  const fakeDb = {} as Firestore;

  const docRefFactory = (
    _firestore: Firestore,
    first: string,
    ...segments: string[]
  ): DocumentReference<Record<string, unknown>> => {
    const fullPath = [first, ...segments].join('/');
    const id = segments.length > 0 ? segments[segments.length - 1] : first;
    return { path: fullPath, id } as unknown as DocumentReference<Record<string, unknown>>;
  };

  const incrementFn = (n: number) => ({ __mockInc: n });
  const serverTimestampFn = () => ({ __mockServerTs: true, ts: '2026-12-09T12:00:00.000Z' });

  const resolveFieldTransforms = (
    target: Record<string, unknown>,
    patch: Record<string, unknown>
  ): Record<string, unknown> => {
    const next = structuredClone(target);
    for (const [k, val] of Object.entries(patch)) {
      if (
        typeof val === 'object' &&
        val !== null &&
        '__mockInc' in val &&
        typeof (val as { __mockInc?: unknown }).__mockInc === 'number'
      ) {
        const current = typeof next[k] === 'number' ? Number(next[k]) : 0;
        next[k] = Number((current + Number((val as { __mockInc: number }).__mockInc)).toFixed(4));
      } else {
        next[k] = structuredClone(val);
      }
    }
    return next;
  };

  const getVersion = (docPath: string): number => store.get(docPath)?.version ?? 0;

  const txRunner = async <T>(
    _firestore: Firestore,
    updateFunction: (tx: VoidTxLike) => Promise<T>
  ): Promise<T> => {
    const maxAttempts = 15;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const readVersions = new Map<string, number>();
      const ops: BufferedOp[] = [];

      const tx: VoidTxLike = {
        async get(ref) {
          const mockRef = ref as unknown as MockRef;
          await Promise.resolve();
          const current = store.get(mockRef.path);
          if (!readVersions.has(mockRef.path)) {
            readVersions.set(mockRef.path, current?.version ?? 0);
          }
          return {
            id: mockRef.id,
            exists: () => Boolean(current),
            data: () => (current ? structuredClone(current.data) : undefined) as never,
          };
        },
        set(ref, data) {
          const mockRef = ref as unknown as MockRef;
          ops.push({ type: 'set', path: mockRef.path, data: structuredClone(data) });
        },
        update(ref, data) {
          const mockRef = ref as unknown as MockRef;
          ops.push({ type: 'update', path: mockRef.path, data: structuredClone(data) });
        },
      };

      try {
        const result = await updateFunction(tx);

        for (const [docPath, expectedVer] of readVersions.entries()) {
          if (getVersion(docPath) !== expectedVer) {
            throw new OptimisticConflictError(docPath);
          }
        }

        for (const op of ops) {
          const prev = store.get(op.path);
          const nextVer = (prev?.version ?? 0) + 1;
          if (op.type === 'set') {
            store.set(op.path, {
              version: nextVer,
              data: resolveFieldTransforms({}, op.data),
            });
          } else {
            if (!prev) {
              throw new Error(`Cannot update missing document: ${op.path}`);
            }
            store.set(op.path, {
              version: nextVer,
              data: resolveFieldTransforms(prev.data, op.data),
            });
          }
        }

        return result;
      } catch (err) {
        if (err instanceof OptimisticConflictError && attempt < maxAttempts - 1) {
          retryCount += 1;
          await new Promise((r) => setTimeout(r, 1 + attempt));
          continue;
        }
        throw err;
      }
    }
    throw new Error('Transaction exhausted max retry attempts');
  };

  return {
    db: fakeDb,
    docRefFactory,
    txRunner,
    incrementFn,
    serverTimestampFn,
    getDoc(docPath: string) {
      return store.get(docPath)?.data;
    },
    getCollectionDocs(subpathPrefix: string) {
      const prefix = subpathPrefix.endsWith('/') ? subpathPrefix : `${subpathPrefix}/`;
      const results: Array<{ id: string; data: Record<string, unknown> }> = [];
      for (const [k, v] of store.entries()) {
        if (k.startsWith(prefix)) {
          results.push({ id: k.slice(prefix.length), data: v.data });
        }
      }
      return results;
    },
    getRetryCount() {
      return retryCount;
    },
  };
}

function makeSale(overrides: Partial<Sale> = {}): Sale {
  return {
    id: 'sale_100',
    ownerId: OWNER_ID,
    storeId: STORE_ID,
    invoiceNumber: 'INV-261209-100',
    dateKey: '2026-12-09',
    items: [
      {
        productId: 'prod_burger',
        name: 'Smash Burger',
        quantity: 2,
        unitPrice: 500,
        costPrice: 300,
        lineTotal: 1000,
        sku: 'BRG-1',
        barcode: '',
      },
    ],
    itemCount: 2,
    subtotal: 1000,
    discount: 100,
    serviceChargeRate: 0,
    serviceChargeAmount: 0,
    deliveryFee: 200,
    taxRate: 10,
    taxAmount: 90,
    total: 1190,
    totalCost: 600,
    profit: 300,
    paymentMethod: 'cash',
    amountTendered: 1200,
    changeDue: 10,
    orderType: 'delivery',
    tableNumber: '',
    customerName: 'Walk-in',
    status: 'completed',
    ...overrides,
  };
}

describe('Profit Formula & Top Products Discount Pro-Rating', () => {
  it('computes netProfit = subtotal - discount - totalCost and excludes deliveryFee, serviceCharge, and tax', () => {
    // Bill has subtotal 1000, discount 100, deliveryFee 200, serviceChargeAmount 50, taxAmount 144, cost 600
    // Expected profit: 1000 - 100 - 600 = 300 (deliveryFee/service/tax never inflate profit)
    const profit = calculateSaleNetProfit({
      subtotal: 1000,
      discount: 100,
      totalCost: 600,
    });
    expect(profit).toBe(300);

    // Loss-making heavy discount case returns exact negative profit
    const lossProfit = calculateSaleNetProfit({
      subtotal: 500,
      discount: 250,
      totalCost: 300,
    });
    expect(lossProfit).toBe(-50);
  });

  it('pro-rates order-level discounts across line items in computeTopProductsAnalytics', () => {
    const discountedSale = makeSale({
      id: 'sale_disc_1',
      items: [
        {
          productId: 'prod_a',
          name: 'Karahi',
          quantity: 1,
          unitPrice: 600,
          costPrice: 300,
          lineTotal: 600,
          sku: 'A',
          barcode: '',
        },
        {
          productId: 'prod_b',
          name: 'Drinks',
          quantity: 2,
          unitPrice: 200,
          costPrice: 100,
          lineTotal: 400,
          sku: 'B',
          barcode: '',
        },
      ],
      subtotal: 1000,
      discount: 200, // 20% discount across bill -> ratio 0.8
      totalCost: 500,
    });

    const voidedSale = makeSale({
      id: 'sale_void_ignored',
      status: 'voided',
      items: [
        {
          productId: 'prod_a',
          name: 'Karahi',
          quantity: 5,
          unitPrice: 600,
          costPrice: 300,
          lineTotal: 3000,
          sku: 'A',
          barcode: '',
        },
      ],
      subtotal: 3000,
      discount: 0,
    });

    const rows = computeTopProductsAnalytics([discountedSale, voidedSale], 8);
    expect(rows).toHaveLength(2);
    // prod_a: 600 * 0.8 = 480 rev, profit = 480 - 300 = 180
    expect(rows[0]).toEqual({ name: 'Karahi', qty: 1, revenue: 480, profit: 180 });
    // prod_b: 400 * 0.8 = 320 rev, profit = 320 - 200 = 120
    expect(rows[1]).toEqual({ name: 'Drinks', qty: 2, revenue: 320, profit: 120 });
    // Sum of pro-rated item profits (180 + 120 = 300) equals sale netProfit (1000 - 200 - 500 = 300)
    expect(rows[0].profit + rows[1].profit).toBe(300);
  });
});

describe('Hardened Transactional Bill Void Flow (executeSaleVoidTx)', () => {
  beforeEach(() => {
    resetSaleVoidForTests();
  });

  afterEach(() => {
    resetSaleVoidForTests();
  });

  it('rejects void reasons shorter than 3 chars and offline execution without calling Firestore', async () => {
    let txCalled = false;
    configureSaleVoidForTests({
      onlineChecker: () => true,
      txRunner: async () => {
        txCalled = true;
        throw new Error('should not be called');
      },
    });

    await expect(
      executeSaleVoidTx({
        storeId: STORE_ID,
        ownerId: OWNER_ID,
        saleId: 'sale_1',
        reason: 'ok',
        actorUid: ACTOR_UID,
        actorName: 'Cashier Ali',
        fbrEnabled: false,
      })
    ).rejects.toMatchObject({ code: 'INVALID_REASON' });
    expect(txCalled).toBe(false);

    configureSaleVoidForTests({
      onlineChecker: () => false,
      txRunner: async () => {
        txCalled = true;
        throw new Error('should not be called');
      },
    });

    await expect(
      executeSaleVoidTx({
        storeId: STORE_ID,
        ownerId: OWNER_ID,
        saleId: 'sale_1',
        reason: 'Customer Cancelled',
        actorUid: ACTOR_UID,
        actorName: 'Cashier Ali',
        fbrEnabled: false,
      })
    ).rejects.toMatchObject({ code: 'OFFLINE' });
    expect(txCalled).toBe(false);
  });

  it('prevents duplicate stock restoration across concurrent double voids and aggregates duplicate dine-in lines once per product', async () => {
    const dineInSale = makeSale({
      id: 'sale_dinein_1',
      orderType: 'dine_in',
      tableNumber: '4',
      items: [
        {
          productId: 'prod_burger',
          name: 'Smash Burger (Regular)',
          variantId: 'reg',
          note: 'Less Spicy',
          quantity: 2,
          unitPrice: 500,
          costPrice: 300,
          lineTotal: 1000,
          sku: 'BRG-1',
          barcode: '',
        },
        {
          productId: 'prod_burger',
          name: 'Smash Burger (Large)',
          variantId: 'lrg',
          note: 'Extra Cheese',
          quantity: 1,
          unitPrice: 650,
          costPrice: 380,
          lineTotal: 650,
          sku: 'BRG-1',
          barcode: '',
        },
        {
          productId: 'prod_karahi',
          name: 'Chicken Karahi',
          quantity: 1,
          unitPrice: 1400,
          costPrice: 700,
          lineTotal: 1400,
          sku: 'KRH-1',
          barcode: '',
        },
      ],
    });

    const harness = createMockVoidFirestore({
      [`stores/${STORE_ID}/sales/sale_dinein_1`]: dineInSale as unknown as Record<string, unknown>,
      [`stores/${STORE_ID}/products/prod_burger`]: {
        ownerId: OWNER_ID,
        storeId: STORE_ID,
        name: 'Smash Burger',
        stock: 5,
        trackStock: true,
      },
      [`stores/${STORE_ID}/products/prod_karahi`]: {
        ownerId: OWNER_ID,
        storeId: STORE_ID,
        name: 'Chicken Karahi',
        stock: 0,
        trackStock: false,
      },
    });

    configureSaleVoidForTests({
      onlineChecker: () => true,
      txRunner: harness.txRunner,
      docRefFactory: harness.docRefFactory,
      incrementFn: harness.incrementFn,
      serverTimestampFn: harness.serverTimestampFn,
    });

    const payload = {
      storeId: STORE_ID,
      ownerId: OWNER_ID,
      saleId: 'sale_dinein_1',
      reason: 'Wrong Entry',
      actorUid: ACTOR_UID,
      actorName: 'Cashier Ali',
      fbrEnabled: false,
      db: harness.db,
    };

    const settled = await Promise.allSettled([
      executeSaleVoidTx(payload),
      executeSaleVoidTx(payload),
    ]);

    const fulfilled = settled.filter((r) => r.status === 'fulfilled');
    const rejected = settled.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(SaleVoidError);
    expect(((rejected[0] as PromiseRejectedResult).reason as SaleVoidError).code).toBe('ALREADY_VOIDED');
    expect(harness.getRetryCount()).toBeGreaterThanOrEqual(1);

    // Burger stock restored strictly once: 5 + (2 + 1) = 8
    expect(harness.getDoc(`stores/${STORE_ID}/products/prod_burger`)?.stock).toBe(8);
    // Untracked dish (trackStock: false) untouched
    expect(harness.getDoc(`stores/${STORE_ID}/products/prod_karahi`)?.stock).toBe(0);

    // Exactly 1 void_restore stockLog (only for tracked product) and 1 auditLog
    const stockLogs = harness.getCollectionDocs(`stores/${STORE_ID}/stockLogs`);
    expect(stockLogs).toHaveLength(1);
    expect(stockLogs[0].data.productId).toBe('prod_burger');
    expect(stockLogs[0].data.change).toBe(3);
    expect(stockLogs[0].data.reason).toBe('void_restore');

    const auditLogs = harness.getCollectionDocs(`stores/${STORE_ID}/auditLogs`);
    expect(auditLogs).toHaveLength(1);
    expect(auditLogs[0].data.action).toBe('sale_void');
    expect(auditLogs[0].data.reason).toBe('Wrong Entry');
    expect(auditLogs[0].data.actorUid).toBe(ACTOR_UID);
    expect(auditLogs[0].data.actorName).toBe('Cashier Ali');

    const updatedSale = harness.getDoc(`stores/${STORE_ID}/sales/sale_dinein_1`);
    expect(updatedSale?.status).toBe('voided');
    expect(updatedSale?.voidReason).toBe('Wrong Entry');
    expect(updatedSale?.fbrVoidStatus).toBe('not_required');
  });

  it('safely clamps Udhaar customer reversal to 0 when customer already paid part/all cash before void', async () => {
    const creditSale = makeSale({
      id: 'sale_udhaar_1',
      paymentMethod: 'credit',
      total: 1000,
      creditPaidAmount: 0,
      creditBalanceAdded: 1000,
      customerId: 'cust_03001234567',
      customerName: 'Bilal Traders',
      customerPhone: '0300-1234567',
      items: [],
    });

    const harness = createMockVoidFirestore({
      [`stores/${STORE_ID}/sales/sale_udhaar_1`]: creditSale as unknown as Record<string, unknown>,
      [`stores/${STORE_ID}/customers/cust_03001234567`]: {
        ownerId: OWNER_ID,
        storeId: STORE_ID,
        name: 'Bilal Traders',
        phone: '0300-1234567',
        phoneDigits: '03001234567',
        creditBalance: 350, // Customer already paid 650 in cash before void
        totalCreditIssued: 1000,
      },
    });

    configureSaleVoidForTests({
      onlineChecker: () => true,
      txRunner: harness.txRunner,
      docRefFactory: harness.docRefFactory,
      incrementFn: harness.incrementFn,
      serverTimestampFn: harness.serverTimestampFn,
    });

    const result = await executeSaleVoidTx({
      storeId: STORE_ID,
      ownerId: OWNER_ID,
      saleId: 'sale_udhaar_1',
      reason: 'Customer Cancelled',
      actorUid: ACTOR_UID,
      actorName: 'Store Owner',
      fbrEnabled: false,
      db: harness.db,
    });

    expect(result.creditReversed).toBe(350);
    expect(result.unreversedCreditNote).toBe(650);

    const cust = harness.getDoc(`stores/${STORE_ID}/customers/cust_03001234567`);
    expect(cust?.creditBalance).toBe(0); // Never negative
    expect(cust?.totalCreditIssued).toBe(0);

    const ledgerEntries = harness.getCollectionDocs(`stores/${STORE_ID}/customerLedger`);
    expect(ledgerEntries).toHaveLength(1);
    expect(ledgerEntries[0].data.type).toBe('adjustment');
    expect(ledgerEntries[0].data.amount).toBe(350);
    expect(ledgerEntries[0].data.balanceAfter).toBe(0);

    const auditLogs = harness.getCollectionDocs(`stores/${STORE_ID}/auditLogs`);
    expect(auditLogs).toHaveLength(1);
    expect((auditLogs[0].data.after as Record<string, unknown>).unreversedCreditNote).toBe(650);
    expect(String(auditLogs[0].data.note)).toContain('650.00 already paid before void');
  });

  it('requires FBR Credit Note only for FBR-verified bills and skips unverified/failed FBR bills', async () => {
    const verifiedSale = makeSale({
      id: 'sale_fbr_verified',
      items: [],
      fbrStatus: 'verified',
      fbrInvoiceNumber: '123456789012345',
    });
    const failedSale = makeSale({
      id: 'sale_fbr_failed',
      items: [],
      fbrStatus: 'failed',
      fbrInvoiceNumber: '',
    });

    const harness = createMockVoidFirestore({
      [`stores/${STORE_ID}/sales/sale_fbr_verified`]: verifiedSale as unknown as Record<
        string,
        unknown
      >,
      [`stores/${STORE_ID}/sales/sale_fbr_failed`]: failedSale as unknown as Record<
        string,
        unknown
      >,
    });

    configureSaleVoidForTests({
      onlineChecker: () => true,
      txRunner: harness.txRunner,
      docRefFactory: harness.docRefFactory,
      incrementFn: harness.incrementFn,
      serverTimestampFn: harness.serverTimestampFn,
    });

    const resVerified = await executeSaleVoidTx({
      storeId: STORE_ID,
      ownerId: OWNER_ID,
      saleId: 'sale_fbr_verified',
      reason: 'Duplicate Bill',
      actorUid: ACTOR_UID,
      actorName: 'Cashier Ali',
      fbrEnabled: true,
      db: harness.db,
    });
    expect(resVerified.needsFbrVoid).toBe(true);
    expect(resVerified.fbrVoidStatus).toBe('pending');

    const resFailed = await executeSaleVoidTx({
      storeId: STORE_ID,
      ownerId: OWNER_ID,
      saleId: 'sale_fbr_failed',
      reason: 'Duplicate Bill',
      actorUid: ACTOR_UID,
      actorName: 'Cashier Ali',
      fbrEnabled: true,
      db: harness.db,
    });
    expect(resFailed.needsFbrVoid).toBe(false);
    expect(resFailed.fbrVoidStatus).toBe('not_required');
  });
});

describe('Firestore Security Rules for Audit Trail, Void Metadata & Non-Negative Credit Reversal', () => {
  it('enforces immutable auditLogs, voidReason/voidedByUid, fbrVoidStatus retry, and Tier 3 Udhaar reversal in firestore.rules', () => {
    const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
    const rules = fs.readFileSync(rulesPath, 'utf8');

    // AuditLogs rules: Owner get/list; Owner or counterCanVoidBills create; update/delete blocked
    expect(rules).toContain('match /auditLogs/{logId}');
    expect(rules).toContain('isValidAuditLog(incoming(), storeId)');
    expect(rules).toContain("data.action in ['sale_void', 'sale_return']");
    expect(rules).toContain('counterCanVoidBills(storeId)');
    expect(rules).toContain('allow update, delete: if false;');

    // Sales void transition & FBR Credit Note retry
    expect(rules).toContain("existing().status == 'completed'");
    expect(rules).toContain("incoming().status == 'voided'");
    expect(rules).toContain("'voidReason' in incoming()");
    expect(rules).toContain('incoming().voidedByUid == request.auth.uid');
    expect(rules).toContain('incoming().voidedAt == request.time');
    expect(rules).toContain("'fbrVoidStatus', 'fbrVoidError', 'updatedAt'");

    // Tier 2 customer profile update regex preserved + Tier 3 non-negative reversal present
    expect(rules).toMatch(
      /incoming\(\)\.diff\(existing\(\)\)\.affectedKeys\(\)\.hasOnly\(\[\s*'name',\s*'phone',\s*'address',\s*'notes',\s*'updatedAt'\s*\]\)/
    );
    expect(rules).toContain('incoming().creditBalance >= 0');
    expect(rules).toContain('incoming().creditBalance <= existing().creditBalance');
    expect(rules).toContain("incoming().type == 'adjustment'");
  });
});
