import {
  collection,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  type DocumentData,
  type Query,
  type QueryConstraint,
  type QueryDocumentSnapshot,
  type QuerySnapshot,
  startAfter,
  where,
} from 'firebase/firestore';
import { db } from '../firebase';
import type { CustomerLedgerEntry, Expense, ReturnRecord, Sale } from '../types';
import { getTodayDateKey } from './posHelpers';

export const LIVE_WINDOW_LIMITS = {
  STORES: 100,
  ACCESS_GRANTS: 100,
  EMPLOYEES: 200,
  PRODUCTS: 500,
  TABLES: 100,
  SALES_TODAY: 500,
  SALES_RECENT: 60,
  KOT_QUEUE: 80,
  PRINT_QUEUE: 50,
  CUSTOMERS: 500,
  CUSTOMER_LEDGER: 150,
  STOCK_LOGS: 150,
  EXPENSES: 150,
  RETURNS: 150,
  CASH_SHIFTS: 40,
  SUPPLIERS: 300,
  PURCHASE_BILLS: 120,
  SUPPLIER_PAYMENTS: 150,
  SUPER_ADMIN_STORES: 250,
  SALES_PAGE_SIZE: 50,
  SALES_CUSTOM_DATE_LIMIT: 200,
  ANALYTICS_RANGE_SALES_LIMIT: 2000,
  ANALYTICS_RANGE_AUX_LIMIT: 1000,
  CUSTOMER_KHATA_LIMIT: 200,
} as const;

export type QueryScopeField = 'ownerId' | 'storeId';

export interface StoreQueryScope {
  field: QueryScopeField;
  value: string;
}

export function resolveStoreQueryScope(options: {
  storeId: string;
  ownerId: string;
  isStandaloneCounterMode?: boolean;
}): StoreQueryScope {
  if (options.isStandaloneCounterMode) {
    return { field: 'storeId', value: options.storeId };
  }
  return { field: 'ownerId', value: options.ownerId };
}

export function getDateRangeStartKey(days: number, anchorDate: Date = new Date()): string {
  const safeDays = Math.max(1, Math.floor(days));
  const d = new Date(anchorDate);
  d.setDate(d.getDate() - (safeDays - 1));
  return getTodayDateKey(d);
}

export function getTimestampMillis(
  ts: { toMillis?: () => number; seconds?: number } | null | undefined
): number {
  if (!ts) return 0;
  if (typeof ts.toMillis === 'function') {
    const ms = ts.toMillis();
    return Number.isFinite(ms) ? ms : 0;
  }
  if (typeof ts.seconds === 'number' && Number.isFinite(ts.seconds)) {
    return ts.seconds * 1000;
  }
  return 0;
}

/**
 * Merges multiple arrays of sales (e.g. Today live window + Recent live window + paginated pages),
 * deduplicating by `id` (later entries win so fresher live updates override older snapshots)
 * and sorting descending by createdAt timestamp (falling back to dateKey + invoiceNumber).
 */
export function mergeSalesRecords(...lists: Sale[][]): Sale[] {
  const map = new Map<string, Sale>();
  for (const list of lists) {
    for (const item of list) {
      if (!item?.id) continue;
      map.set(item.id, item);
    }
  }
  return Array.from(map.values()).sort((a, b) => {
    const tA = getTimestampMillis(a.createdAt);
    const tB = getTimestampMillis(b.createdAt);
    if (tB !== tA) return tB - tA;
    if (b.dateKey !== a.dateKey) return b.dateKey.localeCompare(a.dateKey);
    return b.invoiceNumber.localeCompare(a.invoiceNumber);
  });
}

export function mergeDateKeyRecords<
  T extends { id: string; dateKey: string; createdAt?: { toMillis?: () => number; seconds?: number } | null }
>(...lists: T[][]): T[] {
  const map = new Map<string, T>();
  for (const list of lists) {
    for (const item of list) {
      if (!item?.id) continue;
      map.set(item.id, item);
    }
  }
  return Array.from(map.values()).sort((a, b) => {
    if (b.dateKey !== a.dateKey) return b.dateKey.localeCompare(a.dateKey);
    return getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt);
  });
}

export function mergeCreatedAtRecords<
  T extends { id: string; createdAt?: { toMillis?: () => number; seconds?: number } | null }
