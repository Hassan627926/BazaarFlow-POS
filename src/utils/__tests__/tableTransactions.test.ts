import fs from 'node:fs';
import path from 'node:path';
import type { DocumentReference, Firestore } from 'firebase/firestore';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SaleItem } from '../../types';
import {
  allocateDailyTokenTx,
  bookOrAddOnTableTx,
  configureTableTransactionsForTests,
  discardOfflineTableQueueItem,
  editTableOrderTx,
  flushOfflineTableQueue,
  getOfflineTableQueue,
  resetTableTransactionsForTests,
  sendTakeawayDeliveryKotTx,
  TableTransactionError,
  transferOrMergeTableTx,
  type TxLike,
} from '../tableTransactions';

const STORE_ID = 'store_rest_1';
const OWNER_ID = 'owner_1';
const DATE_KEY = '2026-12-09';

interface StoredRecord {
  version: number;
  data: Record<string, unknown>;
}

interface BufferedOp {
  type: 'set' | 'update' | 'delete';
  path: string;
  data?: Record<string, unknown>;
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

function createMockFirestoreHarness(initialDocs: Record<string, Record<string, unknown>> = {}) {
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
    updateFunction: (tx: TxLike) => Promise<T>
  ): Promise<T> => {
    const maxAttempts = 20;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const readVersions = new Map<string, number>();
      const ops: BufferedOp[] = [];

      const tx: TxLike = {
        async get(ref) {
          const mockRef = ref as unknown as MockRef;
          // Yield a microtask so concurrent Promise.all callers interleave reads and exercise retries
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
        delete(ref) {
          const mockRef = ref as unknown as MockRef;
          ops.push({ type: 'delete', path: mockRef.path });
        },
      };

      try {
        const result = await updateFunction(tx);

        // Phase 1 commit check: verify all read docs (and update/delete targets) still match versions
        for (const [docPath, expectedVer] of readVersions.entries()) {
          if (getVersion(docPath) !== expectedVer) {
            throw new OptimisticConflictError(docPath);
          }
        }
        for (const op of ops) {
          if (!readVersions.has(op.path) && (op.type === 'update' || op.type === 'delete')) {
            if (!store.has(op.path)) {
              throw new Error(`Document to ${op.type} does not exist: ${op.path}`);
            }
          }
        }

        // Apply buffered ops atomically
        for (const op of ops) {
          const prev = store.get(op.path);
          const nextVer = (prev?.version ?? 0) + 1;
          if (op.type === 'delete') {
            store.delete(op.path);
          } else if (op.type === 'set') {
            store.set(op.path, {
              version: nextVer,
              data: resolveFieldTransforms({}, op.data ?? {}),
            });
          } else if (op.type === 'update') {
            if (!prev) {
              throw new Error(`Cannot update missing document: ${op.path}`);
            }
            store.set(op.path, {
              version: nextVer,
              data: resolveFieldTransforms(prev.data, op.data ?? {}),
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
    deleteDocDirect(docPath: string) {
      store.delete(docPath);
    },
    getRetryCount() {
      return retryCount;
    },
  };
}

function makeItem(
  productId: string,
  name: string,
  quantity: number,
  unitPrice = 450,
  overrides: Partial<SaleItem> = {}
): SaleItem {
  return {
    productId,
    name,
    quantity,
    unitPrice,
    costPrice: 200,
    lineTotal: Number((unitPrice * quantity).toFixed(2)),
    sku: productId.toUpperCase(),
    barcode: '',
    ...overrides,
  };
}

describe('tableTransactions concurrency, stock integrity & offline queue', () => {
  beforeEach(async () => {
    await resetTableTransactionsForTests();
  });

  afterEach(async () => {
    await resetTableTransactionsForTests();
  });

  it('allocates strictly sequential unique daily tokens (1, 2, 3) under concurrent Promise.all pressure', async () => {
    const harness = createMockFirestoreHarness();
    configureTableTransactionsForTests({
      disableIndexedDb: true,
      onlineChecker: () => true,
      userIdProvider: () => 'counter_1',
      txRunner: harness.txRunner,
      docRefFactory: harness.docRefFactory,
      incrementFn: harness.incrementFn,
      serverTimestampFn: harness.serverTimestampFn,
    });

    const results = await Promise.all([
      allocateDailyTokenTx({ storeId: STORE_ID, dateKey: DATE_KEY, db: harness.db }),
      allocateDailyTokenTx({ storeId: STORE_ID, dateKey: DATE_KEY, db: harness.db }),
      allocateDailyTokenTx({ storeId: STORE_ID, dateKey: DATE_KEY, db: harness.db }),
    ]);

    const allocatedTokens = results.map((r) => r.tokenNumber).sort((a, b) => a - b);
    expect(allocatedTokens).toEqual([1, 2, 3]);
    expect(results.every((r) => r.queuedOffline === false)).toBe(true);
    expect(harness.getRetryCount()).toBeGreaterThanOrEqual(1);

    // Schema must match server Admin SDK (server/saleSettlementService.ts)
    const counterDoc = harness.getDoc(`stores/${STORE_ID}/counters/${DATE_KEY}`);
    expect(counterDoc).toBeDefined();
    expect(counterDoc?.storeId).toBe(STORE_ID);
    expect(counterDoc?.dateKey).toBe(DATE_KEY);
    expect(counterDoc?.lastToken).toBe(3);
    expect(counterDoc?.updatedAt).toBeDefined();
  });

  it('retries parallel bookOrAddOnTableTx add-ons on Table 4 so BOTH items and both stock deductions are preserved with zero token duplication', async () => {
    const harness = createMockFirestoreHarness({
      [`stores/${STORE_ID}/products/prod_burger`]: {
        name: 'Zinger Burger',
        stock: 10,
        unit: 'pcs',
        trackStock: true,
      },
      [`stores/${STORE_ID}/products/prod_fries`]: {
        name: 'Masala Fries',
        stock: 8,
        unit: 'pcs',
        trackStock: true,
      },
      [`stores/${STORE_ID}/tables/table_4`]: {
        ownerId: OWNER_ID,
        storeId: STORE_ID,
        tableNumber: '4',
        status: 'occupied',
        items: [makeItem('prod_burger', 'Zinger Burger', 1, 500)],
        itemCount: 1,
        subtotal: 500,
        totalCost: 200,
        customerName: 'Table Guest',
        employeeId: 'waiter_a',
        employeeName: 'Ali',
        tokenNumber: 7,
        version: 1,
      },
    });

    configureTableTransactionsForTests({
      disableIndexedDb: true,
      onlineChecker: () => true,
      userIdProvider: () => 'waiter_uid',
      txRunner: harness.txRunner,
      docRefFactory: harness.docRefFactory,
      incrementFn: harness.incrementFn,
      serverTimestampFn: harness.serverTimestampFn,
    });

    const [resA, resB] = await Promise.all([
      bookOrAddOnTableTx({
        storeId: STORE_ID,
        ownerId: OWNER_ID,
        tableNumber: '4',
        items: [makeItem('prod_burger', 'Zinger Burger', 2, 500)],
        customerName: 'Table Guest',
        employeeId: 'waiter_a',
        employeeName: 'Ali',
        source: 'waiter_mobile',
        expectExisting: true,
        preserveExistingEmployee: true,
        dateKey: DATE_KEY,
        db: harness.db,
      }),
      bookOrAddOnTableTx({
        storeId: STORE_ID,
        ownerId: OWNER_ID,
        tableNumber: '4',
        items: [makeItem('prod_fries', 'Masala Fries', 3, 250)],
        customerName: 'Table Guest',
        employeeId: 'waiter_b',
        employeeName: 'Bilal',
        source: 'waiter_mobile',
        expectExisting: true,
        preserveExistingEmployee: true,
        dateKey: DATE_KEY,
        db: harness.db,
      }),
    ]);

    expect(resA.tokenNumber).toBe(7);
    expect(resB.tokenNumber).toBe(7);
    expect(harness.getRetryCount()).toBeGreaterThanOrEqual(1);

    const tableDoc = harness.getDoc(`stores/${STORE_ID}/tables/table_4`);
    expect(tableDoc?.version).toBe(3);
    expect(tableDoc?.tokenNumber).toBe(7);

    const items = (tableDoc?.items ?? []) as SaleItem[];
    const burgerLine = items.find((i) => i.productId === 'prod_burger');
    const friesLine = items.find((i) => i.productId === 'prod_fries');
    expect(burgerLine?.quantity).toBe(3); // 1 initial + 2 add-on
    expect(friesLine?.quantity).toBe(3);  // 3 add-on

    // Stock decremented twice safely
    expect(harness.getDoc(`stores/${STORE_ID}/products/prod_burger`)?.stock).toBe(8);
    expect(harness.getDoc(`stores/${STORE_ID}/products/prod_fries`)?.stock).toBe(5);

    // Existing table add-on must NOT create/increment daily counter
    expect(harness.getDoc(`stores/${STORE_ID}/counters/${DATE_KEY}`)).toBeUndefined();

    // Two add-on KOTs persisted with original token #7 and status='pending' for counter auto-print
    const kots = harness.getCollectionDocs(`stores/${STORE_ID}/kotQueue`);
    expect(kots).toHaveLength(2);
    expect(kots.every((k) => k.data.tokenNumber === 7 && k.data.status === 'pending')).toBe(true);
  });

  it('aborts add-on cleanly with TABLE_ALREADY_SETTLED when counter deletes table before waiter commits, without deducting stock or creating ghost table', async () => {
    const harness = createMockFirestoreHarness({
      [`stores/${STORE_ID}/products/prod_karahi`]: {
        name: 'Chicken Karahi',
        stock: 5,
        unit: 'pcs',
        trackStock: true,
      },
    });

    configureTableTransactionsForTests({
      disableIndexedDb: true,
      onlineChecker: () => true,
      txRunner: harness.txRunner,
      docRefFactory: harness.docRefFactory,
      incrementFn: harness.incrementFn,
      serverTimestampFn: harness.serverTimestampFn,
    });

    await expect(
      bookOrAddOnTableTx({
        storeId: STORE_ID,
        ownerId: OWNER_ID,
        tableNumber: '4',
        items: [makeItem('prod_karahi', 'Chicken Karahi', 1, 1800)],
        customerName: 'Walk-in',
        employeeId: 'waiter_1',
        employeeName: 'Usman',
        source: 'waiter_mobile',
        expectExisting: true,
        dateKey: DATE_KEY,
        db: harness.db,
      })
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof TableTransactionError &&
        err.code === 'TABLE_ALREADY_SETTLED' &&
        err.message.includes('settled/closed')
    );

    expect(harness.getDoc(`stores/${STORE_ID}/tables/table_4`)).toBeUndefined();
    expect(harness.getDoc(`stores/${STORE_ID}/products/prod_karahi`)?.stock).toBe(5);
    expect(harness.getCollectionDocs(`stores/${STORE_ID}/kotQueue`)).toHaveLength(0);
  });

  it('allows only one waiter to claim the last 1 burger while second fails cleanly with INSUFFICIENT_STOCK', async () => {
    const harness = createMockFirestoreHarness({
      [`stores/${STORE_ID}/products/prod_last_burger`]: {
        name: 'Double Beef Burger',
        stock: 1,
        unit: 'pcs',
        trackStock: true,
      },
    });

    configureTableTransactionsForTests({
      disableIndexedDb: true,
      onlineChecker: () => true,
      txRunner: harness.txRunner,
      docRefFactory: harness.docRefFactory,
      incrementFn: harness.incrementFn,
      serverTimestampFn: harness.serverTimestampFn,
    });

    const settled = await Promise.allSettled([
      bookOrAddOnTableTx({
        storeId: STORE_ID,
        ownerId: OWNER_ID,
        tableNumber: '1',
        items: [makeItem('prod_last_burger', 'Double Beef Burger', 1, 750)],
        customerName: 'Guest 1',
        employeeId: 'w1',
        employeeName: 'Waiter 1',
        source: 'waiter_mobile',
        expectExisting: false,
        dateKey: DATE_KEY,
        db: harness.db,
      }),
      bookOrAddOnTableTx({
        storeId: STORE_ID,
        ownerId: OWNER_ID,
        tableNumber: '2',
        items: [makeItem('prod_last_burger', 'Double Beef Burger', 1, 750)],
        customerName: 'Guest 2',
        employeeId: 'w2',
        employeeName: 'Waiter 2',
        source: 'waiter_mobile',
        expectExisting: false,
        dateKey: DATE_KEY,
        db: harness.db,
      }),
    ]);

    const fulfilled = settled.filter((s) => s.status === 'fulfilled');
    const rejected = settled.filter((s) => s.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const failureReason = (rejected[0] as PromiseRejectedResult).reason;
    expect(failureReason).toBeInstanceOf(TableTransactionError);
    expect((failureReason as TableTransactionError).code).toBe('INSUFFICIENT_STOCK');
    expect(harness.getDoc(`stores/${STORE_ID}/products/prod_last_burger`)?.stock).toBe(0);
    // Only 1 token allocated, not 2
    expect(harness.getDoc(`stores/${STORE_ID}/counters/${DATE_KEY}`)?.lastToken).toBe(1);
  });

  it('skips stock checks and stock deductions/logs completely for dishes with trackStock === false', async () => {
    const harness = createMockFirestoreHarness({
      [`stores/${STORE_ID}/products/prod_untracked_chai`]: {
        name: 'Special Doodh Patti',
        stock: 0,
        unit: 'cup',
        trackStock: false,
      },
    });

    configureTableTransactionsForTests({
      disableIndexedDb: true,
      onlineChecker: () => true,
      txRunner: harness.txRunner,
      docRefFactory: harness.docRefFactory,
      incrementFn: harness.incrementFn,
      serverTimestampFn: harness.serverTimestampFn,
    });

    const bookRes = await bookOrAddOnTableTx({
      storeId: STORE_ID,
      ownerId: OWNER_ID,
      tableNumber: '5',
      items: [makeItem('prod_untracked_chai', 'Special Doodh Patti', 6, 120)],
      customerName: 'Chai Table',
      employeeId: 'emp_1',
      employeeName: 'Cashier',
      source: 'counter',
      expectExisting: false,
      dateKey: DATE_KEY,
      db: harness.db,
    });

    expect(bookRes.tokenNumber).toBe(1);
    expect(harness.getDoc(`stores/${STORE_ID}/products/prod_untracked_chai`)?.stock).toBe(0);
    expect(harness.getCollectionDocs(`stores/${STORE_ID}/stockLogs`)).toHaveLength(0);

    // Edit untracked dish upwards & cancel -> still never touches stock or stockLogs
    await editTableOrderTx({
      storeId: STORE_ID,
      ownerId: OWNER_ID,
      tableId: 'table_5',
      tableNumber: '5',
      nextItems: [makeItem('prod_untracked_chai', 'Special Doodh Patti', 10, 120)],
      customerName: 'Chai Table',
      employeeId: 'emp_1',
      employeeName: 'Cashier',
      source: 'counter',
      printRevisedKot: false,
      db: harness.db,
    });

    expect(harness.getDoc(`stores/${STORE_ID}/products/prod_untracked_chai`)?.stock).toBe(0);
    expect(harness.getCollectionDocs(`stores/${STORE_ID}/stockLogs`)).toHaveLength(0);
  });

  it('reconciles net stock delta on editTableOrderTx and creates revised KOT for kitchen visibility even when printRevisedKot=false', async () => {
    const harness = createMockFirestoreHarness({
      [`stores/${STORE_ID}/products/prod_tikka`]: {
        name: 'Chicken Tikka',
        stock: 10,
        unit: 'pcs',
        trackStock: true,
      },
      [`stores/${STORE_ID}/products/prod_naan`]: {
        name: 'Roghni Naan',
        stock: 20,
        unit: 'pcs',
        trackStock: true,
      },
      [`stores/${STORE_ID}/tables/table_3`]: {
        ownerId: OWNER_ID,
        storeId: STORE_ID,
        tableNumber: '3',
        status: 'occupied',
        items: [
          makeItem('prod_tikka', 'Chicken Tikka', 3, 400),
          makeItem('prod_naan', 'Roghni Naan', 4, 80),
        ],
        itemCount: 7,
        subtotal: 1520,
        totalCost: 800,
        customerName: 'Family 3',
        employeeId: 'c1',
        employeeName: 'Cashier',
        tokenNumber: 12,
        version: 1,
      },
      [`stores/${STORE_ID}/kotQueue/kot_initial_3`]: {
        ownerId: OWNER_ID,
        storeId: STORE_ID,
        ticketNumber: 'KOT-T3-0001',
        tableNumber: '3',
        ticketKind: 'new',
        kitchenStatus: 'preparing',
      },
    });

    configureTableTransactionsForTests({
      disableIndexedDb: true,
      onlineChecker: () => true,
      txRunner: harness.txRunner,
      docRefFactory: harness.docRefFactory,
      incrementFn: harness.incrementFn,
      serverTimestampFn: harness.serverTimestampFn,
    });

    // Reduce tikka 3 -> 1 (-2 restored) and increase naan 4 -> 6 (+2 deducted), printRevisedKot=false
    const editRes = await editTableOrderTx({
      storeId: STORE_ID,
      ownerId: OWNER_ID,
      tableId: 'table_3',
      tableNumber: '3',
      nextItems: [
        makeItem('prod_tikka', 'Chicken Tikka', 1, 400),
        makeItem('prod_naan', 'Roghni Naan', 6, 80),
      ],
      customerName: 'Family 3',
      employeeId: 'c1',
      employeeName: 'Cashier',
      source: 'counter',
      printRevisedKot: false,
      db: harness.db,
    });

    expect(editRes.hasItemChanges).toBe(true);
    expect(editRes.isCancelled).toBe(false);
    expect(editRes.tokenNumber).toBe(12);
    expect(harness.getDoc(`stores/${STORE_ID}/products/prod_tikka`)?.stock).toBe(12);
    expect(harness.getDoc(`stores/${STORE_ID}/products/prod_naan`)?.stock).toBe(18);

    const revKot = harness.getDoc(`stores/${STORE_ID}/kotQueue/${editRes.revKotId}`);
    expect(revKot?.ticketKind).toBe('revised');
    expect(revKot?.tokenNumber).toBe(12);
    expect(revKot?.kitchenStatus).toBe('preparing');
    expect(revKot?.status).toBe('printed');

    // Full cancel restores remaining items, deletes table, closes active KOT, writes cancellation revision KOT
    const cancelRes = await editTableOrderTx({
      storeId: STORE_ID,
      ownerId: OWNER_ID,
      tableId: 'table_3',
      tableNumber: '3',
      nextItems: [],
      customerName: 'Family 3',
      employeeId: 'c1',
      employeeName: 'Cashier',
      source: 'counter',
      printRevisedKot: false,
      activeKotIds: ['kot_initial_3'],
      db: harness.db,
    });

    expect(cancelRes.isCancelled).toBe(true);
    expect(harness.getDoc(`stores/${STORE_ID}/tables/table_3`)).toBeUndefined();
    expect(harness.getDoc(`stores/${STORE_ID}/products/prod_tikka`)?.stock).toBe(13);
    expect(harness.getDoc(`stores/${STORE_ID}/products/prod_naan`)?.stock).toBe(24);
    expect(harness.getDoc(`stores/${STORE_ID}/kotQueue/kot_initial_3`)?.kitchenStatus).toBe('served');
    expect(harness.getDoc(`stores/${STORE_ID}/kotQueue/${cancelRes.revKotId}`)?.ticketKind).toBe('revised');
  });

  it('merges/transfers tables transactionally, preserves tokenNumber, updates kotQueue tableNumber, and aborts cleanly if merge target settled', async () => {
    const harness = createMockFirestoreHarness({
      [`stores/${STORE_ID}/tables/table_2`]: {
        ownerId: OWNER_ID,
        storeId: STORE_ID,
        tableNumber: '2',
        status: 'occupied',
        items: [makeItem('prod_a', 'Biryani', 2, 350)],
        itemCount: 2,
        subtotal: 700,
        totalCost: 300,
        customerName: 'Hamza',
        employeeId: 'w1',
        employeeName: 'Waiter 1',
        tokenNumber: 14,
        version: 1,
      },
      [`stores/${STORE_ID}/tables/table_9`]: {
        ownerId: OWNER_ID,
        storeId: STORE_ID,
        tableNumber: '9',
        status: 'occupied',
        items: [makeItem('prod_b', 'Raita', 1, 80)],
        itemCount: 1,
        subtotal: 80,
        totalCost: 20,
        customerName: 'Sana',
        employeeId: 'w2',
        employeeName: 'Waiter 2',
        tokenNumber: 9,
        version: 2,
      },
      [`stores/${STORE_ID}/kotQueue/kot_t2`]: {
        ownerId: OWNER_ID,
        storeId: STORE_ID,
        ticketNumber: 'KOT-T2-001',
        tableNumber: '2',
        ticketKind: 'new',
        kitchenStatus: 'preparing',
      },
    });

    configureTableTransactionsForTests({
      disableIndexedDb: true,
      onlineChecker: () => true,
      txRunner: harness.txRunner,
      docRefFactory: harness.docRefFactory,
      incrementFn: harness.incrementFn,
      serverTimestampFn: harness.serverTimestampFn,
    });

    // If Table 10 is empty/settled, expectMerge=true must abort with TARGET_TABLE_SETTLED
    await expect(
      transferOrMergeTableTx({
        storeId: STORE_ID,
        ownerId: OWNER_ID,
        sourceTableId: 'table_2',
        sourceTableNumber: '2',
        targetTableNumber: '10',
        expectMerge: true,
        fallbackEmployeeId: 'c1',
        fallbackEmployeeName: 'Cashier',
        source: 'counter',
        notifyKot: true,
        activeSourceKotIds: ['kot_t2'],
        db: harness.db,
      })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof TableTransactionError && err.code === 'TARGET_TABLE_SETTLED'
    );

    // Valid merge Table 2 -> Table 9
    const mergeRes = await transferOrMergeTableTx({
      storeId: STORE_ID,
      ownerId: OWNER_ID,
      sourceTableId: 'table_2',
      sourceTableNumber: '2',
      targetTableNumber: '9',
      expectMerge: true,
      fallbackEmployeeId: 'c1',
      fallbackEmployeeName: 'Cashier',
      source: 'counter',
      notifyKot: true,
      activeSourceKotIds: ['kot_t2'],
      db: harness.db,
    });

    expect(mergeRes.isMerge).toBe(true);
    expect(mergeRes.tokenNumber).toBe(9);
    expect(mergeRes.finalItemCount).toBe(3);
    expect(harness.getDoc(`stores/${STORE_ID}/tables/table_2`)).toBeUndefined();

    const mergedTarget = harness.getDoc(`stores/${STORE_ID}/tables/table_9`);
    expect(mergedTarget?.tokenNumber).toBe(9);
    expect(mergedTarget?.customerName).toBe('Sana & Hamza');
    expect(harness.getDoc(`stores/${STORE_ID}/kotQueue/kot_t2`)?.tableNumber).toBe('9');
    expect(harness.getDoc(`stores/${STORE_ID}/kotQueue/${mergeRes.shiftKotId}`)?.tableNumber).toBe('9');
  });

  it('never hangs offline, enqueues locally with clear warning, and syncs/detects conflicts when internet returns', async () => {
    const harness = createMockFirestoreHarness({
      [`stores/${STORE_ID}/products/prod_wrap`]: {
        name: 'Chicken Shawarma',
        stock: 10,
        unit: 'pcs',
        trackStock: true,
      },
    });

    let isOnline = false;
    const txRunnerSpy = vi.fn();
    const trackedTxRunner: typeof harness.txRunner = (firestore, updateFn) => {
      txRunnerSpy();
      return harness.txRunner(firestore, updateFn);
    };

    configureTableTransactionsForTests({
      disableIndexedDb: true,
      onlineChecker: () => isOnline,
      userIdProvider: () => 'waiter_offline',
      txRunner: trackedTxRunner,
      docRefFactory: harness.docRefFactory,
      incrementFn: harness.incrementFn,
      serverTimestampFn: harness.serverTimestampFn,
    });

    // Offline token allocation does NOT call Firestore transaction or hang
    const offTok = await allocateDailyTokenTx({
      storeId: STORE_ID,
      dateKey: DATE_KEY,
      fallbackLocalToken: 4,
      db: harness.db,
    });
    expect(offTok.queuedOffline).toBe(true);
    expect(offTok.tokenNumber).toBe(4);
    expect(offTok.warning).toContain('Offline mode');
    expect(txRunnerSpy).not.toHaveBeenCalled();

    // Offline book + takeaway KOT queue cleanly
    const offBook = await bookOrAddOnTableTx({
      storeId: STORE_ID,
      ownerId: OWNER_ID,
      tableNumber: '6',
      items: [makeItem('prod_wrap', 'Chicken Shawarma', 2, 300)],
      customerName: 'Offline Guest',
      employeeId: 'w1',
      employeeName: 'Bilal',
      source: 'waiter_mobile',
      expectExisting: false,
      fallbackLocalToken: 5,
      dateKey: DATE_KEY,
      db: harness.db,
    });
    expect(offBook.queuedOffline).toBe(true);
    expect(offBook.warning).toContain('local queue');

    const offKot = await sendTakeawayDeliveryKotTx({
      storeId: STORE_ID,
      ownerId: OWNER_ID,
      orderType: 'takeaway',
      items: [makeItem('prod_wrap', 'Chicken Shawarma', 1, 300)],
      customerName: 'Walk-in',
      employeeId: 'c1',
      employeeName: 'Cashier',
      fallbackLocalToken: 6,
      dateKey: DATE_KEY,
      db: harness.db,
    });
    expect(offKot.queuedOffline).toBe(true);

    // Offline edit on already-settled Table 8 (will turn into terminal conflict on reconnect)
    await editTableOrderTx({
      storeId: STORE_ID,
      ownerId: OWNER_ID,
      tableId: 'table_8',
      tableNumber: '8',
      nextItems: [makeItem('prod_wrap', 'Chicken Shawarma', 1, 300)],
      customerName: 'Missing Guest',
      employeeId: 'c1',
      employeeName: 'Cashier',
      source: 'counter',
      printRevisedKot: false,
      db: harness.db,
    });

    expect(txRunnerSpy).not.toHaveBeenCalled();
    expect((await getOfflineTableQueue(STORE_ID))).toHaveLength(3);

    // Reconnect and flush FIFO
    isOnline = true;
    await flushOfflineTableQueue(harness.db);

    expect(txRunnerSpy).toHaveBeenCalledTimes(3);
    expect(harness.getDoc(`stores/${STORE_ID}/tables/table_6`)?.tokenNumber).toBe(1);
    expect(harness.getDoc(`stores/${STORE_ID}/counters/${DATE_KEY}`)?.lastToken).toBe(2);
    expect(harness.getDoc(`stores/${STORE_ID}/products/prod_wrap`)?.stock).toBe(8);

    const remainingQueue = await getOfflineTableQueue(STORE_ID);
    expect(remainingQueue).toHaveLength(1);
    expect(remainingQueue[0].status).toBe('conflict');
    expect(remainingQueue[0].conflictReason).toContain('settled/closed');

    await discardOfflineTableQueueItem(remainingQueue[0].id);
    expect((await getOfflineTableQueue(STORE_ID))).toHaveLength(0);
  });

  it('enforces monotonic counter create/update invariants and TableSession tokenNumber/version in firestore.rules', () => {
    const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
    const rules = fs.readFileSync(rulesPath, 'utf8');

    // Note: @firebase/rules-unit-testing & Firestore Emulator are Not found in package.json;
    // verify exact rule predicates and counter monotonic guard here + lint via eslint-plugin-security-rules.
    const counterBlockStart = rules.indexOf('match /counters/{dateKey}');
    expect(counterBlockStart).toBeGreaterThan(-1);
    const counterBlockEnd = rules.indexOf('match /walletTransactions/{txnRef}', counterBlockStart);
    const counterBlock = rules.slice(counterBlockStart, counterBlockEnd);

    expect(counterBlock).toContain('allow get:');
    expect(counterBlock).toContain('allow list:');
    expect(counterBlock).toContain('isStoreOwner(storeId)');
    expect(counterBlock).toContain('isActiveCounterStaff(storeId)');
    expect(counterBlock).toContain('(isActiveWaiter(storeId) && isRestaurantStore(storeId))');

    // First create must initialize lastToken == 1
    expect(counterBlock).toContain('incoming().lastToken == 1');
    // Subsequent updates must strictly increment (+1), blocking decrements or skips
    expect(counterBlock).toContain('incoming().lastToken == existing().lastToken + 1');
    expect(counterBlock).toContain('incoming().storeId == existing().storeId');
    expect(counterBlock).toContain('incoming().dateKey == existing().dateKey');
    expect(counterBlock).toContain('allow delete: if false;');

    // isValidTableSession & /tables/{tableId} update allow optional tokenNumber + version
    expect(rules).toContain('function isValidTableSession(data, storeId)');
    expect(rules).toContain("'tokenNumber', 'version'");
    expect(rules).toContain(
      "(!('tokenNumber' in existing()) || !('tokenNumber' in incoming()) || incoming().tokenNumber == existing().tokenNumber)"
    );

    // Counter staff allowed 'adjustment' stockLogs for restaurant table edits/cancellations
    expect(rules).toContain("(isRestaurantStore(storeId) && incoming().reason == 'adjustment')");

    // Allow transactional tx.get() on non-existent docs (resource == null) for empty table booking/shift
    const tablesBlockStart = rules.indexOf('match /tables/{tableId}');
    const tablesBlockEnd = rules.indexOf('match /customers/{customerId}', tablesBlockStart);
    const tablesBlock = rules.slice(tablesBlockStart, tablesBlockEnd);
    expect(tablesBlock).toContain('resource == null');
    expect(tablesBlock).toContain('resource != null');

    const productsBlockStart = rules.indexOf('match /products/{productId}');
    const productsBlockEnd = rules.indexOf('match /sales/{saleId}', productsBlockStart);
    const productsBlock = rules.slice(productsBlockStart, productsBlockEnd);
    expect(productsBlock).toContain('resource == null');

    const kotBlockStart = rules.indexOf('match /kotQueue/{kotId}');
    const kotBlockEnd = rules.indexOf('match /printQueue/{printId}', kotBlockStart);
    const kotBlock = rules.slice(kotBlockStart, kotBlockEnd);
    expect(kotBlock).toContain('resource == null');
  });
});
