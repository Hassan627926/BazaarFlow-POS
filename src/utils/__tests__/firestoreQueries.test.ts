import fs from 'node:fs';
import path from 'node:path';
import type { DocumentData, Query, QuerySnapshot } from 'firebase/firestore';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Sale } from '../../types';

const { onSnapshotMock } = vi.hoisted(() => ({
  onSnapshotMock: vi.fn(),
}));

vi.mock('firebase/firestore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('firebase/firestore')>();
  return {
    ...actual,
    onSnapshot: onSnapshotMock,
  };
});

import {
  getDateRangeStartKey,
  isMissingIndexError,
  isPermissionDeniedError,
  mergeSalesRecords,
  resolveStoreQueryScope,
  subscribeWithIndexFallback,
} from '../firestoreQueries';

function makeSale(
  id: string,
  overrides: Partial<Sale> & { createdAtMs?: number } = {}
): Sale {
  const { createdAtMs, ...rest } = overrides;
  return {
    id,
    ownerId: 'owner_1',
    storeId: 'store_1',
    clientSaleId: id,
    invoiceNumber: `INV-${id}`,
    dateKey: '2026-12-09',
    items: [],
    itemCount: 0,
    subtotal: 100,
    discount: 0,
    taxRate: 0,
    taxAmount: 0,
    total: 100,
    totalCost: 50,
    profit: 50,
    paymentMethod: 'cash',
    amountTendered: 100,
    changeDue: 0,
    orderType: 'takeaway',
    tableNumber: '',
    customerName: 'Walk-in',
    customerPhone: '',
    employeeId: '',
    employeeName: '',
    status: 'completed',
    createdAt:
      typeof createdAtMs === 'number'
        ? ({ toMillis: () => createdAtMs } as unknown as Sale['createdAt'])
        : null,
    updatedAt: null,
    ...rest,
  };
}