>(...lists: T[][]): T[] {
  const map = new Map<string, T>();
  for (const list of lists) {
    for (const item of list) {
      if (!item?.id) continue;
      map.set(item.id, item);
    }
  }
  return Array.from(map.values()).sort(
    (a, b) => getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt)
  );
}

export function isMissingIndexError(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return code === 'failed-precondition' || msg.toLowerCase().includes('requires an index');
}

export function isPermissionDeniedError(err: unknown): boolean {
  const code = String((err as { code?: unknown } | null)?.code ?? '').toLowerCase();
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return (
    code === 'permission-denied' ||
    code.endsWith('/permission-denied') ||
    msg.toLowerCase().includes('missing or insufficient permissions')
  );
}

export function subscribeWithIndexFallback(options: {
  primaryQuery: Query<DocumentData>;
  fallbackQuery?: Query<DocumentData> | null;
  onNext: (snap: QuerySnapshot<DocumentData>) => void;
  onError: (err: unknown) => void;
  label?: string;
}): () => void {
  let disposed = false;
  let switchedToFallback = false;
  let primaryUnsub: (() => void) | null = null;
  let fallbackUnsub: (() => void) | null = null;

  const attachFallback = () => {
    if (disposed || !options.fallbackQuery || switchedToFallback) return;
    switchedToFallback = true;
    try {
      primaryUnsub?.();
    } catch {
      // ignore cleanup failure on errored listener
    }
    primaryUnsub = null;
    fallbackUnsub = onSnapshot(options.fallbackQuery, options.onNext, options.onError);
    if (disposed) {
      fallbackUnsub();
      fallbackUnsub = null;
    }
  };

  primaryUnsub = onSnapshot(
    options.primaryQuery,
    options.onNext,
    (err) => {
      if (disposed) return;
      if (!switchedToFallback && options.fallbackQuery && isMissingIndexError(err)) {
        if (options.label) {
          console.warn(
            `[Firestore] Missing composite index for "${options.label}"; using bounded single-field fallback until firestore.indexes.json is deployed.`
          );
        }
        attachFallback();
        return;
      }
      options.onError(err);
    }
  );

  if (disposed || switchedToFallback) {
    primaryUnsub();
    primaryUnsub = null;
  }

  return () => {
    disposed = true;
    primaryUnsub?.();
    primaryUnsub = null;
    fallbackUnsub?.();
    fallbackUnsub = null;
  };
}

export interface SalesPageResult {
  items: Sale[];
  lastDoc: QueryDocumentSnapshot<DocumentData> | null;
  hasMore: boolean;
  fromCache: boolean;
}

export async function fetchSalesPage(params: {
  storeId: string;
  scope: StoreQueryScope;
  pageSize?: number;
  cursor?: QueryDocumentSnapshot<DocumentData> | null;
  dateKey?: string;
}): Promise<SalesPageResult> {
  const pageSize = params.pageSize ?? LIVE_WINDOW_LIMITS.SALES_PAGE_SIZE;
  const scopeConstraint = where(params.scope.field, '==', params.scope.value);
  const constraints: QueryConstraint[] = [scopeConstraint];

  if (params.dateKey) {
    constraints.push(where('dateKey', '==', params.dateKey));
  }
  constraints.push(orderBy('createdAt', 'desc'));
  if (params.cursor) {
    constraints.push(startAfter(params.cursor));
  }
  constraints.push(limit(pageSize));

  const salesCol = collection(db, 'stores', params.storeId, 'sales');
  try {
    const snap = await getDocs(query(salesCol, ...constraints));
    const items: Sale[] = snap.docs.map((d) => ({
      id: d.id,
      ...(d.data({ serverTimestamps: 'estimate' }) as Omit<Sale, 'id'>),
    }));
    const lastDoc = snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : null;
    return {
      items,
      lastDoc,
      hasMore: snap.docs.length >= pageSize,
      fromCache: snap.metadata.fromCache,
    };
  } catch (err) {
    if (!isMissingIndexError(err) || params.cursor) {
      throw err;
    }
    const fallbackSnap = await getDocs(query(salesCol, scopeConstraint, limit(1000)));
    let items: Sale[] = fallbackSnap.docs.map((d) => ({
      id: d.id,
      ...(d.data({ serverTimestamps: 'estimate' }) as Omit<Sale, 'id'>),
    }));
    if (params.dateKey) {
      items = items.filter((s) => s.dateKey === params.dateKey);
    }
    items = mergeSalesRecords(items);
    return {
      items: items.slice(0, Math.max(pageSize, 200)),
      lastDoc: null,
      hasMore: false,
      fromCache: fallbackSnap.metadata.fromCache,
    };
  }
}

