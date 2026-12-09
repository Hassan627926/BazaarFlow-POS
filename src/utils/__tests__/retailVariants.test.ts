import fs from 'node:fs';
import path from 'node:path';
import type { DocumentReference, Firestore } from 'firebase/firestore';
import { afterEach, describe, expect, it } from 'vitest';
import type { Product, ProductVariant, Sale } from '../../types';
import {
  findDuplicateBarcodesInStore,
  findProductOrVariantByBarcode,
  getVariantEffectiveStock,
  hasVariantStockTracking,
  recomputeParentMinStockFromVariants,
  recomputeParentStockFromVariants,
} from '../posHelpers';
import {
  configureSaleVoidForTests,
  executeSaleVoidTx,
  resetSaleVoidForTests,
  type VoidTxLike,
} from '../saleVoidTransaction';
import {
  configureVariantStockTxForTests,
  deductRetailVariantStockTx,
  resetVariantStockTxForTests,
  validateLocalRetailVariantStock,
  VariantStockError,
  verifyFreshRetailVariantStock,
  type VariantTxLike,
} from '../variantStockTransactions';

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

function createMockFirestore(initialDocs: Record<string, Record<string, unknown>> = {}) {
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
    updateFunction: (tx: VariantTxLike & VoidTxLike) => Promise<T>
  ): Promise<T> => {
    const maxAttempts = 15;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const readVersions = new Map<string, number>();
      const ops: BufferedOp[] = [];

      const tx: VariantTxLike & VoidTxLike = {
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

function makePoloShirtProduct(): Product {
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
    stock: 22,
    minStock: 9,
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
        minStock: 3,
      },
      {
        id: 'var_m',
        name: 'M',
        sku: 'POLO-M',
        barcode: '2010000000119',
        price: 1500,
        costPrice: 900,
        stock: 10,
        minStock: 3,
      },
      {
        id: 'var_l',
        name: 'L',
        sku: 'POLO-L',
        barcode: '2010000000126',
        price: 1600,
        costPrice: 950,
        stock: 7,
        minStock: 3,
      },
    ],
    createdAt: null,
    updatedAt: null,
  };
}

afterEach(() => {
  resetVariantStockTxForTests();
  resetSaleVoidForTests();
});

describe('Retail Variants Helpers (Stock Sum, Barcode Lookup & Duplicate Detection)', () => {
  it('computes parent stock & minStock sums cleanly and falls back for legacy dishes without variant stock', () => {
    const polo = makePoloShirtProduct();
    expect(hasVariantStockTracking(polo)).toBe(true);
    expect(recomputeParentStockFromVariants(polo.variants, 0)).toBe(22);
    expect(recomputeParentMinStockFromVariants(polo.variants, 0)).toBe(9);
    expect(getVariantEffectiveStock(polo, polo.variants![1])).toBe(10);

    // Restaurant legacy sizes without per-variant stock fallback cleanly
    const legacyBiryani: ProductVariant[] = [
      { id: 'v1', name: 'Half', price: 450 },
      { id: 'v2', name: 'Full', price: 850 },
    ];
    expect(hasVariantStockTracking({ variants: legacyBiryani })).toBe(false);
    expect(recomputeParentStockFromVariants(legacyBiryani, 14)).toBe(14);
  });

  it('matches variant barcode/SKU first and returns the exact variant without ambiguity', () => {
    const polo = makePoloShirtProduct();
    const sugar: Product = {
      ...polo,
      id: 'prod_sugar',
      name: 'Refined Sugar',
      sku: 'SUG-01',
      barcode: '2010000000999',
      variants: [
        { id: 'var_250g', name: '250g', sku: 'SUG-250', barcode: '2010000000256', price: 70, stock: 12 },
        { id: 'var_1kg', name: '1kg', sku: 'SUG-1KG', barcode: '2010000000263', price: 240, stock: 8 },
      ],
    };

    const mMatch = findProductOrVariantByBarcode([polo, sugar], '2010000000119');
    expect(mMatch?.product.id).toBe('prod_polo');
    expect(mMatch?.variant?.id).toBe('var_m');

    const skuMatch = findProductOrVariantByBarcode([polo, sugar], 'sug-1kg');
    expect(skuMatch?.product.id).toBe('prod_sugar');
    expect(skuMatch?.variant?.id).toBe('var_1kg');

    const parentMatch = findProductOrVariantByBarcode([polo, sugar], '2010000000999');
    expect(parentMatch?.product.id).toBe('prod_sugar');
    expect(parentMatch?.variant).toBeUndefined();
  });

  it('detects store-wide duplicate barcodes across parent and variant barcodes', () => {
    const p1 = makePoloShirtProduct();
    const p2: Product = {
      ...makePoloShirtProduct(),
      id: 'prod_jacket',
      name: 'Winter Jacket',
      barcode: '2010000000119', // collides with Polo (M)
      variants: [
        { id: 'v_xl', name: 'XL', barcode: '2010000000102', price: 3200, stock: 4 }, // collides with Polo (S)
      ],
    };

    const dupes = findDuplicateBarcodesInStore([p1, p2]);
    expect(dupes.size).toBe(2);
    expect(dupes.get('2010000000119')).toEqual(['Cotton Polo Shirt (M)', 'Winter Jacket']);
    expect(dupes.get('2010000000102')).toEqual(['Cotton Polo Shirt (S)', 'Winter Jacket (XL)']);
  });
});

