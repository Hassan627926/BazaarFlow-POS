import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Download,
  Eye,
  Loader2,
  Printer,
  RefreshCw,
  RotateCcw,
  Search,
  X,
} from 'lucide-react';
import {
  type DocumentData,
  doc,
  type QueryDocumentSnapshot,
  serverTimestamp,
  writeBatch,
} from 'firebase/firestore';
import { commitFirestoreWrite, db, handleFirestoreError, OperationType } from '../firebase';
import {
  BLUEPRINT_LIMITS,
  type Customer,
  type Employee,
  type PaymentMethod,
  type PrintJob,
  type Product,
  type Sale,
  type StoreConfig,
} from '../types';
import {
  isStoreFbrReady,
  reportInvoiceToFbrBackend,
  reportSaleToFbrAndSyncFirestore,
} from '../utils/fbrClient';
import {
  exportSalesLedgerCSV,
  formatDailyToken,
  formatDateTime,
  formatMoney,
  formatSalePaymentLabel,
  generateSafeId,
  getSaleCreditAmount,
  getSaleTenderBreakdown,
  getTodayDateKey,
  isProductStockTracked,
} from '../utils/posHelpers';
import {
  fetchSalesPage,
  LIVE_WINDOW_LIMITS,
  mergeSalesRecords,
  resolveStoreQueryScope,
  type StoreQueryScope,
} from '../utils/firestoreQueries';
import { useBackHandler } from '../hooks/useBackNavigation';

interface SalesHistoryViewProps {
  store: StoreConfig;
  sales: Sale[];
  products: Product[];
  employees: Employee[];
  customers?: Customer[];
  ownerId: string;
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
  ownerId,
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
  const [retryingFbrId, setRetryingFbrId] = useState<string | null>(null);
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

  useBackHandler(selectedSale !== null, () => setSelectedSale(null), 82);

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

  const summary = useMemo(() => {
    const completed = filteredSales.filter((s) => s.status === 'completed');
    const revenue = completed.reduce((acc, s) => acc + s.total, 0);
    const profit = completed.reduce((acc, s) => acc + s.profit, 0);
    return { count: completed.length, revenue, profit };
  }, [filteredSales]);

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
    } finally {
      setRetryingFbrId(null);
    }
  };

  const handleVoidSale = async (sale: Sale) => {
    if (sale.status === 'voided') return;
    setVoidingId(sale.id);
    const path = `stores/${store.id}/sales/${sale.id}`;
    try {
      const batch = writeBatch(db);
      batch.update(doc(db, 'stores', store.id, 'sales', sale.id), {
        status: 'voided',
        updatedAt: serverTimestamp(),
      });

      const productMap = new Map(products.map((p) => [p.id, p]));
      for (const item of sale.items) {
        const prod = productMap.get(item.productId);
        if (prod && isProductStockTracked(prod)) {
          const restoredStock = Number((prod.stock + item.quantity).toFixed(2));
          batch.update(doc(db, 'stores', store.id, 'products', prod.id), {
            stock: restoredStock,
            updatedAt: serverTimestamp(),
          });

          const logId = generateSafeId('log');
          batch.set(doc(db, 'stores', store.id, 'stockLogs', logId), {
            ownerId,
            storeId: store.id,
            productId: prod.id,
            productName: prod.name.slice(0, BLUEPRINT_LIMITS.PRODUCT_NAME_MAX),
            change: item.quantity,
            previousStock: prod.stock,
            newStock: restoredStock,
            reason: 'void_restore',
            note: `Voided ${sale.invoiceNumber}`.slice(0, BLUEPRINT_LIMITS.STOCK_NOTE_MAX),
            createdAt: serverTimestamp(),
          });
        }
      }

      if (sale.paymentMethod === 'credit') {
        const creditAdded = getSaleCreditAmount(sale);
        const cleanDigits = (sale.customerPhone ?? '').replace(/\D/g, '').slice(0, 24);
        const matchedCustomer =
          (sale.customerId ? customers.find((c) => c.id === sale.customerId) : undefined) ??
          (cleanDigits.length >= 4
            ? customers.find((c) => c.phoneDigits === cleanDigits)
            : undefined);

        if (matchedCustomer && creditAdded > 0) {
          const prevBal = Number((matchedCustomer.creditBalance ?? 0).toFixed(2));
          const reversal = Math.min(prevBal, creditAdded);
          const nextBal = Math.max(0, Number((prevBal - reversal).toFixed(2)));
          const nextIssued = Math.max(
            0,
            Number(((matchedCustomer.totalCreditIssued ?? 0) - creditAdded).toFixed(2))
          );

          batch.update(doc(db, 'stores', store.id, 'customers', matchedCustomer.id), {
            creditBalance: nextBal,
            totalCreditIssued: nextIssued,
            updatedAt: serverTimestamp(),
          });

          if (reversal > 0) {
            const ledgerId = generateSafeId('cl');
            batch.set(doc(db, 'stores', store.id, 'customerLedger', ledgerId), {
              ownerId,
              storeId: store.id,
              customerId: matchedCustomer.id,
              customerName: (matchedCustomer.name || sale.customerName || 'Customer').slice(
                0,
                BLUEPRINT_LIMITS.CUSTOMER_NAME_MAX
              ),
              customerPhone: (
                matchedCustomer.phone ||
                sale.customerPhone ||
                matchedCustomer.phoneDigits ||
                '0000'
              ).slice(0, BLUEPRINT_LIMITS.PHONE_MAX),
              dateKey: getTodayDateKey(),
              type: 'adjustment',
              amount: reversal,
              balanceAfter: nextBal,
              saleId: sale.id,
              invoiceNumber: sale.invoiceNumber,
              note: `Voided credit bill ${sale.invoiceNumber}`.slice(
                0,
                BLUEPRINT_LIMITS.LEDGER_NOTE_MAX
              ),
              ...(sale.employeeId ? { employeeId: sale.employeeId } : {}),
              ...(sale.employeeName ? { employeeName: sale.employeeName } : {}),
              createdAt: serverTimestamp(),
            });
          }
        }
      }

      await commitFirestoreWrite(() => batch.commit());
      patchLocalSale(sale.id, { status: 'voided' });
      if (fbrEnabled && sale.fbrStatus === 'verified' && sale.fbrInvoiceNumber) {
        // Report FBR Credit Note (InvoiceType: 3) non-blockingly when a fiscalized bill is voided
        void reportInvoiceToFbrBackend({
          store,
          sale: { ...sale, status: 'voided' },
        }).catch(() => {});
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, path);
    } finally {
      setVoidingId(null);
    }
  };

  return (
    <div className="space-y-5">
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
                    </td>
                    <td className="py-3 px-4 text-right font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                      {formatMoney(sale.total, store.currency)}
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
              {selectedSale.items.map((item, idx) => (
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
                    </div>
                  </div>
                  <div className="font-mono font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                    {formatMoney(item.lineTotal, store.currency)}
                  </div>
                </div>
              ))}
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
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
              {selectedSale.status === 'completed' ? (
                allowVoid ? (
                  <button
                    type="button"
                    disabled={voidingId === selectedSale.id}
                    onClick={() => void handleVoidSale(selectedSale)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-red-200 dark:border-red-900 px-3 py-2 text-xs font-medium text-red-700 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 disabled:opacity-50 cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>
                      {voidingId === selectedSale.id ? 'Voiding...' : 'Void Sale & Restore Stock'}
                    </span>
                  </button>
                ) : (
                  <span className="text-xs text-slate-500 dark:text-slate-400">
                    Voiding bills requires Owner permission.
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
    </div>
  );
};