export interface AnalyticsRangeResult {
  sales: Sale[];
  expenses: Expense[];
  returns: ReturnRecord[];
  customerLedger: CustomerLedgerEntry[];
  truncatedSales: boolean;
  fromCache: boolean;
}

export async function fetchAnalyticsRangeData(params: {
  storeId: string;
  scope: StoreQueryScope;
  startDateKey: string;
  endDateKey: string;
  reportDateKey?: string;
}): Promise<AnalyticsRangeResult> {
  const { storeId, scope, startDateKey, endDateKey, reportDateKey } = params;
  const scopeConstraint = where(scope.field, '==', scope.value);
  const reportOutsideRange =
    Boolean(reportDateKey) &&
    /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(reportDateKey!) &&
    (reportDateKey! < startDateKey || reportDateKey! > endDateKey);

  const matchesWindow = (dateKey: string) =>
    (dateKey >= startDateKey && dateKey <= endDateKey) ||
    (reportOutsideRange && dateKey === reportDateKey);

  const salesCol = collection(db, 'stores', storeId, 'sales');
  const expensesCol = collection(db, 'stores', storeId, 'expenses');
  const returnsCol = collection(db, 'stores', storeId, 'returns');
  const ledgerCol = collection(db, 'stores', storeId, 'customerLedger');

  const fetchSalesWindow = async (): Promise<{
    items: Sale[];
    truncated: boolean;
    fromCache: boolean;
  }> => {
    try {
      const rangePromise = getDocs(
        query(
          salesCol,
          scopeConstraint,
          where('dateKey', '>=', startDateKey),
          where('dateKey', '<=', endDateKey),
          orderBy('dateKey', 'desc'),
          orderBy('createdAt', 'desc'),
          limit(LIVE_WINDOW_LIMITS.ANALYTICS_RANGE_SALES_LIMIT)
        )
      );
      const extraPromise = reportOutsideRange
        ? getDocs(
            query(
              salesCol,
              scopeConstraint,
              where('dateKey', '==', reportDateKey!),
              orderBy('createdAt', 'desc'),
              limit(500)
            )
          )
        : Promise.resolve(null);
      const [rangeSnap, extraSnap] = await Promise.all([rangePromise, extraPromise]);
      const rangeItems: Sale[] = rangeSnap.docs.map((d) => ({
        id: d.id,
        ...(d.data({ serverTimestamps: 'estimate' }) as Omit<Sale, 'id'>),
      }));
      const extraItems: Sale[] = extraSnap
        ? extraSnap.docs.map((d) => ({
            id: d.id,
            ...(d.data({ serverTimestamps: 'estimate' }) as Omit<Sale, 'id'>),
          }))
        : [];
      return {
        items: mergeSalesRecords(rangeItems, extraItems),
        truncated: rangeSnap.docs.length >= LIVE_WINDOW_LIMITS.ANALYTICS_RANGE_SALES_LIMIT,
        fromCache: rangeSnap.metadata.fromCache,
      };
    } catch (err) {
      if (!isMissingIndexError(err)) throw err;
      const fallbackSnap = await getDocs(
        query(salesCol, scopeConstraint, limit(LIVE_WINDOW_LIMITS.ANALYTICS_RANGE_SALES_LIMIT))
      );
      const items = mergeSalesRecords(
        fallbackSnap.docs
          .map((d) => ({
            id: d.id,
            ...(d.data({ serverTimestamps: 'estimate' }) as Omit<Sale, 'id'>),
          }))
          .filter((s) => matchesWindow(s.dateKey))
      );
      return {
        items,
        truncated: fallbackSnap.docs.length >= LIVE_WINDOW_LIMITS.ANALYTICS_RANGE_SALES_LIMIT,
        fromCache: fallbackSnap.metadata.fromCache,
      };
    }
  };

  const fetchExpensesWindow = async (): Promise<Expense[]> => {
    try {
      const rangePromise = getDocs(
        query(
          expensesCol,
          scopeConstraint,
          where('dateKey', '>=', startDateKey),
          where('dateKey', '<=', endDateKey),
          orderBy('dateKey', 'desc'),
          orderBy('createdAt', 'desc'),
          limit(LIVE_WINDOW_LIMITS.ANALYTICS_RANGE_AUX_LIMIT)
        )
      );
      const extraPromise = reportOutsideRange
        ? getDocs(
            query(
              expensesCol,
              scopeConstraint,
              where('dateKey', '==', reportDateKey!),
              orderBy('createdAt', 'desc'),
              limit(250)
            )
          )
        : Promise.resolve(null);
      const [rangeSnap, extraSnap] = await Promise.all([rangePromise, extraPromise]);
      const rangeItems: Expense[] = rangeSnap.docs.map((d) => ({
        id: d.id,
        ...(d.data({ serverTimestamps: 'estimate' }) as Omit<Expense, 'id'>),
      }));
      const extraItems: Expense[] = extraSnap
        ? extraSnap.docs.map((d) => ({
            id: d.id,
            ...(d.data({ serverTimestamps: 'estimate' }) as Omit<Expense, 'id'>),
          }))
        : [];
      return mergeDateKeyRecords(rangeItems, extraItems);
    } catch (err) {
      if (!isMissingIndexError(err)) throw err;
      const fallbackSnap = await getDocs(
        query(expensesCol, scopeConstraint, limit(LIVE_WINDOW_LIMITS.ANALYTICS_RANGE_AUX_LIMIT))
      );
      return mergeDateKeyRecords(
        fallbackSnap.docs
          .map((d) => ({
            id: d.id,
            ...(d.data({ serverTimestamps: 'estimate' }) as Omit<Expense, 'id'>),
          }))
          .filter((e) => matchesWindow(e.dateKey))
      );
    }
  };

  const fetchLedgerWindow = async (): Promise<CustomerLedgerEntry[]> => {
    try {
      const rangePromise = getDocs(
        query(
          ledgerCol,
          scopeConstraint,
          where('dateKey', '>=', startDateKey),
          where('dateKey', '<=', endDateKey),
          orderBy('dateKey', 'desc'),
          orderBy('createdAt', 'desc'),
          limit(LIVE_WINDOW_LIMITS.ANALYTICS_RANGE_AUX_LIMIT)
        )
      );
      const extraPromise = reportOutsideRange
        ? getDocs(
            query(
              ledgerCol,
              scopeConstraint,
              where('dateKey', '==', reportDateKey!),
              orderBy('createdAt', 'desc'),
              limit(250)
            )
          )
        : Promise.resolve(null);
      const [rangeSnap, extraSnap] = await Promise.all([rangePromise, extraPromise]);
      const rangeItems: CustomerLedgerEntry[] = rangeSnap.docs.map((d) => ({
        id: d.id,
        ...(d.data({ serverTimestamps: 'estimate' }) as Omit<CustomerLedgerEntry, 'id'>),
      }));
      const extraItems: CustomerLedgerEntry[] = extraSnap
        ? extraSnap.docs.map((d) => ({
            id: d.id,
            ...(d.data({ serverTimestamps: 'estimate' }) as Omit<CustomerLedgerEntry, 'id'>),
          }))
        : [];
      return mergeCreatedAtRecords(rangeItems, extraItems);
    } catch (err) {
      if (!isMissingIndexError(err)) throw err;
      const fallbackSnap = await getDocs(
        query(ledgerCol, scopeConstraint, limit(LIVE_WINDOW_LIMITS.ANALYTICS_RANGE_AUX_LIMIT))
      );
      return mergeCreatedAtRecords(
        fallbackSnap.docs
          .map((d) => ({
            id: d.id,
            ...(d.data({ serverTimestamps: 'estimate' }) as Omit<CustomerLedgerEntry, 'id'>),
          }))
          .filter((l) => matchesWindow(l.dateKey))
      );
    }
  };

  const fetchReturnsWindow = async (): Promise<ReturnRecord[]> => {
    try {
      const rangePromise = getDocs(
        query(
          returnsCol,
          scopeConstraint,
          where('dateKey', '>=', startDateKey),
          where('dateKey', '<=', endDateKey),
          orderBy('dateKey', 'desc'),
          orderBy('createdAt', 'desc'),
          limit(LIVE_WINDOW_LIMITS.ANALYTICS_RANGE_AUX_LIMIT)
        )
      );
      const extraPromise = reportOutsideRange
        ? getDocs(
            query(
              returnsCol,
              scopeConstraint,
              where('dateKey', '==', reportDateKey!),
              orderBy('createdAt', 'desc'),
              limit(250)
            )
          )
        : Promise.resolve(null);
      const [rangeSnap, extraSnap] = await Promise.all([rangePromise, extraPromise]);
      const rangeItems: ReturnRecord[] = rangeSnap.docs.map((d) => ({
        id: d.id,
        ...(d.data({ serverTimestamps: 'estimate' }) as Omit<ReturnRecord, 'id'>),
      }));
      const extraItems: ReturnRecord[] = extraSnap
        ? extraSnap.docs.map((d) => ({
            id: d.id,
            ...(d.data({ serverTimestamps: 'estimate' }) as Omit<ReturnRecord, 'id'>),
          }))
        : [];
      return mergeDateKeyRecords(rangeItems, extraItems);
    } catch (err) {
      if (isPermissionDeniedError(err)) {
        console.warn('[Firestore] Returns range query permission denied — deploy updated firestore.rules to enable returns analytics.');
        return [];
      }
      if (!isMissingIndexError(err)) throw err;
      try {
        const fallbackSnap = await getDocs(
          query(returnsCol, scopeConstraint, limit(LIVE_WINDOW_LIMITS.ANALYTICS_RANGE_AUX_LIMIT))
        );
        return mergeDateKeyRecords(
          fallbackSnap.docs
            .map((d) => ({
              id: d.id,
              ...(d.data({ serverTimestamps: 'estimate' }) as Omit<ReturnRecord, 'id'>),
            }))
            .filter((r) => matchesWindow(r.dateKey))
        );
      } catch (fallbackErr) {
        if (isPermissionDeniedError(fallbackErr)) {
          console.warn('[Firestore] Returns fallback query permission denied — returning empty list.');
          return [];
        }
        throw fallbackErr;
      }
    }
  };

  const [salesRes, expensesRes, returnsRes, ledgerRes] = await Promise.all([
    fetchSalesWindow(),
    fetchExpensesWindow(),
    fetchReturnsWindow(),
    fetchLedgerWindow(),
  ]);

  return {
    sales: salesRes.items,
    expenses: expensesRes,
    returns: returnsRes,
    customerLedger: ledgerRes,
    truncatedSales: salesRes.truncated,
    fromCache: salesRes.fromCache,
  };
}

