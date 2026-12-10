import fs from 'node:fs';
import path from 'node:path';
import type { DocumentReference, Firestore } from 'firebase/firestore';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Product, ReturnRecord, Sale } from '../../types';
import { computeTopProductsAnalytics, getLineItemKey } from '../posHelpers';
import {
  calculateProportionalReturnBreakdown,
  computeUdhaarRefundSplit,
  configureReturnTxForTests,
  executePartialReturnOrExchangeTx,
  getRemainingReturnableQty,
  getReturnCashInflow,
  getReturnCashOutflow,
  getSaleRemainingReturnableTotalQty,
  resetReturnTxForTests,
  ReturnTxError,
  type ReturnTxLike,
} from '../returnTransactions';

const STORE_ID = 'store_retail_1';
const OWNER_ID = 'owner_retail_1';
const ACTOR_UID = 'cashier_retail_1';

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

function createMockReturnFirestore(initialDocs: Record<string, Record<string, unknown>> = {}) {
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
  const serverTimestampFn = () => ({ __mockServerTs: true, ts: '2026-12-10T10:00:00.000Z' });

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
    updateFunction: (tx: ReturnTxLike) => Promise<T>
  ): Promise<T> => {
    const maxAttempts = 15;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const readVersions = new Map<string, number>();
      const ops: BufferedOp[] = [];

      const tx: ReturnTxLike = {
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

function makePoloProduct(): Product {
  return {
    id: 'prod_polo',
    ownerId: OWNER_ID,
    storeId: STORE_ID,
    name: 'Cotton Polo Shirt',
    sku: 'POLO-01',
    barcode: '2010000000010',
    category: 'Apparel',
    costPrice: 900,
    sellingPrice: 1500,
    stock: 20,
    minStock: 6,
    unit: 'pcs',
    trackStock: true,
    active: true,
    variants: [
      {
        id: 'var_s',
        name: 'S',
        sku: 'POLO-S',
        barcode: '2010000000102',
        price: 1450,
        costPrice: 850,
        stock: 5,
        minStock: 2,
      },
      {
        id: 'var_m',
        name: 'M',
        sku: 'POLO-M',
        barcode: '2010000000119',
        price: 1500,
        costPrice: 900,
        stock: 8,
        minStock: 2,
      },
      {
        id: 'var_l',
        name: 'L',
        sku: 'POLO-L',
        barcode: '2010000000126',
        price: 1600,
        costPrice: 950,
        stock: 7,
        minStock: 2,
      },
    ],
    createdAt: null,
    updatedAt: null,
  };
}

function makeSampleSale(overrides: Partial<Sale> = {}): Sale {
  return {
    id: 'sale_ret_1',
    ownerId: OWNER_ID,
    storeId: STORE_ID,
    invoiceNumber: 'INV-261210-101',
    dateKey: '2026-12-10',
    items: [
      {
        productId: 'prod_polo',
        name: 'Cotton Polo Shirt (M)',
        variantId: 'var_m',
        variantName: 'M',
        quantity: 2,
        unitPrice: 1500,
        costPrice: 900,
        lineTotal: 3000,
        sku: 'POLO-M',
        barcode: '2010000000119',
      },
      {
        productId: 'prod_cap',
        name: 'Baseball Cap',
        quantity: 1,
        unitPrice: 1000,
        costPrice: 500,
        lineTotal: 1000,
        sku: 'CAP-1',
        barcode: '2010000000999',
      },
    ],
    itemCount: 3,
    subtotal: 4000,
    discount: 400, // 10% bill discount
    serviceChargeRate: 0,
    serviceChargeAmount: 0,
    deliveryFee: 0,
    taxRate: 10,
    taxAmount: 360, // 10% on 3600
    total: 3960,
    totalCost: 2300,
    profit: 1300,
    paymentMethod: 'cash',
    amountTendered: 4000,
    changeDue: 40,
    orderType: 'retail',
    tableNumber: '',
    customerName: 'Walk-in',
    status: 'completed',
    ...overrides,
  };
}

describe('Proportional Return Math, Udhaar Splits & Drawer Accounting', () => {
  it('pro-rates bill discount and tax per returned line and hits exact cumulative total across multiple steps', () => {
    const sale = makeSampleSale();
    const poloKey = getLineItemKey(sale.items[0]);
    const capKey = getLineItemKey(sale.items[1]);

    // Step 1: Return 1 of 2 Cotton Polo Shirt (M) -> subtotal 1500, 10% disc = 150, tax 10% on 1350 = 135 -> total 1485
    const step1 = calculateProportionalReturnBreakdown({
      sale,
      selectedLines: [{ lineKey: poloKey, returnQty: 1 }],
    });
    expect(step1.refundSubtotal).toBe(1500);
    expect(step1.refundDiscount).toBe(150);
    expect(step1.refundTax).toBe(135);
    expect(step1.refundTotal).toBe(1485);
    expect(step1.returnCostTotal).toBe(900);
    expect(step1.allOriginalItemsNowReturned).toBe(false);
    expect(step1.nextReturnedQtyByKey[poloKey]).toBe(1);

    // Step 2: Return remaining 1 Polo + 1 Cap -> subtotal 2500, disc 250, tax 225 -> total 2475
    const saleAfterStep1: Sale = {
      ...sale,
      returnedQtyByKey: step1.nextReturnedQtyByKey,
      totalReturnedAmount: step1.nextTotalReturnedAmount,
    };
    expect(getRemainingReturnableQty(saleAfterStep1, sale.items[0])).toBe(1);
    expect(getSaleRemainingReturnableTotalQty(saleAfterStep1)).toBe(2);

    const step2 = calculateProportionalReturnBreakdown({
      sale: saleAfterStep1,
      selectedLines: [
        { lineKey: poloKey, returnQty: 1 },
        { lineKey: capKey, returnQty: 1 },
      ],
    });
    expect(step2.refundSubtotal).toBe(2500);
    expect(step2.refundDiscount).toBe(250);
    expect(step2.refundTax).toBe(225);
    expect(step2.refundTotal).toBe(2475);
    expect(step2.allOriginalItemsNowReturned).toBe(true);
    expect(step2.nextTotalReturnedAmount).toBe(3960);

    // Over-return rejected once all units returned
    const fullyReturned: Sale = {
      ...saleAfterStep1,
      returnedQtyByKey: step2.nextReturnedQtyByKey,
      totalReturnedAmount: step2.nextTotalReturnedAmount,
    };
    expect(() =>
      calculateProportionalReturnBreakdown({
        sale: fullyReturned,
        selectedLines: [{ lineKey: capKey, returnQty: 1 }],
      })
    ).toThrow(ReturnTxError);
  });

  it('computes Udhaar reversal splits and cash drawer inflow/outflow accurately', () => {
    const splitCash = computeUdhaarRefundSplit({
      customerCreditBalance: 800,
      refundTotal: 1200,
      overflowMethod: 'cash',
    });
    expect(splitCash).toEqual({
      creditReversed: 800,
      cashRefundedAmount: 400,
      creditNoteAmount: 0,
      nextCreditBalance: 0,
    });

    const splitNote = computeUdhaarRefundSplit({
      customerCreditBalance: 500,
      refundTotal: 750,
      overflowMethod: 'credit_note',
    });
    expect(splitNote).toEqual({
      creditReversed: 500,
      cashRefundedAmount: 0,
      creditNoteAmount: 250,
      nextCreditBalance: 0,
    });

    expect(getReturnCashOutflow({ refundMethod: 'cash', refundTotal: 950 })).toBe(950);
    expect(getReturnCashOutflow({ refundMethod: 'credit_note', refundTotal: 950 })).toBe(0);
    expect(
      getReturnCashOutflow({
        refundMethod: 'udhaar_adjust',
        refundTotal: 1200,
        cashRefundedAmount: 400,
      })
    ).toBe(400);
    expect(
      getReturnCashOutflow({
        refundMethod: 'exchange_net',
        refundTotal: 1000,
        netExchangeDelta: -250,
        exchangeNetMethod: 'cash',
      })
    ).toBe(250);
    expect(
      getReturnCashInflow({
        refundMethod: 'exchange_net',
        netExchangeDelta: 450,
        exchangeNetMethod: 'cash',
      })
    ).toBe(450);
    expect(
      getReturnCashInflow({
        refundMethod: 'exchange_net',
        netExchangeDelta: 450,
        exchangeNetMethod: 'card',
      })
    ).toBe(0);
  });

  it('deducts returned quantities and adds exchanged items in computeTopProductsAnalytics', () => {
    const sale = makeSampleSale();
    const ret: ReturnRecord = {
      id: 'ret_1',
      ownerId: OWNER_ID,
      storeId: STORE_ID,
      creditNoteNumber: 'CN-261210-001',
      originalSaleId: sale.id,
      originalInvoiceNumber: sale.invoiceNumber,
      dateKey: sale.dateKey,
      items: [
        {
          lineKey: getLineItemKey(sale.items[0]),
          productId: 'prod_polo',
          name: 'Cotton Polo Shirt (M)',
          variantId: 'var_m',
          variantName: 'M',
          originalQty: 2,
          returnQty: 1,
          unitPrice: 1500,
          costPrice: 900,
          lineRefundSubtotal: 1500,
          lineRefundDiscount: 150,
          lineRefundTax: 135,
          lineRefundTotal: 1485,
          sku: 'POLO-M',
          barcode: '2010000000119',
        },
      ],
      exchangeItems: [
        {
          productId: 'prod_socks',
          name: 'Cotton Socks Pack',
          quantity: 2,
          unitPrice: 400,
          costPrice: 200,
          lineTotal: 800,
          sku: 'SCK-1',
          barcode: '2010000000888',
        },
      ],
      refundSubtotal: 1500,
      refundDiscount: 150,
      refundTax: 135,
      refundTotal: 1485,
      returnCostTotal: 900,
      refundMethod: 'exchange_net',
      reason: 'Wrong Size / Item',
      actorUid: ACTOR_UID,
    };

    const rows = computeTopProductsAnalytics([sale], 8, [ret]);
    // Polo: sold 2 (rev 2700, profit 900) minus 1 returned (rev 1350, profit 450) -> qty 1, rev 1350, profit 450
    const polo = rows.find((r) => r.name === 'Cotton Polo Shirt (M)');
    expect(polo).toEqual({ name: 'Cotton Polo Shirt (M)', qty: 1, revenue: 1350, profit: 450 });
    // Cap: sold 1 (rev 900, profit 400)
    const cap = rows.find((r) => r.name === 'Baseball Cap');
    expect(cap).toEqual({ name: 'Baseball Cap', qty: 1, revenue: 900, profit: 400 });
    // Socks: exchanged 2 (rev 800, profit 400)
    const socks = rows.find((r) => r.name === 'Cotton Socks Pack');
    expect(socks).toEqual({ name: 'Cotton Socks Pack', qty: 2, revenue: 800, profit: 400 });
  });
});

describe('Transactional Partial Return & Exchange Execution (executePartialReturnOrExchangeTx)', () => {
  beforeEach(() => {
    resetReturnTxForTests();
  });

  afterEach(() => {
    resetReturnTxForTests();
  });

  it('rejects offline requests and short reasons before opening a transaction', async () => {
    let txOpened = false;
    configureReturnTxForTests({
      onlineChecker: () => true,
      txRunner: async () => {
        txOpened = true;
        throw new Error('should not run');
      },
    });

    await expect(
      executePartialReturnOrExchangeTx({
        storeId: STORE_ID,
        storeName: 'Karachi Fashion Mart',
        ownerId: OWNER_ID,
        saleId: 'sale_ret_1',
        selectedLines: [{ lineKey: 'k1', returnQty: 1 }],
        refundMethod: 'cash',
        reason: 'no',
        actorUid: ACTOR_UID,
        actorName: 'Cashier',
        fbrEnabled: false,
      })
    ).rejects.toMatchObject({ code: 'INVALID_REASON' });
    expect(txOpened).toBe(false);

    configureReturnTxForTests({
      onlineChecker: () => false,
      txRunner: async () => {
        txOpened = true;
        throw new Error('should not run');
      },
    });

    await expect(
      executePartialReturnOrExchangeTx({
        storeId: STORE_ID,
        storeName: 'Karachi Fashion Mart',
        ownerId: OWNER_ID,
        saleId: 'sale_ret_1',
        selectedLines: [{ lineKey: 'k1', returnQty: 1 }],
        refundMethod: 'cash',
        reason: 'Defective / Damaged',
        actorUid: ACTOR_UID,
        actorName: 'Cashier',
        fbrEnabled: false,
      })
    ).rejects.toMatchObject({ code: 'OFFLINE' });
    expect(txOpened).toBe(false);
  });

  it('restores exact variant stock, prevents concurrent double over-return, and queues FBR Credit Note on verified invoices', async () => {
    const polo = makePoloProduct();
    const sale = makeSampleSale({
      fbrStatus: 'verified',
      fbrInvoiceNumber: 'FBR-2026-889900',
    });
    const capDoc = {
      id: 'prod_cap',
      ownerId: OWNER_ID,
      storeId: STORE_ID,
      name: 'Baseball Cap',
      stock: 4,
      trackStock: true,
      active: true,
    };

    const harness = createMockReturnFirestore({
      [`stores/${STORE_ID}/sales/${sale.id}`]: sale as unknown as Record<string, unknown>,
      [`stores/${STORE_ID}/products/${polo.id}`]: polo as unknown as Record<string, unknown>,
      [`stores/${STORE_ID}/products/prod_cap`]: capDoc,
    });

    configureReturnTxForTests({
      onlineChecker: () => true,
      txRunner: harness.txRunner,
      docRefFactory: harness.docRefFactory,
      incrementFn: harness.incrementFn,
      serverTimestampFn: harness.serverTimestampFn,
    });

    const poloKey = getLineItemKey(sale.items[0]);
    const payload = {
      storeId: STORE_ID,
      storeName: 'Karachi Fashion Mart',
      ownerId: OWNER_ID,
      saleId: sale.id,
      selectedLines: [{ lineKey: poloKey, returnQty: 2 }],
      refundMethod: 'cash' as const,
      reason: 'Customer Changed Mind',
      actorUid: ACTOR_UID,
      actorName: 'Cashier Ayesha',
      fbrEnabled: true,
      db: harness.db,
    };

    const results = await Promise.allSettled([
      executePartialReturnOrExchangeTx(payload),
      executePartialReturnOrExchangeTx(payload),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'OVER_RETURN' });
    expect(harness.getRetryCount()).toBeGreaterThanOrEqual(1);

    const okRes = (fulfilled[0] as PromiseFulfilledResult<
      Awaited<ReturnType<typeof executePartialReturnOrExchangeTx>>
    >).value;
    expect(okRes.needsFbrCreditNote).toBe(true);
    expect(okRes.returnRecord.fbrStatus).toBe('pending');
    expect(okRes.returnRecord.refundTotal).toBe(2970);

    // Polo variant M restored from 8 -> 10; parent stock 20 -> 22; sibling S/L untouched
    const updatedPolo = harness.getDoc(`stores/${STORE_ID}/products/${polo.id}`) as unknown as Product;
    expect(updatedPolo.stock).toBe(22);
    expect(updatedPolo.variants?.find((v) => v.id === 'var_m')?.stock).toBe(10);
    expect(updatedPolo.variants?.find((v) => v.id === 'var_s')?.stock).toBe(5);
    expect(updatedPolo.variants?.find((v) => v.id === 'var_l')?.stock).toBe(7);

    // Baseball Cap untouched
    expect(harness.getDoc(`stores/${STORE_ID}/products/prod_cap`)?.stock).toBe(4);

    // Sale returned tracking updated accurately
    const updatedSale = harness.getDoc(`stores/${STORE_ID}/sales/${sale.id}`) as unknown as Sale;
    expect(updatedSale.status).toBe('completed');
    expect(updatedSale.returnedQtyByKey?.[poloKey]).toBe(2);
    expect(updatedSale.totalReturnedAmount).toBe(2970);

    // Return, stockLog, and auditLog records written once
    expect(harness.getCollectionDocs(`stores/${STORE_ID}/returns`)).toHaveLength(1);
    const logs = harness.getCollectionDocs(`stores/${STORE_ID}/stockLogs`);
    expect(logs).toHaveLength(1);
    expect(logs[0].data.reason).toBe('return_restore');
    expect(logs[0].data.variantId).toBe('var_m');
    expect(logs[0].data.change).toBe(2);

    const audits = harness.getCollectionDocs(`stores/${STORE_ID}/auditLogs`);
    expect(audits).toHaveLength(1);
    expect(audits[0].data.action).toBe('sale_return');
    expect(audits[0].data.targetCollection).toBe('returns');
  });

  it('executes same-product variant exchange atomically and aborts cleanly when replacement stock is insufficient', async () => {
    const polo = makePoloProduct(); // M: 8, L: 7
    const sale = makeSampleSale(); // 2 x Polo M, 1 x Cap
    const poloKey = getLineItemKey(sale.items[0]);

    const harness = createMockReturnFirestore({
      [`stores/${STORE_ID}/sales/${sale.id}`]: sale as unknown as Record<string, unknown>,
      [`stores/${STORE_ID}/products/${polo.id}`]: polo as unknown as Record<string, unknown>,
    });

    configureReturnTxForTests({
      onlineChecker: () => true,
      txRunner: harness.txRunner,
      docRefFactory: harness.docRefFactory,
      incrementFn: harness.incrementFn,
      serverTimestampFn: harness.serverTimestampFn,
    });

    // 1. Fail first when asking for 10 units of Polo (L) when only 7 in stock
    await expect(
      executePartialReturnOrExchangeTx({
        storeId: STORE_ID,
        storeName: 'Karachi Fashion Mart',
        ownerId: OWNER_ID,
        saleId: sale.id,
        selectedLines: [{ lineKey: poloKey, returnQty: 1 }],
        exchangeItems: [
          {
            productId: polo.id,
            name: 'Cotton Polo Shirt (L)',
            variantId: 'var_l',
            variantName: 'L',
            quantity: 10,
            unitPrice: 1600,
            costPrice: 950,
            lineTotal: 16000,
            sku: 'POLO-L',
            barcode: '2010000000126',
          },
        ],
        refundMethod: 'exchange_net',
        exchangeNetMethod: 'cash',
        reason: 'Wrong Size / Item',
        actorUid: ACTOR_UID,
        actorName: 'Cashier Ayesha',
        fbrEnabled: false,
        db: harness.db,
      })
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_EXCHANGE_STOCK' });

    // Verify zero writes happened on aborted exchange
    expect(harness.getCollectionDocs(`stores/${STORE_ID}/returns`)).toHaveLength(0);

    // 2. Valid exchange: Return 1 x M (refundTotal 1485), take 1 x L (1600 + 10% tax = 1760) -> netExchangeDelta = +275
    const okExchange = await executePartialReturnOrExchangeTx({
      storeId: STORE_ID,
      storeName: 'Karachi Fashion Mart',
      ownerId: OWNER_ID,
      saleId: sale.id,
      selectedLines: [{ lineKey: poloKey, returnQty: 1 }],
      exchangeItems: [
        {
          productId: polo.id,
          name: 'Cotton Polo Shirt (L)',
          variantId: 'var_l',
          variantName: 'L',
          quantity: 1,
          unitPrice: 1600,
          costPrice: 950,
          lineTotal: 1600,
          sku: 'POLO-L',
          barcode: '2010000000126',
        },
      ],
      refundMethod: 'exchange_net',
      exchangeNetMethod: 'cash',
      reason: 'Wrong Size / Item',
      actorUid: ACTOR_UID,
      actorName: 'Cashier Ayesha',
      fbrEnabled: false,
      db: harness.db,
    });

    expect(okExchange.returnRecord.refundTotal).toBe(1485);
    expect(okExchange.returnRecord.exchangeNewTotal).toBe(1760);
    expect(okExchange.returnRecord.netExchangeDelta).toBe(275);
    expect(getReturnCashInflow(okExchange.returnRecord)).toBe(275);
    expect(getReturnCashOutflow(okExchange.returnRecord)).toBe(0);

    const updatedPolo = harness.getDoc(`stores/${STORE_ID}/products/${polo.id}`) as unknown as Product;
    // M: 8 + 1 = 9; L: 7 - 1 = 6; parent remains 20
    expect(updatedPolo.variants?.find((v) => v.id === 'var_m')?.stock).toBe(9);
    expect(updatedPolo.variants?.find((v) => v.id === 'var_l')?.stock).toBe(6);
    expect(updatedPolo.stock).toBe(20);

    const logs = harness.getCollectionDocs(`stores/${STORE_ID}/stockLogs`);
    expect(logs).toHaveLength(2);
    expect(logs.some((l) => l.data.reason === 'return_restore' && l.data.variantId === 'var_m')).toBe(true);
    expect(logs.some((l) => l.data.reason === 'sale' && l.data.variantId === 'var_l')).toBe(true);
  });

  it('reverses customer Udhaar balance and splits overflow to cash during Udhaar partial returns', async () => {
    const sale = makeSampleSale({
      paymentMethod: 'credit',
      customerId: 'cust_03001112222',
      customerName: 'Usman Traders',
      customerPhone: '0300-1112222',
    });
    const capKey = getLineItemKey(sale.items[1]); // 1 x Cap = 990 after 10% disc + 10% tax

    const harness = createMockReturnFirestore({
      [`stores/${STORE_ID}/sales/${sale.id}`]: sale as unknown as Record<string, unknown>,
      [`stores/${STORE_ID}/customers/cust_03001112222`]: {
        ownerId: OWNER_ID,
        storeId: STORE_ID,
        name: 'Usman Traders',
        phone: '0300-1112222',
        phoneDigits: '03001112222',
        creditBalance: 600,
        totalCreditIssued: 2000,
      },
    });

    configureReturnTxForTests({
      onlineChecker: () => true,
      txRunner: harness.txRunner,
      docRefFactory: harness.docRefFactory,
      incrementFn: harness.incrementFn,
      serverTimestampFn: harness.serverTimestampFn,
    });

    const res = await executePartialReturnOrExchangeTx({
      storeId: STORE_ID,
      storeName: 'Karachi Fashion Mart',
      ownerId: OWNER_ID,
      saleId: sale.id,
      selectedLines: [{ lineKey: capKey, returnQty: 1 }],
      refundMethod: 'udhaar_adjust',
      udhaarOverflowMethod: 'cash',
      reason: 'Quality Issue',
      actorUid: ACTOR_UID,
      actorName: 'Store Owner',
      fbrEnabled: false,
      db: harness.db,
    });

    expect(res.returnRecord.refundTotal).toBe(990);
    expect(res.returnRecord.creditReversed).toBe(600);
    expect(res.returnRecord.cashRefundedAmount).toBe(390);
    expect(getReturnCashOutflow(res.returnRecord)).toBe(390);

    const cust = harness.getDoc(`stores/${STORE_ID}/customers/cust_03001112222`);
    expect(cust?.creditBalance).toBe(0);
    expect(cust?.totalCreditIssued).toBe(1400);

    const ledger = harness.getCollectionDocs(`stores/${STORE_ID}/customerLedger`);
    expect(ledger).toHaveLength(1);
    expect(ledger[0].data.type).toBe('adjustment');
    expect(ledger[0].data.amount).toBe(600);
    expect(ledger[0].data.balanceAfter).toBe(0);
  });
});

describe('Firestore Rules, Blueprint & Indexes for Partial Returns / Exchanges', () => {
  it('enforces return record security, Action 4 cumulative bounds, return_restore stock logs, and returns composite indexes', () => {
    const rules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
    const blueprint = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'firebase-blueprint.json'), 'utf8')
    ) as Record<string, unknown>;
    const indexes = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'firestore.indexes.json'), 'utf8')
    ) as { indexes: Array<{ collectionGroup: string; fields: Array<{ fieldPath: string }> }> };

    expect(rules).toContain('match /returns/{returnId}');
    expect(rules).toContain('isValidReturnRecord(incoming(), storeId)');
    expect(rules).toContain('incoming().totalReturnedAmount <= existing().total');
    expect(rules).toContain("'returnedQtyByKey', 'totalReturnedAmount', 'updatedAt'");
    expect(rules).toContain("'return_restore'");
    expect(rules).toContain("data.action in ['sale_void', 'sale_return']");
    expect(rules).toContain("data.targetCollection in ['sales', 'returns']");
    expect(rules).toContain("'cashReturnsTotal'");
    expect(rules).toContain("'cashExchangeInTotal'");

    const bpText = JSON.stringify(blueprint);
    expect(bpText).toContain('ReturnRecord');
    expect(bpText).toContain('/stores/{storeId}/returns/{returnId}');
    expect(bpText).toContain('returnedQtyByKey');
    expect(bpText).toContain('totalReturnedAmount');

    const returnsIndexes = indexes.indexes.filter((idx) => idx.collectionGroup === 'returns');
    expect(returnsIndexes).toHaveLength(4);
  });
});
