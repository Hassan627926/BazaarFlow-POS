import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  CheckCircle2,
  Download,
  Eye,
  Loader2,
  Printer,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  X,
} from 'lucide-react';
import {
  type DocumentData,
  doc,
  type QueryDocumentSnapshot,
  serverTimestamp,
  updateDoc,
} from 'firebase/firestore';
import { auth, commitFirestoreWrite, db } from '../firebase';
import {
  BLUEPRINT_LIMITS,
  type Customer,
  type Employee,
  type LockedEmployeeInfo,
  type PaymentMethod,
  type PrintJob,
  type Product,
  type ReturnRecord,
  type Sale,
  type StoreConfig,
} from '../types';
import {
  isStoreFbrReady,
  reportInvoiceToFbrBackend,
  reportReturnCreditNoteToFbrAndSyncFirestore,
  reportSaleToFbrAndSyncFirestore,
} from '../utils/fbrClient';
import {
  executeSaleVoidTx,
  SaleVoidError,
  VOID_REASON_PRESETS,
} from '../utils/saleVoidTransaction';
import {
  exportSalesLedgerCSV,
  formatDailyToken,
  formatDateTime,
  formatMoney,
  formatSalePaymentLabel,
  getLineItemKey,
  getSaleCreditAmount,
  getSaleTenderBreakdown,
  getTodayDateKey,
} from '../utils/posHelpers';
import {
  fetchSalesPage,
  LIVE_WINDOW_LIMITS,
  mergeCreatedAtRecords,
  mergeSalesRecords,
  resolveStoreQueryScope,
  type StoreQueryScope,
} from '../utils/firestoreQueries';
import {
  getRemainingReturnableQty,
  getSaleRemainingReturnableTotalQty,
} from '../utils/returnTransactions';
import { ReturnExchangeModal } from './ReturnExchangeModal';
import { useBackHandler } from '../hooks/useBackNavigation';

interface SalesHistoryViewProps {
  store: StoreConfig;
  sales: Sale[];
  products: Product[];
  employees: Employee[];
  customers?: Customer[];
  returns?: ReturnRecord[];
  ownerId: string;
  actorName?: string;
  lockedEmployee?: LockedEmployeeInfo | null;
  openShiftExpectedCash?: number;
  queryScope?: StoreQueryScope;
  allowVoid?: boolean;
  hideProfit?: boolean;
  onPrintJob: (job: PrintJob) => void;
}