export async function fetchCustomerKhataHistory(params: {
  storeId: string;
  scope: StoreQueryScope;
  customerId: string;
  limitCount?: number;
}): Promise<CustomerLedgerEntry[]> {
  const limitCount = params.limitCount ?? LIVE_WINDOW_LIMITS.CUSTOMER_KHATA_LIMIT;
  const scopeConstraint = where(params.scope.field, '==', params.scope.value);
  const ledgerCol = collection(db, 'stores', params.storeId, 'customerLedger');

  try {
    const q = query(
      ledgerCol,
      scopeConstraint,
      where('customerId', '==', params.customerId),
      orderBy('createdAt', 'desc'),
      limit(limitCount)
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => ({
      id: d.id,
      ...(d.data({ serverTimestamps: 'estimate' }) as Omit<CustomerLedgerEntry, 'id'>),
    }));
  } catch (err) {
    if (!isMissingIndexError(err)) throw err;
    const fallbackSnap = await getDocs(query(ledgerCol, scopeConstraint, limit(500)));
    return mergeCreatedAtRecords(
      fallbackSnap.docs
        .map((d) => ({
          id: d.id,
          ...(d.data({ serverTimestamps: 'estimate' }) as Omit<CustomerLedgerEntry, 'id'>),
        }))
        .filter((entry) => entry.customerId === params.customerId)
    ).slice(0, limitCount);
  }
}