describe('firestoreQueries helpers', () => {
  it('resolveStoreQueryScope selects storeId in counter mode and ownerId in owner mode', () => {
    expect(
      resolveStoreQueryScope({
        storeId: 'store_abc',
        ownerId: 'owner_xyz',
        isStandaloneCounterMode: true,
      })
    ).toEqual({ field: 'storeId', value: 'store_abc' });

    expect(
      resolveStoreQueryScope({
        storeId: 'store_abc',
        ownerId: 'owner_xyz',
        isStandaloneCounterMode: false,
      })
    ).toEqual({ field: 'ownerId', value: 'owner_xyz' });

    expect(
      resolveStoreQueryScope({
        storeId: 'store_abc',
        ownerId: 'owner_xyz',
      })
    ).toEqual({ field: 'ownerId', value: 'owner_xyz' });
  });

  it('getDateRangeStartKey computes exact YYYY-MM-DD bounds across month boundaries', () => {
    expect(getDateRangeStartKey(7, new Date(2026, 11, 9, 12, 0, 0))).toBe('2026-12-03');
    expect(getDateRangeStartKey(7, new Date(2026, 2, 3, 12, 0, 0))).toBe('2026-02-25');
    expect(getDateRangeStartKey(30, new Date(2026, 2, 3, 12, 0, 0))).toBe('2026-02-02');
  });

  it('mergeSalesRecords preserves Today + Recent sales, deduplicates with later slice winning, and sorts newest first', () => {
    const recentSlice = [
      makeSale('s_yesterday', { dateKey: '2026-12-08', createdAtMs: 1_000, status: 'completed' }),
      makeSale('s_overlap', { dateKey: '2026-12-09', createdAtMs: 2_000, status: 'completed' }),
    ];
    const todaySlice = [
      makeSale('s_overlap', { dateKey: '2026-12-09', createdAtMs: 2_000, status: 'voided' }),
      makeSale('s_older_today', { dateKey: '2026-12-09', createdAtMs: 1_500 }),
      makeSale('s_newest_today', { dateKey: '2026-12-09', createdAtMs: 3_000 }),
    ];

    const merged = mergeSalesRecords(recentSlice, todaySlice);
    expect(merged.map((s) => s.id)).toEqual([
      's_newest_today',
      's_overlap',
      's_older_today',
      's_yesterday',
    ]);
    // Later array (todaySlice) overrides status on duplicate id
    expect(merged.find((s) => s.id === 's_overlap')?.status).toBe('voided');
  });

  it('isMissingIndexError identifies failed-precondition and requires-an-index errors only', () => {
    expect(isMissingIndexError({ code: 'failed-precondition', message: 'Index missing' })).toBe(true);
    expect(isMissingIndexError(new Error('The query requires an index. You can create it here'))).toBe(true);
    expect(isMissingIndexError({ code: 'permission-denied', message: 'Missing permissions' })).toBe(false);
    expect(isMissingIndexError(new Error('Network timeout'))).toBe(false);
  });

  it('isPermissionDeniedError identifies permission-denied codes and missing permissions messages', () => {
    expect(isPermissionDeniedError({ code: 'permission-denied', message: 'Denied' })).toBe(true);
    expect(isPermissionDeniedError({ code: 'firestore/permission-denied' })).toBe(true);
    expect(isPermissionDeniedError(new Error('Missing or insufficient permissions.'))).toBe(true);
    expect(isPermissionDeniedError({ code: 'failed-precondition', message: 'Index missing' })).toBe(false);
  });

  describe('subscribeWithIndexFallback', () => {
    beforeEach(() => {
      onSnapshotMock.mockReset();
    });

    it('falls back to bounded single-field query on missing-index error and cleans up active listener', () => {
      const primaryUnsub = vi.fn();
      const fallbackUnsub = vi.fn();
      const primaryQ = { id: 'primary' } as unknown as Query<DocumentData>;
      const fallbackQ = { id: 'fallback' } as unknown as Query<DocumentData>;
      const onNext = vi.fn();
      const onError = vi.fn();

      const captured: {
        primaryError?: (err: unknown) => void;
        fallbackNext?: (snap: QuerySnapshot<DocumentData>) => void;
      } = {};

      onSnapshotMock
        .mockImplementationOnce((_q, _next, errCb) => {
          captured.primaryError = errCb as (err: unknown) => void;
          return primaryUnsub;
        })
        .mockImplementationOnce((_q, nextCb) => {
          captured.fallbackNext = nextCb as (snap: QuerySnapshot<DocumentData>) => void;
          return fallbackUnsub;
        });

      const unsub = subscribeWithIndexFallback({
        primaryQuery: primaryQ,
        fallbackQuery: fallbackQ,
        onNext,
        onError,
      });

      expect(onSnapshotMock).toHaveBeenCalledTimes(1);
      expect(onSnapshotMock).toHaveBeenNthCalledWith(1, primaryQ, onNext, expect.any(Function));

      captured.primaryError?.(
        Object.assign(new Error('The query requires an index.'), { code: 'failed-precondition' })
      );

      expect(primaryUnsub).toHaveBeenCalledTimes(1);
      expect(onError).not.toHaveBeenCalled();
      expect(onSnapshotMock).toHaveBeenCalledTimes(2);
      expect(onSnapshotMock).toHaveBeenNthCalledWith(2, fallbackQ, onNext, onError);

      const fakeSnap = { docs: [] } as unknown as QuerySnapshot<DocumentData>;
      captured.fallbackNext?.(fakeSnap);
      expect(onNext).toHaveBeenCalledWith(fakeSnap);

      unsub();
      expect(fallbackUnsub).toHaveBeenCalledTimes(1);
    });

    it('propagates permission-denied errors without switching to fallback', () => {
      const primaryUnsub = vi.fn();
      const primaryQ = { id: 'primary' } as unknown as Query<DocumentData>;
      const fallbackQ = { id: 'fallback' } as unknown as Query<DocumentData>;
      const onNext = vi.fn();
      const onError = vi.fn();

      const captured: { primaryError?: (err: unknown) => void } = {};
      onSnapshotMock.mockImplementationOnce((_q, _next, errCb) => {
        captured.primaryError = errCb as (err: unknown) => void;
        return primaryUnsub;
      });

      subscribeWithIndexFallback({
        primaryQuery: primaryQ,
        fallbackQuery: fallbackQ,
        onNext,
        onError,
      });

      const permErr = Object.assign(new Error('Missing or insufficient permissions.'), {
        code: 'permission-denied',
      });
      captured.primaryError?.(permErr);

      expect(onError).toHaveBeenCalledWith(permErr);
      expect(onSnapshotMock).toHaveBeenCalledTimes(1);
    });
  });
});