describe('Retail Variant Checkout Deduction & Sale Void Restoration Transactions', () => {
  it('decrements only the purchased variant stock, recalculates parent sum, and logs variantId/variantName', async () => {
    const polo = makePoloShirtProduct();
    const harness = createMockFirestore({
      [`stores/${STORE_ID}/products/${polo.id}`]: polo as unknown as Record<string, unknown>,
    });

    configureVariantStockTxForTests({
      onlineChecker: () => true,
      txRunner: harness.txRunner,
      docRefFactory: harness.docRefFactory,
      serverTimestampFn: harness.serverTimestampFn,
    });

    const saleItems = [
      {
        productId: polo.id,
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
    ];

    expect(validateLocalRetailVariantStock(saleItems, [polo])).toBeNull();
    await verifyFreshRetailVariantStock({ storeId: STORE_ID, items: saleItems, db: harness.db });

    const res = await deductRetailVariantStockTx({
      storeId: STORE_ID,
      ownerId: OWNER_ID,
      invoiceNumber: 'INV-261209-1001',
      items: saleItems,
      cachedProducts: [polo],
      db: harness.db,
    });

    expect(res.mode).toBe('transaction');
    expect(res.updatedProductCount).toBe(1);
    expect(res.stockLogsWritten).toBe(1);

    const updatedProd = harness.getDoc(`stores/${STORE_ID}/products/${polo.id}`) as unknown as Product;
    expect(updatedProd.stock).toBe(20);
    expect(updatedProd.variants?.find((v) => v.id === 'var_s')?.stock).toBe(5);
    expect(updatedProd.variants?.find((v) => v.id === 'var_m')?.stock).toBe(8);
    expect(updatedProd.variants?.find((v) => v.id === 'var_l')?.stock).toBe(7);

    const stockLogs = harness.getCollectionDocs(`stores/${STORE_ID}/stockLogs`);
    expect(stockLogs).toHaveLength(1);
    expect(stockLogs[0].data.variantId).toBe('var_m');
    expect(stockLogs[0].data.variantName).toBe('M');
    expect(stockLogs[0].data.previousStock).toBe(10);
    expect(stockLogs[0].data.newStock).toBe(8);
    expect(stockLogs[0].data.change).toBe(-2);
    expect(stockLogs[0].data.reason).toBe('sale');
  });

  it('rejects out-of-stock or oversold variant before modifying Firestore even if sibling variants have stock', async () => {
    const polo = makePoloShirtProduct();
    polo.variants = polo.variants!.map((v) => (v.id === 'var_s' ? { ...v, stock: 0 } : v));
    polo.stock = 17;

    const harness = createMockFirestore({
      [`stores/${STORE_ID}/products/${polo.id}`]: polo as unknown as Record<string, unknown>,
    });

    configureVariantStockTxForTests({
      onlineChecker: () => true,
      txRunner: harness.txRunner,
      docRefFactory: harness.docRefFactory,
      serverTimestampFn: harness.serverTimestampFn,
    });

    const outItem = [
      {
        productId: polo.id,
        name: 'Cotton Polo Shirt (S)',
        variantId: 'var_s',
        variantName: 'S',
        quantity: 1,
        unitPrice: 1450,
        costPrice: 850,
        lineTotal: 1450,
        sku: 'POLO-S',
        barcode: '2010000000102',
      },
    ];

    expect(validateLocalRetailVariantStock(outItem, [polo])).toContain('out of stock');

    await expect(
      verifyFreshRetailVariantStock({ storeId: STORE_ID, items: outItem, db: harness.db })
    ).rejects.toThrow(VariantStockError);

    await expect(
      deductRetailVariantStockTx({
        storeId: STORE_ID,
        ownerId: OWNER_ID,
        invoiceNumber: 'INV-ERR-1',
        items: outItem,
        db: harness.db,
      })
    ).rejects.toThrow(/out of stock/i);

    const unchanged = harness.getDoc(`stores/${STORE_ID}/products/${polo.id}`) as unknown as Product;
    expect(unchanged.stock).toBe(17);
    expect(harness.getCollectionDocs(`stores/${STORE_ID}/stockLogs`)).toHaveLength(0);
  });

  it('restores exact variant stock and recomputes parent sum when a retail variant bill is voided', async () => {
    const polo = makePoloShirtProduct();
    // State right after selling 2 x M (so M is 8, parent is 20)
    polo.variants = polo.variants!.map((v) => (v.id === 'var_m' ? { ...v, stock: 8 } : v));
    polo.stock = 20;

    const completedSale: Sale = {
      id: 'sale_var_void_1',
      ownerId: OWNER_ID,
      storeId: STORE_ID,
      invoiceNumber: 'INV-261209-9901',
      dateKey: '2026-12-09',
      items: [
        {
          productId: polo.id,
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
      ],
      itemCount: 2,
      subtotal: 3000,
      discount: 0,
      taxRate: 0,
      taxAmount: 0,
      total: 3000,
      totalCost: 1800,
      profit: 1200,
      paymentMethod: 'cash',
      amountTendered: 3000,
      changeDue: 0,
      orderType: 'retail',
      tableNumber: '',
      customerName: 'Walk-in',
      customerPhone: '',
      status: 'completed',
      createdAt: null,
      updatedAt: null,
    };

    const harness = createMockFirestore({
      [`stores/${STORE_ID}/products/${polo.id}`]: polo as unknown as Record<string, unknown>,
      [`stores/${STORE_ID}/sales/${completedSale.id}`]: completedSale as unknown as Record<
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

    const voidRes = await executeSaleVoidTx({
      storeId: STORE_ID,
      ownerId: OWNER_ID,
      saleId: completedSale.id,
      reason: 'Customer Cancelled',
      actorUid: ACTOR_UID,
      actorName: 'Cashier Sara',
      fbrEnabled: false,
      db: harness.db,
    });

    expect(voidRes.restoredProductCount).toBe(1);

    const restoredProd = harness.getDoc(`stores/${STORE_ID}/products/${polo.id}`) as unknown as Product;
    expect(restoredProd.stock).toBe(22);
    expect(restoredProd.variants?.find((v) => v.id === 'var_s')?.stock).toBe(5);
    expect(restoredProd.variants?.find((v) => v.id === 'var_m')?.stock).toBe(10);
    expect(restoredProd.variants?.find((v) => v.id === 'var_l')?.stock).toBe(7);

    const stockLogs = harness.getCollectionDocs(`stores/${STORE_ID}/stockLogs`);
    expect(stockLogs).toHaveLength(1);
    expect(stockLogs[0].data.variantId).toBe('var_m');
    expect(stockLogs[0].data.variantName).toBe('M');
    expect(stockLogs[0].data.previousStock).toBe(8);
    expect(stockLogs[0].data.newStock).toBe(10);
    expect(stockLogs[0].data.change).toBe(2);
    expect(stockLogs[0].data.reason).toBe('void_restore');
  });
});

describe('Firestore Rules & Blueprint for Up to 24 Retail Variants & StockLogs Variant Fields', () => {
  it('supports up to 24 variants, variantId/variantName on stockLogs, and Counter Staff variants stock updates', () => {
    const rules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
    const blueprint = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'firebase-blueprint.json'), 'utf8')
    ) as Record<string, unknown>;

    expect(rules).toContain('data.variants.size() <= 24');
    expect(rules).toContain("(!('variantId' in data) || isValidId(data.variantId))");
    expect(rules).toContain(
      "(!('variantName' in data) || (data.variantName is string && data.variantName.size() <= 30))"
    );
    expect(rules).toContain("hasOnly(['stock', 'variants', 'updatedAt'])");

    const serializedBlueprint = JSON.stringify(blueprint);
    expect(serializedBlueprint).toContain('"maxItems":24');
    expect(serializedBlueprint).toContain('"variantId"');
    expect(serializedBlueprint).toContain('"variantName"');
  });
});