export const SalesHistoryView: React.FC<SalesHistoryViewProps> = ({
  store,
  sales,
  products,
  employees,
  customers = [],
  returns = [],
  ownerId,
  actorName,
  lockedEmployee = null,
  openShiftExpectedCash,
  queryScope,
  allowVoid = true,
  hideProfit = false,
  onPrintJob,
}) => {
  const isRetail = store.businessType === 'retail';
  const [search, setSearch] = useState('');
  const [dateFilter, setDateFilter] = useState<'today' | 'all' | 'custom'>('today');
  const [customDate, setCustomDate] = useState(getTodayDateKey());
  const [paymentFilter, setPaymentFilter] = useState<'all' | PaymentMethod>('all');
  const [employeeFilter, setEmployeeFilter] = useState<string>('all');
  const [selectedSale, setSelectedSale] = useState<Sale | null>(null);
  const [voidingId, setVoidingId] = useState<string | null>(null);
  const voidingIdsRef = useRef<Set<string>>(new Set());
  const [voidModalSale, setVoidModalSale] = useState<Sale | null>(null);
  const [voidReasonInput, setVoidReasonInput] = useState('');
  const [voidModalError, setVoidModalError] = useState<string | null>(null);
  const [voidFeedback, setVoidFeedback] = useState<{
    type: 'error' | 'success';
    message: string;
    retrySaleId?: string;
  } | null>(null);
  const [retryingFbrId, setRetryingFbrId] = useState<string | null>(null);
  const [retryingFbrVoidId, setRetryingFbrVoidId] = useState<string | null>(null);
  const [retryingFbrReturnId, setRetryingFbrReturnId] = useState<string | null>(null);
  const [localReturns, setLocalReturns] = useState<ReturnRecord[]>([]);
  const [returnModalSale, setReturnModalSale] = useState<Sale | null>(null);
  const fbrEnabled = isStoreFbrReady(store);

  // Server-paginated "All History" state
  const [allHistorySales, setAllHistorySales] = useState<Sale[]>([]);
  const [allCursor, setAllCursor] = useState<QueryDocumentSnapshot<DocumentData> | null>(null);
  const [allHasMore, setAllHasMore] = useState(false);
  const [allLoadedOnce, setAllLoadedOnce] = useState(false);
  const [allLoading, setAllLoading] = useState(false);
  const [allLoadingMore, setAllLoadingMore] = useState(false);
  const [allError, setAllError] = useState<string | null>(null);

  // On-demand "Custom Date" query state
  const [customDateSales, setCustomDateSales] = useState<Sale[]>([]);
  const [customCursor, setCustomCursor] = useState<QueryDocumentSnapshot<DocumentData> | null>(null);
  const [customHasMore, setCustomHasMore] = useState(false);
  const [customLoading, setCustomLoading] = useState(false);
  const [customLoadingMore, setCustomLoadingMore] = useState(false);
  const [customError, setCustomError] = useState<string | null>(null);

  useBackHandler(
    voidModalSale !== null,
    () => {
      if (!voidingId) setVoidModalSale(null);
    },
    84
  );
  useBackHandler(
    returnModalSale !== null,
    () => {
      setReturnModalSale(null);
    },
    86
  );
  useBackHandler(
    selectedSale !== null && voidModalSale === null && returnModalSale === null,
    () => setSelectedSale(null),
    82
  );

  const todayKey = getTodayDateKey();
  const effectiveScope = useMemo(
    () => queryScope ?? resolveStoreQueryScope({ storeId: store.id, ownerId }),
    [queryScope, store.id, ownerId]
  );

  // Reset pagination caches if store or scope changes
  useEffect(() => {
    setAllHistorySales([]);
    setAllCursor(null);
    setAllHasMore(false);
    setAllLoadedOnce(false);
    setAllError(null);
    setCustomDateSales([]);
    setCustomCursor(null);
    setCustomHasMore(false);
    setCustomError(null);
    setLocalReturns([]);
    setReturnModalSale(null);
  }, [store.id, effectiveScope.field, effectiveScope.value]);

  const loadAllHistoryPage = useCallback(
    async (reset: boolean) => {
      if (reset) {
        setAllLoading(true);
        setAllError(null);
      } else {
        if (!allCursor || allLoadingMore) return;
        setAllLoadingMore(true);
        setAllError(null);
      }
      try {
        const res = await fetchSalesPage({
          storeId: store.id,
          scope: effectiveScope,
          pageSize: LIVE_WINDOW_LIMITS.SALES_PAGE_SIZE,
          cursor: reset ? null : allCursor,
        });
        setAllHistorySales((prev) =>
          reset ? res.items : mergeSalesRecords(prev, res.items)
        );
        setAllCursor(res.lastDoc);
        setAllHasMore(res.hasMore);
        setAllLoadedOnce(true);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to load older bills from server.';
        setAllError(msg);
      } finally {
        setAllLoading(false);
        setAllLoadingMore(false);
      }
    },
    [store.id, effectiveScope, allCursor, allLoadingMore]
  );

  useEffect(() => {
    if (dateFilter === 'all' && !allLoadedOnce && !allLoading) {
      void loadAllHistoryPage(true);
    }
  }, [dateFilter, allLoadedOnce, allLoading, loadAllHistoryPage]);

  const loadCustomDatePage = useCallback(
    async (targetDate: string, reset: boolean) => {
      if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(targetDate) || targetDate === todayKey) {
        setCustomDateSales([]);
        setCustomCursor(null);
        setCustomHasMore(false);
        setCustomError(null);
        return;
      }
      if (reset) {
        setCustomLoading(true);
        setCustomError(null);
      } else {
        if (!customCursor || customLoadingMore) return;
        setCustomLoadingMore(true);
        setCustomError(null);
      }
      try {
        const res = await fetchSalesPage({
          storeId: store.id,
          scope: effectiveScope,
          pageSize: LIVE_WINDOW_LIMITS.SALES_CUSTOM_DATE_LIMIT,
          cursor: reset ? null : customCursor,
          dateKey: targetDate,
        });
        setCustomDateSales((prev) =>
          reset ? res.items : mergeSalesRecords(prev, res.items)
        );
        setCustomCursor(res.lastDoc);
        setCustomHasMore(res.hasMore);
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : `Unable to load sales for ${targetDate}.`;
        setCustomError(msg);
      } finally {
        setCustomLoading(false);
        setCustomLoadingMore(false);
      }
    },
    [store.id, effectiveScope, todayKey, customCursor, customLoadingMore]
  );

  useEffect(() => {
    if (dateFilter === 'custom') {
      void loadCustomDatePage(customDate, true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dateFilter, customDate, store.id, effectiveScope.field, effectiveScope.value]);

  const activeSalesPool = useMemo(() => {
    if (dateFilter === 'today') return sales;
    if (dateFilter === 'all') return mergeSalesRecords(allHistorySales, sales);
    if (customDate === todayKey) return sales;
    return mergeSalesRecords(customDateSales, sales);
  }, [dateFilter, sales, allHistorySales, customDateSales, customDate, todayKey]);

  const employeeFilterOptions = useMemo(() => {
    const map = new Map<string, string>();
    employees.forEach((e) => map.set(e.id, e.name));
    activeSalesPool.forEach((s) => {
      if (s.employeeId && s.employeeName && !map.has(s.employeeId)) {
        map.set(s.employeeId, s.employeeName);
      }
    });
    return Array.from(map.entries()).sort((a, b) => a[1].localeCompare(b[1]));
  }, [employees, activeSalesPool]);

  const filteredSales = useMemo(() => {
    const q = search.trim().toLowerCase();
    return activeSalesPool.filter((s) => {
      if (dateFilter === 'today' && s.dateKey !== todayKey) return false;
      if (dateFilter === 'custom' && s.dateKey !== customDate) return false;
      if (paymentFilter !== 'all' && s.paymentMethod !== paymentFilter) return false;
      if (employeeFilter === '__unassigned__' && s.employeeId) return false;
      if (employeeFilter !== 'all' && employeeFilter !== '__unassigned__' && s.employeeId !== employeeFilter) {
        return false;
      }
      if (!q) return true;
      return (
        s.invoiceNumber.toLowerCase().includes(q) ||
        s.customerName.toLowerCase().includes(q) ||
        (s.customerPhone ?? '').toLowerCase().includes(q) ||
        (s.employeeName ?? '').toLowerCase().includes(q) ||
        s.tableNumber.toLowerCase().includes(q) ||
        s.items.some((i) => i.name.toLowerCase().includes(q))
      );
    });
  }, [activeSalesPool, dateFilter, customDate, todayKey, paymentFilter, employeeFilter, search]);

  const mergedReturns = useMemo(
    () => mergeCreatedAtRecords(returns, localReturns),
    [returns, localReturns]
  );

  const returnsBySaleId = useMemo(() => {
    const map = new Map<string, ReturnRecord[]>();
    for (const r of mergedReturns) {
      if (!r.originalSaleId) continue;
      const list = map.get(r.originalSaleId) ?? [];
      list.push(r);
      map.set(r.originalSaleId, list);
    }
    return map;
  }, [mergedReturns]);

  const summary = useMemo(() => {
    const completed = filteredSales.filter((s) => s.status === 'completed');
    const completedIds = new Set(completed.map((s) => s.id));
    let revenue = completed.reduce((acc, s) => acc + s.total, 0);
    let profit = completed.reduce((acc, s) => acc + s.profit, 0);
    for (const r of mergedReturns) {
      if (!completedIds.has(r.originalSaleId)) continue;
      revenue += (r.exchangeNewTotal ?? 0) - r.refundTotal;
      const exProfit = (r.exchangeNewSubtotal ?? 0) - (r.exchangeNewCostTotal ?? 0);
      const retProfitLost = r.refundSubtotal - r.refundDiscount - r.returnCostTotal;
      profit += exProfit - retProfitLost;
    }
    return {
      count: completed.length,
      revenue: Math.max(0, Number(revenue.toFixed(2))),
      profit: Number(profit.toFixed(2)),
    };
  }, [filteredSales, mergedReturns]);

  const patchLocalSale = (saleId: string, patch: Partial<Sale>) => {
    setSelectedSale((prev) => (prev && prev.id === saleId ? { ...prev, ...patch } : prev));
    setAllHistorySales((prev) =>
      prev.map((s) => (s.id === saleId ? { ...s, ...patch } : s))
    );
    setCustomDateSales((prev) =>
      prev.map((s) => (s.id === saleId ? { ...s, ...patch } : s))
    );
  };

  const handleRetryFbrSync = async (sale: Sale) => {
    if (!fbrEnabled || sale.status === 'voided') return;
    setRetryingFbrId(sale.id);
    try {
      const patch = await reportSaleToFbrAndSyncFirestore({ store, sale });
      patchLocalSale(sale.id, patch);
    } catch (err) {
      console.error('FBR sync retry failed:', err);
      setVoidFeedback({
        type: 'error',
        message: err instanceof Error ? err.message : 'Unable to sync bill to FBR right now.',
      });
    } finally {
      setRetryingFbrId(null);
    }
  };

  const syncFbrVoidCreditNote = async (voidedSale: Sale): Promise<boolean> => {
    if (!fbrEnabled || voidedSale.fbrStatus !== 'verified' || !voidedSale.fbrInvoiceNumber) {
      return true;
    }

    let nextStatus: 'verified' | 'failed' = 'failed';
    let nextError = '';
    try {
      const res = await reportInvoiceToFbrBackend({
        store,
        sale: { ...voidedSale, status: 'voided' },
      });
      if (res.ok) {
        nextStatus = 'verified';
        nextError = '';
      } else {
        nextStatus = 'failed';
        nextError = (
          res.error || 'FBR Credit Note (InvoiceType 3) failed. Click Retry FBR Credit Note.'
        ).slice(0, BLUEPRINT_LIMITS.FBR_ERROR_MAX);
      }
    } catch (err) {
      console.error('FBR Credit Note failed for voided sale:', voidedSale.id, err);
      nextStatus = 'failed';
      nextError = (
        err instanceof Error ? err.message : 'Unable to send FBR Credit Note right now.'
      ).slice(0, BLUEPRINT_LIMITS.FBR_ERROR_MAX);
    }

    patchLocalSale(voidedSale.id, {
      fbrVoidStatus: nextStatus,
      fbrVoidError: nextError,
    });

    try {
      await commitFirestoreWrite(
        () =>
          updateDoc(doc(db, 'stores', store.id, 'sales', voidedSale.id), {
            fbrVoidStatus: nextStatus,
            fbrVoidError: nextError,
            updatedAt: serverTimestamp(),
          }),
        { graceMs: 6000, suppressGlobalSyncError: true }
      );
    } catch (persistErr) {
      console.error('Unable to persist fbrVoidStatus on sale:', persistErr);
    }

    if (nextStatus === 'failed') {
      setVoidFeedback({
        type: 'error',
        message: `Bill ${voidedSale.invoiceNumber} was voided, but FBR Credit Note failed: ${nextError}`,
        retrySaleId: voidedSale.id,
      });
      return false;
    }

    return true;
  };

  const handleRetryFbrVoid = async (sale: Sale) => {
    if (!fbrEnabled || sale.status !== 'voided' || sale.fbrStatus !== 'verified' || !sale.fbrInvoiceNumber) {
      return;
    }
    setRetryingFbrVoidId(sale.id);
    setVoidFeedback(null);
    try {
      const ok = await syncFbrVoidCreditNote(sale);
      if (ok) {
        setVoidFeedback({
          type: 'success',
          message: `FBR Credit Note verified for voided invoice ${sale.invoiceNumber}.`,
        });
      }
    } finally {
      setRetryingFbrVoidId(null);
    }
  };

  const handleRetryFbrReturn = async (ret: ReturnRecord, sale?: Sale) => {
    if (!fbrEnabled || ret.fbrStatus === 'verified') return;
    setRetryingFbrReturnId(ret.id);
    setVoidFeedback(null);
    try {
      const patch = await reportReturnCreditNoteToFbrAndSyncFirestore({
        store,
        returnRecord: ret,
        originalSale: sale,
      });
      setLocalReturns((prev) => {
        const exists = prev.some((x) => x.id === ret.id);
        if (exists) {
          return prev.map((x) => (x.id === ret.id ? { ...x, ...patch } : x));
        }
        return [{ ...ret, ...patch }, ...prev];
      });
      if (patch.fbrStatus === 'verified') {
        setVoidFeedback({
          type: 'success',
          message: `FBR Credit Note verified for return ${ret.creditNoteNumber}.`,
        });
      } else {
        setVoidFeedback({
          type: 'error',
          message: patch.fbrError || 'Unable to sync return Credit Note with FBR.',
        });
      }
    } finally {
      setRetryingFbrReturnId(null);
    }
  };

  const openVoidModal = (sale: Sale) => {
    if (!allowVoid || sale.status === 'voided' || voidingIdsRef.current.has(sale.id)) return;
    setVoidModalError(null);
    setVoidReasonInput('');
    setVoidModalSale(sale);
  };

  const handleConfirmVoidSale = async () => {
    const targetSale = voidModalSale;
    if (!targetSale || !allowVoid) return;
    if (voidingIdsRef.current.has(targetSale.id)) return;

    const cleanReason = voidReasonInput.trim();
    if (cleanReason.length < 3) {
      setVoidModalError('Please enter or select a void reason (minimum 3 characters).');
      return;
    }

    voidingIdsRef.current.add(targetSale.id);
    setVoidingId(targetSale.id);
    setVoidModalError(null);
    setVoidFeedback(null);

    try {
      const cleanDigits = (targetSale.customerPhone ?? '').replace(/\D/g, '').slice(0, 24);
      const matchedCustomer =
        (targetSale.customerId ? customers.find((c) => c.id === targetSale.customerId) : undefined) ??
        (cleanDigits.length >= 4
          ? customers.find((c) => c.phoneDigits === cleanDigits)
          : undefined);

      const currentUid = auth.currentUser?.uid || ownerId;
      const resolvedActorName =
        (
          actorName ||
          auth.currentUser?.displayName ||
          auth.currentUser?.email ||
          (currentUid === ownerId ? 'Store Owner' : 'Authorized Staff')
        ).slice(0, BLUEPRINT_LIMITS.AUDIT_ACTOR_NAME_MAX);

      const result = await executeSaleVoidTx({
        storeId: store.id,
        ownerId,
        saleId: targetSale.id,
        reason: cleanReason,
        actorUid: currentUid,
        actorName: resolvedActorName,
        fbrEnabled,
        matchedCustomerIdHint: matchedCustomer?.id,
      });

      patchLocalSale(targetSale.id, {
        status: 'voided',
        voidReason: result.voidReason,
        voidedByUid: result.voidedByUid,
        voidedByName: result.voidedByName,
        fbrVoidStatus: result.fbrVoidStatus,
        fbrVoidError: '',
      });

      setVoidModalSale(null);
      setVoidReasonInput('');

      const creditNoteSuffix =
        result.unreversedCreditNote > 0
          ? ` (Note: ${formatMoney(result.unreversedCreditNote, store.currency)} Udhaar had already been paid prior to void.)`
          : '';

      if (result.needsFbrVoid) {
        const fbrOk = await syncFbrVoidCreditNote(result.freshSale);
        if (fbrOk) {
          setVoidFeedback({
            type: 'success',
            message: `Invoice ${result.invoiceNumber} voided, stock restored, and FBR Credit Note verified.${creditNoteSuffix}`,
          });
        }
      } else {
        setVoidFeedback({
          type: 'success',
          message: `Invoice ${result.invoiceNumber} voided, stock restored, and audit trail saved.${creditNoteSuffix}`,
        });
      }
    } catch (err) {
      console.error('Void transaction failed for sale', targetSale.id, err);
      if (err instanceof SaleVoidError && err.code === 'ALREADY_VOIDED') {
        patchLocalSale(targetSale.id, { status: 'voided' });
        setVoidModalSale(null);
        setVoidFeedback({
          type: 'error',
          message: `Invoice ${targetSale.invoiceNumber} was already voided on another terminal.`,
        });
        return;
      }

      const rawMsg =
        err instanceof Error ? err.message : 'Unable to void this bill right now. Please try again.';
      const friendlyMsg = rawMsg.toLowerCase().includes('permission')
        ? 'Missing permissions to void this bill or log audit trail. Ensure latest Firestore rules are published.'
        : rawMsg;

      setVoidModalError(friendlyMsg);
      setVoidFeedback({
        type: 'error',
        message: friendlyMsg,
      });
    } finally {
      voidingIdsRef.current.delete(targetSale.id);
      setVoidingId(null);
    }
  };

  return (
    <div className="space-y-5">
      {voidFeedback && (
        <div
          role="alert"
          className={`rounded-xl border px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs ${
            voidFeedback.type === 'error'
              ? 'border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 text-red-800 dark:text-red-200'
              : 'border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-200'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0 flex-1">
            {voidFeedback.type === 'error' ? (
              <AlertTriangle className="w-4 h-4 shrink-0" />
            ) : (
              <CheckCircle2 className="w-4 h-4 shrink-0" />
            )}
            <span className="break-words">{voidFeedback.message}</span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {voidFeedback.retrySaleId &&
              (() => {
                const retryTarget = activeSalesPool.find((s) => s.id === voidFeedback.retrySaleId);
                if (
                  !retryTarget ||
                  retryTarget.status !== 'voided' ||
                  retryTarget.fbrStatus !== 'verified' ||
                  retryTarget.fbrVoidStatus === 'verified'
                ) {
                  return null;
                }
                return (
                  <button
                    type="button"
                    disabled={retryingFbrVoidId === retryTarget.id}
                    onClick={() => void handleRetryFbrVoid(retryTarget)}
                    className="inline-flex items-center gap-1 rounded-md border border-red-300 dark:border-red-700 bg-white dark:bg-slate-900 px-2.5 py-1 text-[11px] font-semibold text-red-700 dark:text-red-300 cursor-pointer disabled:opacity-60"
                  >
                    <RefreshCw
                      className={`w-3 h-3 ${
                        retryingFbrVoidId === retryTarget.id ? 'animate-spin' : ''
                      }`}
                    />
                    <span>Retry FBR Credit Note</span>
                  </button>
                );
              })()}
            <button
              type="button"
              onClick={() => setVoidFeedback(null)}
              aria-label="Dismiss notification"
              className="rounded-md p-1 hover:bg-black/5 dark:hover:bg-white/10 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Filter Summary Header */}
      <div className={`grid grid-cols-1 ${hideProfit ? 'sm:grid-cols-2' : 'sm:grid-cols-3'} gap-4`}>
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">Filtered Revenue</div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
            {formatMoney(summary.revenue, store.currency)}
          </div>
        </div>
        {!hideProfit && (
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
            <div className="text-xs text-slate-500 dark:text-slate-400">Gross Profit</div>
            <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-emerald-700 dark:text-emerald-400">
              {formatMoney(summary.profit, store.currency)}
            </div>
          </div>
        )}
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">Completed Bills</div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
            {summary.count}
          </div>
        </div>
      </div>

      {/* Filter Bar */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 p-4 border-b border-slate-200 dark:border-slate-800">
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1 p-1 rounded-lg bg-slate-100 dark:bg-slate-800">
              {(
                [
                  { id: 'today', label: 'Today' },
                  { id: 'all', label: 'All History' },
                  { id: 'custom', label: 'Date' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setDateFilter(tab.id)}
                  className={`px-3 py-1 text-xs font-medium rounded-md whitespace-nowrap cursor-pointer ${
                    dateFilter === tab.id
                      ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-slate-100 shadow-xs'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {dateFilter === 'custom' && (
              <input
                type="date"
                value={customDate}
                onChange={(e) => setCustomDate(e.target.value)}
                className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2.5 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100"
              />
            )}

            <select
              value={paymentFilter}
              onChange={(e) => setPaymentFilter(e.target.value as 'all' | PaymentMethod)}
              className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2.5 py-1.5 text-xs text-slate-800 dark:text-slate-200"
            >
              <option value="all">All Payments</option>
              <option value="cash">Cash</option>
              <option value="card">Card</option>
              <option value="bank_qr">Bank / QR</option>
              <option value="split">Split (Mix)</option>
              <option value="credit">Udhaar / Credit</option>
            </select>

            {employeeFilterOptions.length > 0 && (
              <select
                value={employeeFilter}
                onChange={(e) => setEmployeeFilter(e.target.value)}
                className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2.5 py-1.5 text-xs text-slate-800 dark:text-slate-200"
              >
                <option value="all">All Employees</option>
                {employeeFilterOptions.map(([id, empName]) => (
                  <option key={id} value={id}>
                    {empName}
                  </option>
                ))}
                <option value="__unassigned__">Unassigned</option>
              </select>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search invoice # or item..."
                className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 pl-8 pr-3 py-1.5 text-xs text-slate-900 dark:text-slate-100"
              />
            </div>

            <button
              type="button"
              onClick={() => exportSalesLedgerCSV(store, filteredSales, { hideProfit })}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Export CSV</span>
            </button>
          </div>
        </div>

        {((dateFilter === 'all' && allLoading) || (dateFilter === 'custom' && customLoading)) && (
          <div className="px-4 py-2.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
            <Loader2 className="w-3.5 h-3.5 animate-spin brand-text" />
            <span>
              {dateFilter === 'custom'
                ? `Loading bills for ${customDate}...`
                : 'Loading sales history from cloud...'}
            </span>
          </div>
        )}

        {((dateFilter === 'all' && allError) || (dateFilter === 'custom' && customError)) && (
          <div className="px-4 py-2.5 border-b border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/40 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-800 dark:text-amber-200">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
              <span>
                {dateFilter === 'all' ? allError : customError} (Showing cached/live recent bills)
              </span>
            </div>
            <button
              type="button"
              onClick={() =>
                dateFilter === 'all'
                  ? void loadAllHistoryPage(true)
                  : void loadCustomDatePage(customDate, true)
              }
              className="rounded-md border border-amber-300 dark:border-amber-700 bg-white dark:bg-slate-900 px-2.5 py-1 text-[11px] font-semibold cursor-pointer"
            >
              Retry
            </button>
          </div>
        )}

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400 bg-slate-50/80 dark:bg-slate-950/40">
                <th className="py-3 px-4">Invoice</th>
                <th className="py-3 px-4">Date & Time</th>
                <th className="py-3 px-4">{isRetail ? 'Customer' : 'Order / Table'}</th>
                <th className="py-3 px-4">Staff</th>
                <th className="py-3 px-4">Payment</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4 text-right">Total</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
              {filteredSales.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-10 text-center text-sm text-slate-500 dark:text-slate-400">
                    {(dateFilter === 'all' && allLoading) || (dateFilter === 'custom' && customLoading)
                      ? 'Loading bills...'
                      : 'No sales bills recorded for this filter.'}
                  </td>
                </tr>
              ) : (
                filteredSales.map((sale) => (
                  <tr
                    key={sale.id}
                    className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                  >
                    <td className="py-3 px-4 font-mono font-semibold text-slate-900 dark:text-slate-100">
                      {sale.invoiceNumber}
                    </td>
                    <td className="py-3 px-4 font-mono text-slate-500 dark:text-slate-400 whitespace-nowrap">
                      {formatDateTime(sale.createdAt)}
                    </td>
                    <td className="py-3 px-4 text-slate-700 dark:text-slate-300">
                      {isRetail ? (
                        sale.customerName || 'Walk-in'
                      ) : (
                        <div>
                          <span className="capitalize">{sale.orderType.replace('_', ' ')}</span>
                          {formatDailyToken(sale.tokenNumber) && (
                            <span className="ml-1.5 inline-block rounded bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5 text-[10px] font-mono font-bold text-slate-800 dark:text-slate-200">
                              {formatDailyToken(sale.tokenNumber)}
                            </span>
                          )}
                          {sale.tableNumber ? ` · T-${sale.tableNumber}` : ''}
                          {sale.customerName ? ` · ${sale.customerName}` : ''}
                          {sale.customerPhone && (
                            <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                              {sale.customerPhone}
                            </div>
                          )}
                        </div>
                      )}
                    </td>
                    <td className="py-3 px-4 text-slate-700 dark:text-slate-300 font-medium whitespace-nowrap">
                      {sale.employeeName || <span className="text-slate-400 font-normal">—</span>}
                    </td>
                    <td className="py-3 px-4 font-mono text-slate-600 dark:text-slate-300">
                      {sale.paymentMethod === 'split' ? (
                        <div>
                          <span className="inline-block rounded bg-indigo-50 dark:bg-indigo-950/60 border border-indigo-200 dark:border-indigo-800 px-1.5 py-0.5 text-[10px] font-bold text-indigo-700 dark:text-indigo-300">
                            SPLIT
                          </span>
                          <div className="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5">
                            {formatSalePaymentLabel(sale, store.currency).replace(/^SPLIT\s*/, '')}
                          </div>
                        </div>
                      ) : sale.paymentMethod === 'credit' ? (
                        <div>
                          <span className="inline-block rounded bg-amber-50 dark:bg-amber-950/60 border border-amber-200 dark:border-amber-800 px-1.5 py-0.5 text-[10px] font-bold text-amber-700 dark:text-amber-300">
                            UDHAAR
                          </span>
                          <div className="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5">
                            Due {formatMoney(getSaleCreditAmount(sale), store.currency)}
                            {(sale.creditPaidAmount ?? 0) > 0
                              ? ` · Paid ${formatMoney(sale.creditPaidAmount ?? 0, store.currency)}`
                              : ''}
                          </div>
                        </div>
                      ) : (
                        <div>
                          <span className="uppercase">
                            {sale.paymentMethod === 'bank_qr'
                              ? sale.digitalProvider === 'jazzcash'
                                ? 'JAZZCASH'
                                : sale.digitalProvider === 'easypaisa'
                                ? 'EASYPAISA'
                                : 'BANK/QR'
                              : sale.paymentMethod.replace('_', '/')}
                          </span>
                          {sale.digitalTxnRef && (
                            <div className="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5 truncate max-w-[140px]">
                              Ref: {sale.digitalTxnRef}
                            </div>
                          )}
                        </div>
                      )}
                    </td>
                    <td className="py-3 px-4">
                      <span
                        className={
                          sale.status === 'voided'
                            ? 'text-red-600 dark:text-red-400 font-semibold'
                            : 'text-emerald-700 dark:text-emerald-400 font-medium'
                        }
                      >
                        {sale.status === 'voided' ? 'Voided' : 'Completed'}
                      </span>
                      {sale.status === 'completed' && (sale.totalReturnedAmount ?? 0) > 0 && (
                        <div className="mt-0.5">
                          <span
                            className={`inline-block rounded border px-1.5 py-0.5 text-[10px] font-semibold ${
                              getSaleRemainingReturnableTotalQty(sale) === 0
                                ? 'border-indigo-200 dark:border-indigo-800 bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300'
                                : 'border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300'
                            }`}
                          >
                            {getSaleRemainingReturnableTotalQty(sale) === 0
                              ? 'Returned'
                              : 'Partial Return'}
                          </span>
                        </div>
                      )}
                      {sale.status === 'voided' && sale.voidReason && (
                        <div className="mt-0.5 text-[10px] text-slate-500 dark:text-slate-400 truncate max-w-[160px]">
                          {sale.voidReason}
                        </div>
                      )}
                      {(sale.fbrInvoiceNumber || (fbrEnabled && sale.status === 'completed')) && (
                        <div className="mt-0.5 text-[10px] font-mono">
                          {sale.fbrInvoiceNumber ? (
                            <span className="text-teal-700 dark:text-teal-300 font-semibold">
                              FBR: {sale.fbrInvoiceNumber}
                            </span>
                          ) : sale.fbrStatus === 'failed' ? (
                            <span className="text-red-600 dark:text-red-400">FBR Sync Failed</span>
                          ) : (
                            <span className="text-amber-700 dark:text-amber-400">
                              FBR Pending Sync
                            </span>
                          )}
                        </div>
                      )}
                      {sale.status === 'voided' &&
                        sale.fbrStatus === 'verified' &&
                        sale.fbrVoidStatus &&
                        sale.fbrVoidStatus !== 'not_required' && (
                          <div className="mt-0.5 text-[10px] font-mono">
                            {sale.fbrVoidStatus === 'verified' ? (
                              <span className="text-teal-700 dark:text-teal-300">
                                FBR Credit Note: OK
                              </span>
                            ) : sale.fbrVoidStatus === 'failed' ? (
                              <span className="text-red-600 dark:text-red-400 font-semibold">
                                FBR Credit Note Failed
                              </span>
                            ) : (
                              <span className="text-amber-700 dark:text-amber-400">
                                FBR Credit Note Pending
                              </span>
                            )}
                          </div>
                        )}
                    </td>
                    <td className="py-3 px-4 text-right font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                      <div>{formatMoney(sale.total, store.currency)}</div>
                      {(sale.totalReturnedAmount ?? 0) > 0 && (
                        <div className="text-[10px] font-normal text-amber-700 dark:text-amber-400">
                          Ret: -{formatMoney(sale.totalReturnedAmount ?? 0, store.currency)}
                        </div>
                      )}
                    </td>
                    <td className="py-3 px-4 text-right">
                      <div className="inline-flex items-center gap-1">
                        {fbrEnabled &&
                          sale.status === 'completed' &&
                          sale.fbrStatus !== 'verified' && (
                            <button
                              type="button"
                              disabled={retryingFbrId === sale.id}
                              onClick={() => void handleRetryFbrSync(sale)}
                              className="inline-flex items-center gap-1 rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-2 py-1 text-[11px] font-semibold text-amber-800 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-900/50 disabled:opacity-50 cursor-pointer"
                              title="Sync bill to FBR"
                            >
                              <RefreshCw
                                className={`w-3 h-3 ${
                                  retryingFbrId === sale.id ? 'animate-spin' : ''
                                }`}
                              />
                              <span>{retryingFbrId === sale.id ? 'Syncing' : 'Sync FBR'}</span>
                            </button>
                          )}
                        {fbrEnabled &&
                          sale.status === 'voided' &&
                          sale.fbrStatus === 'verified' &&
                          Boolean(sale.fbrInvoiceNumber) &&
                          (sale.fbrVoidStatus === 'failed' || sale.fbrVoidStatus === 'pending') && (
                            <button
                              type="button"
                              disabled={retryingFbrVoidId === sale.id}
                              onClick={() => void handleRetryFbrVoid(sale)}
                              className="inline-flex items-center gap-1 rounded-lg border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-950/40 px-2 py-1 text-[11px] font-semibold text-red-700 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-900/50 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                              title="Retry FBR Credit Note (InvoiceType 3)"
                            >
                              <RefreshCw
                                className={`w-3 h-3 ${
                                  retryingFbrVoidId === sale.id ? 'animate-spin' : ''
                                }`}
                              />
                              <span>
                                {retryingFbrVoidId === sale.id
                                  ? 'Retrying...'
                                  : 'Retry FBR Credit Note'}
                              </span>
                            </button>
                          )}
                        {allowVoid &&
                          sale.status === 'completed' &&
                          getSaleRemainingReturnableTotalQty(sale) > 0 && (
                            <button
                              type="button"
                              onClick={() => setReturnModalSale(sale)}
                              className="rounded-lg p-1.5 text-amber-700 dark:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-950/40 cursor-pointer"
                              title="Return or Exchange items"
                            >
                              <ArrowLeftRight className="w-4 h-4" />
                            </button>
                          )}
                        <button
                          type="button"
                          onClick={() => setSelectedSale(sale)}
                          className="rounded-lg p-1.5 text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                          title="Inspect bill"
                        >
                          <Eye className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => onPrintJob({ type: 'receipt', sale })}
                          className="rounded-lg p-1.5 text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                          title="Reprint bill"
                        >
                          <Printer className="w-4 h-4" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {(dateFilter === 'all' || (dateFilter === 'custom' && customDate !== todayKey)) && (
          <div className="px-4 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/40 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-600 dark:text-slate-400">
            <span className="font-mono tabular-nums">
              Showing {filteredSales.length} loaded bill{filteredSales.length === 1 ? '' : 's'}
            </span>
            {dateFilter === 'all' && allHasMore && (
              <button
                type="button"
                disabled={allLoadingMore}
                onClick={() => void loadAllHistoryPage(false)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-1.5 text-xs font-semibold text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
              >
                {allLoadingMore && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>
                  {allLoadingMore
                    ? 'Loading Older Bills...'
                    : `Load More Bills (+${LIVE_WINDOW_LIMITS.SALES_PAGE_SIZE})`}
                </span>
              </button>
            )}
            {dateFilter === 'custom' && customDate !== todayKey && customHasMore && (
              <button
                type="button"
                disabled={customLoadingMore}
                onClick={() => void loadCustomDatePage(customDate, false)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-1.5 text-xs font-semibold text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
              >
                {customLoadingMore && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>{customLoadingMore ? 'Loading More...' : 'Load More Bills for Date'}</span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* Sale Inspection Modal */}
      {selectedSale && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 p-4 overflow-y-auto"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-lg rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 shadow-2xl my-auto space-y-4">
            <div className="flex items-start justify-between">
              <div>
                <h3 className="text-base font-bold font-display text-slate-900 dark:text-slate-100">
                  Invoice {selectedSale.invoiceNumber}
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {formatDateTime(selectedSale.createdAt)} ·{' '}
                  {selectedSale.status === 'voided' ? 'Voided' : 'Completed'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedSale(null)}
                className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {(selectedSale.employeeName ||
              selectedSale.customerName ||
              selectedSale.customerPhone ||
              selectedSale.customerAddress ||
              selectedSale.tableNumber) && (
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/50 p-3 text-xs space-y-1 text-slate-700 dark:text-slate-300">
                {selectedSale.employeeName && (
                  <div>
                    <span className="text-slate-500">Handled By (Staff):</span>{' '}
                    <strong className="text-slate-900 dark:text-slate-100">
                      {selectedSale.employeeName}
                    </strong>
                  </div>
                )}
                {formatDailyToken(selectedSale.tokenNumber) && (
                  <div>
                    <span className="text-slate-500">Daily Token:</span>{' '}
                    <strong className="font-mono text-slate-900 dark:text-slate-100">
                      {formatDailyToken(selectedSale.tokenNumber)}
                    </strong>
                  </div>
                )}
                {selectedSale.tableNumber && (
                  <div>
                    <span className="text-slate-500">Table:</span> Table {selectedSale.tableNumber}
                  </div>
                )}
                {selectedSale.customerName && (
                  <div>
                    <span className="text-slate-500">Customer:</span> {selectedSale.customerName}
                  </div>
                )}
                {selectedSale.customerPhone && (
                  <div>
                    <span className="text-slate-500">Phone:</span>{' '}
                    <span className="font-mono">{selectedSale.customerPhone}</span>
                  </div>
                )}
                {selectedSale.customerAddress && (
                  <div>
                    <span className="text-slate-500">Delivery Address:</span>{' '}
                    {selectedSale.customerAddress}
                  </div>
                )}
              </div>
            )}

            <div className="border-y border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800 text-xs">
              {selectedSale.items.map((item, idx) => {
                const returnedForKey = Math.max(
                  0,
                  Number(selectedSale.returnedQtyByKey?.[getLineItemKey(item)] ?? 0)
                );
                const remQty = getRemainingReturnableQty(selectedSale, item);
                const itemRetDisplay = Math.min(item.quantity, returnedForKey);
                return (
                  <div key={`${item.productId}-${idx}`} className="py-2.5 flex justify-between gap-2">
                    <div>
                      <div className="font-medium text-slate-900 dark:text-slate-100">{item.name}</div>
                      {item.note && (
                        <div className="text-[11px] italic text-amber-700 dark:text-amber-300">
                          Note: {item.note}
                        </div>
                      )}
                      <div className="text-slate-500 dark:text-slate-400 font-mono">
                        {item.quantity} × {formatMoney(item.unitPrice, store.currency)}
                        {itemRetDisplay > 0 && (
                          <span className="ml-2 text-amber-700 dark:text-amber-400 font-semibold">
                            (Returned: {itemRetDisplay}/{item.quantity} · Rem: {remQty})
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                      {formatMoney(item.lineTotal, store.currency)}
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="space-y-1 text-xs">
              <div className="flex justify-between text-slate-600 dark:text-slate-400">
                <span>Subtotal</span>
                <span className="font-mono tabular-nums">
                  {formatMoney(selectedSale.subtotal, store.currency)}
                </span>
              </div>
              {selectedSale.discount > 0 && (
                <div className="flex justify-between text-slate-600 dark:text-slate-400">
                  <span>Discount</span>
                  <span className="font-mono tabular-nums">
                    -{formatMoney(selectedSale.discount, store.currency)}
                  </span>
                </div>
              )}
              {(selectedSale.serviceChargeAmount ?? 0) > 0 && (
                <div className="flex justify-between text-slate-600 dark:text-slate-400">
                  <span>Service Charge ({selectedSale.serviceChargeRate ?? 0}%)</span>
                  <span className="font-mono tabular-nums">
                    {formatMoney(selectedSale.serviceChargeAmount ?? 0, store.currency)}
                  </span>
                </div>
              )}
              {(selectedSale.deliveryFee ?? 0) > 0 && (
                <div className="flex justify-between text-slate-600 dark:text-slate-400">
                  <span>Delivery Fee</span>
                  <span className="font-mono tabular-nums">
                    {formatMoney(selectedSale.deliveryFee ?? 0, store.currency)}
                  </span>
                </div>
              )}
              <div className="flex justify-between text-slate-600 dark:text-slate-400">
                <span>Tax ({selectedSale.taxRate ?? 0}%)</span>
                <span className="font-mono tabular-nums">
                  {formatMoney(selectedSale.taxAmount ?? 0, store.currency)}
                </span>
              </div>
              <div className="flex justify-between pt-2 border-t border-slate-200 dark:border-slate-800 text-sm font-bold text-slate-900 dark:text-slate-100">
                <span>Grand Total</span>
                <span className="font-mono tabular-nums">
                  {formatMoney(selectedSale.total, store.currency)}
                </span>
              </div>
              {(selectedSale.totalReturnedAmount ?? 0) > 0 && (
                <>
                  <div className="flex justify-between text-amber-700 dark:text-amber-400 font-semibold">
                    <span>Total Returned</span>
                    <span className="font-mono tabular-nums">
                      -{formatMoney(selectedSale.totalReturnedAmount ?? 0, store.currency)}
                    </span>
                  </div>
                  <div className="flex justify-between font-bold text-slate-900 dark:text-slate-100">
                    <span>Net Remaining Bill</span>
                    <span className="font-mono tabular-nums">
                      {formatMoney(
                        Math.max(0, selectedSale.total - (selectedSale.totalReturnedAmount ?? 0)),
                        store.currency
                      )}
                    </span>
                  </div>
                </>
              )}
              {selectedSale.paymentMethod === 'split' && selectedSale.paymentSplit ? (
                (() => {
                  const split = getSaleTenderBreakdown(selectedSale);
                  return (
                    <div className="pt-1.5 space-y-1 border-t border-dashed border-slate-200 dark:border-slate-800">
                      <div className="font-semibold text-slate-800 dark:text-slate-200">
                        Split Payment Breakdown
                      </div>
                      {split.cash > 0 && (
                        <>
                          <div className="flex justify-between text-slate-600 dark:text-slate-400">
                            <span>{(selectedSale.changeDue ?? 0) > 0 ? 'Cash Applied' : 'Cash'}</span>
                            <span className="font-mono tabular-nums">
                              {formatMoney(split.cash, store.currency)}
                            </span>
                          </div>
                          {(selectedSale.changeDue ?? 0) > 0 && (
                            <div className="flex justify-between font-semibold text-emerald-700 dark:text-emerald-400">
                              <span>Change / Return</span>
                              <span className="font-mono tabular-nums">
                                {formatMoney(selectedSale.changeDue ?? 0, store.currency)}
                              </span>
                            </div>
                          )}
                        </>
                      )}
                      {split.card > 0 && (
                        <div className="flex justify-between text-slate-600 dark:text-slate-400">
                          <span>Card</span>
                          <span className="font-mono tabular-nums">
                            {formatMoney(split.card, store.currency)}
                          </span>
                        </div>
                      )}
                      {split.bank_qr > 0 && (
                        <div className="flex justify-between text-slate-600 dark:text-slate-400">
                          <span>Bank / QR</span>
                          <span className="font-mono tabular-nums">
                            {formatMoney(split.bank_qr, store.currency)}
                          </span>
                        </div>
                      )}
                    </div>
                  );
                })()
              ) : selectedSale.paymentMethod === 'cash' ? (
                <div className="pt-1.5 space-y-1 border-t border-dashed border-slate-200 dark:border-slate-800">
                  <div className="flex justify-between text-slate-600 dark:text-slate-400">
                    <span>Cash Received</span>
                    <span className="font-mono tabular-nums">
                      {formatMoney(selectedSale.amountTendered, store.currency)}
                    </span>
                  </div>
                  <div className="flex justify-between font-semibold text-emerald-700 dark:text-emerald-400">
                    <span>Change / Return</span>
                    <span className="font-mono tabular-nums">
                      {formatMoney(selectedSale.changeDue ?? 0, store.currency)}
                    </span>
                  </div>
                </div>
              ) : selectedSale.paymentMethod === 'credit' ? (
                <div className="pt-1.5 space-y-1 border-t border-dashed border-slate-200 dark:border-slate-800">
                  <div className="flex justify-between text-slate-600 dark:text-slate-400">
                    <span>Payment Method</span>
                    <span className="font-mono font-semibold text-amber-700 dark:text-amber-400">
                      UDHAAR / CREDIT
                    </span>
                  </div>
                  {(selectedSale.creditPaidAmount ?? 0) > 0 && (
                    <div className="flex justify-between text-slate-600 dark:text-slate-400">
                      <span>
                        Paid Now ({(selectedSale.creditInitialMethod ?? 'cash').replace('_', '/').toUpperCase()})
                      </span>
                      <span className="font-mono tabular-nums">
                        {formatMoney(selectedSale.creditPaidAmount ?? 0, store.currency)}
                      </span>
                    </div>
                  )}
                  <div className="flex justify-between font-semibold text-amber-700 dark:text-amber-400">
                    <span>Added to Udhaar</span>
                    <span className="font-mono tabular-nums">
                      {formatMoney(getSaleCreditAmount(selectedSale), store.currency)}
                    </span>
                  </div>
                </div>
              ) : (
                <div className="pt-1.5 space-y-1 border-t border-dashed border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400">
                  <div className="flex justify-between">
                    <span>Payment Method</span>
                    <span className="font-mono uppercase font-semibold text-slate-900 dark:text-slate-100">
                      {selectedSale.paymentMethod === 'bank_qr'
                        ? selectedSale.digitalProvider === 'jazzcash'
                          ? 'JAZZCASH'
                          : selectedSale.digitalProvider === 'easypaisa'
                          ? 'EASYPAISA'
                          : 'BANK/QR'
                        : selectedSale.paymentMethod.replace('_', '/')}
                    </span>
                  </div>
                  {selectedSale.digitalTxnRef && (
                    <div className="flex justify-between text-xs">
                      <span>Wallet Txn Ref</span>
                      <span className="font-mono text-slate-900 dark:text-slate-100">
                        {selectedSale.digitalTxnRef}
                      </span>
                    </div>
                  )}
                  {selectedSale.digitalPayerMobile && (
                    <div className="flex justify-between text-xs">
                      <span>Wallet Mobile</span>
                      <span className="font-mono">{selectedSale.digitalPayerMobile}</span>
                    </div>
                  )}
                </div>
              )}
            </div>

            {(selectedSale.fbrInvoiceNumber ||
              (fbrEnabled && selectedSale.status === 'completed')) && (
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="space-y-0.5 min-w-0">
                  <div className="font-semibold text-slate-900 dark:text-slate-100">
                    FBR Digital Invoice (
                    {selectedSale.fbrEnvironment === 'production' ? 'Production' : 'Sandbox'})
                  </div>
                  {selectedSale.fbrInvoiceNumber ? (
                    <div className="font-mono text-teal-700 dark:text-teal-300 break-all">
                      {selectedSale.fbrInvoiceNumber}
                    </div>
                  ) : (
                    <div className="text-amber-700 dark:text-amber-300">
                      {selectedSale.fbrError || 'Pending FBR synchronization'}
                    </div>
                  )}
                  {selectedSale.status === 'voided' &&
                    selectedSale.fbrStatus === 'verified' &&
                    selectedSale.fbrVoidStatus &&
                    selectedSale.fbrVoidStatus !== 'not_required' && (
                      <div
                        className={`text-[11px] font-medium ${
                          selectedSale.fbrVoidStatus === 'verified'
                            ? 'text-teal-700 dark:text-teal-300'
                            : selectedSale.fbrVoidStatus === 'failed'
                            ? 'text-red-600 dark:text-red-400'
                            : 'text-amber-700 dark:text-amber-300'
                        }`}
                      >
                        {selectedSale.fbrVoidStatus === 'verified'
                          ? 'FBR Void Credit Note (InvoiceType 3) Verified'
                          : selectedSale.fbrVoidStatus === 'failed'
                          ? selectedSale.fbrVoidError || 'FBR Void Credit Note Failed'
                          : 'FBR Void Credit Note Pending'}
                      </div>
                    )}
                </div>
                {fbrEnabled &&
                  selectedSale.status === 'completed' &&
                  selectedSale.fbrStatus !== 'verified' && (
                    <button
                      type="button"
                      disabled={retryingFbrId === selectedSale.id}
                      onClick={() => void handleRetryFbrSync(selectedSale)}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-60 cursor-pointer shrink-0"
                    >
                      <RefreshCw
                        className={`w-3.5 h-3.5 ${
                          retryingFbrId === selectedSale.id ? 'animate-spin' : ''
                        }`}
                      />
                      <span>{retryingFbrId === selectedSale.id ? 'Syncing...' : 'Sync to FBR'}</span>
                    </button>
                  )}
                {fbrEnabled &&
                  selectedSale.status === 'voided' &&
                  selectedSale.fbrStatus === 'verified' &&
                  Boolean(selectedSale.fbrInvoiceNumber) &&
                  (selectedSale.fbrVoidStatus === 'failed' ||
                    selectedSale.fbrVoidStatus === 'pending') && (
                    <button
                      type="button"
                      disabled={retryingFbrVoidId === selectedSale.id}
                      onClick={() => void handleRetryFbrVoid(selectedSale)}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 hover:bg-red-700 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-60 cursor-pointer shrink-0"
                    >
                      <RefreshCw
                        className={`w-3.5 h-3.5 ${
                          retryingFbrVoidId === selectedSale.id ? 'animate-spin' : ''
                        }`}
                      />
                      <span>
                        {retryingFbrVoidId === selectedSale.id
                          ? 'Retrying...'
                          : 'Retry FBR Credit Note'}
                      </span>
                    </button>
                  )}
              </div>
            )}

            {selectedSale.status === 'voided' &&
              (selectedSale.voidReason || selectedSale.voidedByName) && (
                <div className="rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50/70 dark:bg-red-950/30 p-3 text-xs space-y-1 text-red-900 dark:text-red-200">
                  {selectedSale.voidReason && (
                    <div>
                      <span className="font-semibold">Void Reason:</span> {selectedSale.voidReason}
                    </div>
                  )}
                  {selectedSale.voidedByName && (
                    <div className="text-[11px] opacity-85">
                      Voided by {selectedSale.voidedByName}
                      {selectedSale.voidedAt ? ` · ${formatDateTime(selectedSale.voidedAt)}` : ''}
                    </div>
                  )}
                </div>
              )}

            {(returnsBySaleId.get(selectedSale.id) ?? []).length > 0 && (
              <div className="rounded-lg border border-amber-200 dark:border-amber-900/60 bg-amber-50/50 dark:bg-amber-950/20 p-3 space-y-2.5 text-xs">
                <div className="font-semibold text-amber-950 dark:text-amber-200">
                  Returns & Credit Notes ({(returnsBySaleId.get(selectedSale.id) ?? []).length})
                </div>
                <div className="space-y-2 max-h-48 overflow-y-auto pr-0.5">
                  {(returnsBySaleId.get(selectedSale.id) ?? []).map((ret) => (
                    <div
                      key={ret.id}
                      className="rounded-md border border-amber-200/80 dark:border-amber-800/60 bg-white dark:bg-slate-900 p-2.5 space-y-1"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-mono font-bold text-slate-900 dark:text-slate-100">
                          {ret.creditNoteNumber}
                        </span>
                        <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                          {formatDateTime(ret.createdAt)}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-700 dark:text-slate-300">
                        Returned:{' '}
                        {ret.items.map((it) => `${it.returnQty}× ${it.name}`).join(', ')}
                      </div>
                      {ret.exchangeItems && ret.exchangeItems.length > 0 && (
                        <div className="text-[11px] text-emerald-700 dark:text-emerald-400">
                          Exchanged For:{' '}
                          {ret.exchangeItems.map((it) => `${it.quantity}× ${it.name}`).join(', ')}
                        </div>
                      )}
                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600 dark:text-slate-400">
                        <span>
                          Reason: <strong className="text-slate-800 dark:text-slate-200">{ret.reason}</strong>
                        </span>
                        <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                          {ret.refundMethod === 'exchange_net'
                            ? (ret.netExchangeDelta ?? 0) >= 0
                              ? `Exch Paid +${formatMoney(ret.netExchangeDelta ?? 0, store.currency)}`
                              : `Exch Refund -${formatMoney(Math.abs(ret.netExchangeDelta ?? 0), store.currency)}`
                            : ret.refundMethod === 'credit_note'
                            ? `Credit Note ${formatMoney(ret.refundTotal, store.currency)}`
                            : ret.refundMethod === 'udhaar_adjust'
                            ? `Udhaar Adj ${formatMoney(ret.refundTotal, store.currency)}`
                            : `Cash Refund ${formatMoney(ret.refundTotal, store.currency)}`}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                        <div className="text-[10px] font-mono">
                          {ret.fbrCreditNoteNumber ? (
                            <span className="text-teal-700 dark:text-teal-300 font-semibold">
                              FBR CN: {ret.fbrCreditNoteNumber}
                            </span>
                          ) : fbrEnabled && ret.fbrStatus !== 'not_required' ? (
                            <span className="text-amber-700 dark:text-amber-400">
                              {ret.fbrStatus === 'failed'
                                ? `FBR CN Failed${ret.fbrError ? `: ${ret.fbrError}` : ''}`
                                : 'FBR CN Pending'}
                            </span>
                          ) : null}
                        </div>
                        <div className="flex items-center gap-1.5">
                          {fbrEnabled &&
                            ret.fbrStatus !== 'verified' &&
                            ret.fbrStatus !== 'not_required' && (
                              <button
                                type="button"
                                disabled={retryingFbrReturnId === ret.id}
                                onClick={() => void handleRetryFbrReturn(ret, selectedSale)}
                                className="inline-flex items-center gap-1 rounded border border-amber-300 dark:border-amber-700 px-2 py-0.5 text-[10px] font-semibold text-amber-800 dark:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-950/40 cursor-pointer disabled:opacity-50"
                              >
                                <RefreshCw
                                  className={`w-2.5 h-2.5 ${
                                    retryingFbrReturnId === ret.id ? 'animate-spin' : ''
                                  }`}
                                />
                                <span>Retry FBR</span>
                              </button>
                            )}
                          <button
                            type="button"
                            onClick={() =>
                              onPrintJob({
                                type: 'return_slip',
                                returnRecord: ret,
                                originalSale: selectedSale,
                              })
                            }
                            className="inline-flex items-center gap-1 rounded border border-slate-200 dark:border-slate-700 px-2 py-0.5 text-[10px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                          >
                            <Printer className="w-2.5 h-2.5" />
                            <span>Print Credit Note</span>
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
              {selectedSale.status === 'completed' ? (
                allowVoid ? (
                  <div className="flex flex-wrap items-center gap-2">
                    {getSaleRemainingReturnableTotalQty(selectedSale) > 0 && (
                      <button
                        type="button"
                        onClick={() => setReturnModalSale(selectedSale)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-3 py-2 text-xs font-semibold text-amber-800 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-900/50 cursor-pointer"
                      >
                        <ArrowLeftRight className="w-3.5 h-3.5" />
                        <span>Return / Exchange</span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={
                        voidingId === selectedSale.id || voidingIdsRef.current.has(selectedSale.id)
                      }
                      onClick={() => openVoidModal(selectedSale)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-red-200 dark:border-red-900 px-3 py-2 text-xs font-medium text-red-700 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 disabled:opacity-50 cursor-pointer"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>
                        {voidingId === selectedSale.id ? 'Voiding...' : 'Void Sale & Restore Stock'}
                      </span>
                    </button>
                  </div>
                ) : (
                  <span className="text-xs text-slate-500 dark:text-slate-400">
                    Void & return actions require Owner or authorized Cashier permission.
                  </span>
                )
              ) : (
                <span className="text-xs text-red-600 dark:text-red-400 font-medium">
                  This sale is voided and stock was restored.
                </span>
              )}

              <div className="flex items-center gap-2">
                {!isRetail && (
                  <button
                    type="button"
                    onClick={() => onPrintJob({ type: 'kot', sale: selectedSale })}
                    className="rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                  >
                    Print KOT
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onPrintJob({ type: 'receipt', sale: selectedSale })}
                  className="inline-flex items-center gap-1.5 rounded-lg brand-bg px-4 py-2 text-xs font-semibold text-white cursor-pointer"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>Reprint Bill</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Mandatory Reason Void Confirmation Modal */}
      {voidModalSale && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-950/70 p-4 overflow-y-auto"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 shadow-2xl my-auto space-y-4">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2 text-red-700 dark:text-red-400">
                <ShieldAlert className="w-5 h-5 shrink-0" />
                <div>
                  <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100">
                    Confirm Void · {voidModalSale.invoiceNumber}
                  </h3>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    Total {formatMoney(voidModalSale.total, store.currency)} · Atomically restores
                    stock & logs audit entry
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={voidingId === voidModalSale.id}
                onClick={() => setVoidModalSale(null)}
                className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {voidModalSale.paymentMethod === 'credit' && (
              <div className="rounded-lg border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/40 p-2.5 text-[11px] text-amber-800 dark:text-amber-200">
                Udhaar bill ({formatMoney(getSaleCreditAmount(voidModalSale), store.currency)} due):
                customer Udhaar balance will be safely reversed (never negative) with an adjustment
                entry.
              </div>
            )}

            <div className="space-y-2">
              <div className="text-xs font-medium text-slate-700 dark:text-slate-200">
                Select or enter Void Reason <span className="text-red-600">*</span>
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                {VOID_REASON_PRESETS.map((preset) => {
                  const selected = voidReasonInput.trim() === preset;
                  return (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => {
                        setVoidReasonInput(preset);
                        setVoidModalError(null);
                      }}
                      className={`rounded-lg border px-2.5 py-1.5 text-left text-xs font-medium cursor-pointer transition-colors ${
                        selected
                          ? 'border-red-500 bg-red-50 dark:bg-red-950/50 text-red-700 dark:text-red-300'
                          : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                      }`}
                    >
                      {preset}
                    </button>
                  );
                })}
              </div>

              <textarea
                rows={3}
                value={voidReasonInput}
                maxLength={BLUEPRINT_LIMITS.VOID_REASON_MAX}
                onChange={(e) => {
                  setVoidReasonInput(e.target.value);
                  if (voidModalError) setVoidModalError(null);
                }}
                placeholder="Enter custom void reason (minimum 3 characters)..."
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-red-500/40"
              />
              <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
                <span>
                  {voidReasonInput.trim().length < 3
                    ? 'Minimum 3 characters required'
                    : 'Reason ready'}
                </span>
                <span className="font-mono">
                  {voidReasonInput.trim().length}/{BLUEPRINT_LIMITS.VOID_REASON_MAX}
                </span>
              </div>
            </div>

            {voidModalError && (
              <div className="rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 px-3 py-2 text-xs text-red-700 dark:text-red-300">
                {voidModalError}
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={voidingId === voidModalSale.id}
                onClick={() => setVoidModalSale(null)}
                className="rounded-lg border border-slate-200 dark:border-slate-700 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={
                  voidingId === voidModalSale.id || voidReasonInput.trim().length < 3
                }
                onClick={() => void handleConfirmVoidSale()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 hover:bg-red-700 px-4 py-2 text-xs font-semibold text-white cursor-pointer disabled:opacity-50"
              >
                {voidingId === voidModalSale.id ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <RotateCcw className="w-3.5 h-3.5" />
                )}
                <span>
                  {voidingId === voidModalSale.id ? 'Voiding Bill...' : 'Confirm Void Bill'}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Partial Return / Item Exchange Modal */}
      <ReturnExchangeModal
        isOpen={returnModalSale !== null}
        sale={returnModalSale}
        store={store}
        products={products}
        customers={customers}
        ownerId={ownerId}
        actorName={actorName}
        lockedEmployee={lockedEmployee}
        openShiftExpectedCash={openShiftExpectedCash}
        onClose={() => setReturnModalSale(null)}
        onCompleted={(returnRecord, updatedSalePatch) => {
          patchLocalSale(returnRecord.originalSaleId, updatedSalePatch);
          setLocalReturns((prev) => [
            returnRecord,
            ...prev.filter((r) => r.id !== returnRecord.id),
          ]);
          setReturnModalSale(null);
          setVoidFeedback({
            type: 'success',
            message: `Return ${returnRecord.creditNoteNumber} processed (${formatMoney(
              returnRecord.refundTotal,
              store.currency
            )}).`,
          });
        }}
        onPrintJob={onPrintJob}
      />
    </div>
  );
};