describe('firestore.indexes.json integrity', () => {
  it('defines every composite index required by live bounded and on-demand queries', () => {
    const indexPath = path.resolve(process.cwd(), 'firestore.indexes.json');
    const raw = fs.readFileSync(indexPath, 'utf8');
    const parsed = JSON.parse(raw) as {
      indexes: Array<{
        collectionGroup: string;
        queryScope: string;
        fields: Array<{ fieldPath: string; order: string }>;
      }>;
      fieldOverrides: unknown[];
    };

    expect(Array.isArray(parsed.indexes)).toBe(true);
    expect(Array.isArray(parsed.fieldOverrides)).toBe(true);
    expect(parsed.indexes).toHaveLength(27);

    const signature = (entry: {
      collectionGroup: string;
      queryScope: string;
      fields: Array<{ fieldPath: string; order: string }>;
    }) =>
      `${entry.collectionGroup}[${entry.queryScope}]:${entry.fields
        .map((f) => `${f.fieldPath}:${f.order}`)
        .join(',')}`;

    const actual = new Set(parsed.indexes.map(signature));

    const expected: string[] = [
      'sales[COLLECTION]:ownerId:ASCENDING,createdAt:DESCENDING',
      'sales[COLLECTION]:storeId:ASCENDING,createdAt:DESCENDING',
      'sales[COLLECTION]:ownerId:ASCENDING,dateKey:DESCENDING,createdAt:DESCENDING',
      'sales[COLLECTION]:storeId:ASCENDING,dateKey:DESCENDING,createdAt:DESCENDING',
      'returns[COLLECTION]:ownerId:ASCENDING,createdAt:DESCENDING',
      'returns[COLLECTION]:storeId:ASCENDING,createdAt:DESCENDING',
      'returns[COLLECTION]:ownerId:ASCENDING,dateKey:DESCENDING,createdAt:DESCENDING',
      'returns[COLLECTION]:storeId:ASCENDING,dateKey:DESCENDING,createdAt:DESCENDING',
      'kotQueue[COLLECTION]:ownerId:ASCENDING,createdAt:DESCENDING',
      'kotQueue[COLLECTION]:storeId:ASCENDING,createdAt:DESCENDING',
      'printQueue[COLLECTION]:ownerId:ASCENDING,createdAt:DESCENDING',
      'printQueue[COLLECTION]:storeId:ASCENDING,createdAt:DESCENDING',
      'customers[COLLECTION]:ownerId:ASCENDING,updatedAt:DESCENDING',
      'customers[COLLECTION]:storeId:ASCENDING,updatedAt:DESCENDING',
      'customerLedger[COLLECTION]:ownerId:ASCENDING,createdAt:DESCENDING',
      'customerLedger[COLLECTION]:storeId:ASCENDING,createdAt:DESCENDING',
      'customerLedger[COLLECTION]:ownerId:ASCENDING,dateKey:DESCENDING,createdAt:DESCENDING',
      'customerLedger[COLLECTION]:storeId:ASCENDING,dateKey:DESCENDING,createdAt:DESCENDING',
      'customerLedger[COLLECTION]:ownerId:ASCENDING,customerId:ASCENDING,createdAt:DESCENDING',
      'customerLedger[COLLECTION]:storeId:ASCENDING,customerId:ASCENDING,createdAt:DESCENDING',
      'stockLogs[COLLECTION]:ownerId:ASCENDING,createdAt:DESCENDING',
      'expenses[COLLECTION]:ownerId:ASCENDING,dateKey:DESCENDING,createdAt:DESCENDING',
      'expenses[COLLECTION]:storeId:ASCENDING,dateKey:DESCENDING,createdAt:DESCENDING',
      'cashShifts[COLLECTION]:ownerId:ASCENDING,openedAt:DESCENDING',
      'cashShifts[COLLECTION]:storeId:ASCENDING,openedAt:DESCENDING',
      'purchaseBills[COLLECTION]:ownerId:ASCENDING,dateKey:DESCENDING,createdAt:DESCENDING',
      'supplierPayments[COLLECTION]:ownerId:ASCENDING,dateKey:DESCENDING,createdAt:DESCENDING',
    ];

    for (const sig of expected) {
      expect(actual.has(sig)).toBe(true);
    }
  });
});
