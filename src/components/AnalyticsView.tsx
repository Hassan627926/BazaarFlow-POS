import React, { useEffect, useMemo, useState } from 'react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { AlertTriangle, Calendar, Download, FileSpreadsheet, Loader2, Printer } from 'lucide-react';
import type {
  CustomerLedgerEntry,
  Employee,
  Expense,
  PrintJob,
  Product,
  ReturnRecord,
  Sale,
  StoreConfig,
} from '../types';
import {
  computeTopProductsAnalytics,
  exportDailySummaryCSV,
  exportInventoryCSV,
  exportSalesLedgerCSV,
  formatMoney,
  getSaleCreditAmount,
  getSaleTenderBreakdown,
  getTodayDateKey,
  isProductStockTracked,
} from '../utils/posHelpers';
import {
  fetchAnalyticsRangeData,
  getDateRangeStartKey,
  mergeCreatedAtRecords,
  mergeDateKeyRecords,
  mergeSalesRecords,
  resolveStoreQueryScope,
  type StoreQueryScope,
} from '../utils/firestoreQueries';

interface AnalyticsViewProps {
  store: StoreConfig;
  sales: Sale[];
  products: Product[];
  employees: Employee[];
  expenses?: Expense[];
  customerLedger?: CustomerLedgerEntry[];
  returns?: ReturnRecord[];
  queryScope?: StoreQueryScope;
  onPrintJob: (job: PrintJob) => void;
}

export const AnalyticsView: React.FC<AnalyticsViewProps> = ({
  store,
  sales,
  products,
  employees,
  expenses = [],
  customerLedger = [],
  returns = [],
  queryScope,
  onPrintJob,
}) => {
  const [reportDate, setReportDate] = useState(getTodayDateKey());
  const [rangeDays, setRangeDays] = useState<7 | 30>(7);

  const [remoteSales, setRemoteSales] = useState<Sale[]>([]);
  const [remoteExpenses, setRemoteExpenses] = useState<Expense[]>([]);
  const [remoteReturns, setRemoteReturns] = useState<ReturnRecord[]>([]);
  const [remoteLedger, setRemoteLedger] = useState<CustomerLedgerEntry[]>([]);
  const [rangeLoading, setRangeLoading] = useState(false);
  const [rangeError, setRangeError] = useState<string | null>(null);
  const [truncatedSales, setTruncatedSales] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

  const todayKey = getTodayDateKey();
  const effectiveScope = useMemo(
    () => queryScope ?? resolveStoreQueryScope({ storeId: store.id, ownerId: store.ownerId }),
    [queryScope, store.id, store.ownerId]
  );

  const startDateKey = useMemo(() => getDateRangeStartKey(rangeDays), [rangeDays]);

  useEffect(() => {
    let active = true;
    setRangeLoading(true);
    setRangeError(null);
    void fetchAnalyticsRangeData({
      storeId: store.id,
      scope: effectiveScope,
      startDateKey,
      endDateKey: todayKey,
      reportDateKey: reportDate,
    })
      .then((result) => {
        if (!active) return;
        setRemoteSales(result.sales);
        setRemoteExpenses(result.expenses);
        setRemoteReturns(result.returns);
        setRemoteLedger(result.customerLedger);
        setTruncatedSales(result.truncatedSales);
      })
      .catch((err) => {
        if (!active) return;
        const msg =
          err instanceof Error ? err.message : 'Unable to fetch analytics history from server.';
        setRangeError(msg);
      })
      .finally(() => {
        if (active) setRangeLoading(false);
      });
    return () => {
      active = false;
    };
  }, [store.id, effectiveScope, startDateKey, todayKey, reportDate, reloadTick]);

  const mergedSales = useMemo(
    () => mergeSalesRecords(remoteSales, sales),
    [remoteSales, sales]
  );
  const mergedExpenses = useMemo(
    () => mergeDateKeyRecords(remoteExpenses, expenses),
    [remoteExpenses, expenses]
  );
  const mergedReturns = useMemo(
    () => mergeDateKeyRecords(remoteReturns, returns),
    [remoteReturns, returns]
  );
  const mergedLedger = useMemo(
    () => mergeCreatedAtRecords(remoteLedger, customerLedger),
    [remoteLedger, customerLedger]
  );

  const completedSales = useMemo(
    () => mergedSales.filter((s) => s.status === 'completed'),
    [mergedSales]
  );

  const completedRangeSales = useMemo(
    () =>
      completedSales.filter((s) => s.dateKey >= startDateKey && s.dateKey <= todayKey),
    [completedSales, startDateKey, todayKey]
  );

  const rangeReturns = useMemo(
    () => mergedReturns.filter((r) => r.dateKey >= startDateKey && r.dateKey <= todayKey),
    [mergedReturns, startDateKey, todayKey]
  );

  const dayStats = useMemo(() => {
    const dayCompleted = completedSales.filter((s) => s.dateKey === reportDate);
    const dayVoided = mergedSales.filter((s) => s.dateKey === reportDate && s.status === 'voided');
    const dayExpenses = mergedExpenses.filter((e) => e.dateKey === reportDate);
    const dayReturns = mergedReturns.filter((r) => r.dateKey === reportDate);

    const returnRevenueDelta = dayReturns.reduce(
      (a, r) => a + ((r.exchangeNewTotal ?? 0) - r.refundTotal),
      0
    );
    const returnProfitDelta = dayReturns.reduce((a, r) => {
      const exProfit = (r.exchangeNewSubtotal ?? 0) - (r.exchangeNewCostTotal ?? 0);
      const retProfitLost = r.refundSubtotal - r.refundDiscount - r.returnCostTotal;
      return a + (exProfit - retProfitLost);
    }, 0);
    const returnTaxDelta = dayReturns.reduce(
      (a, r) => a + ((r.exchangeNewTax ?? 0) - r.refundTax),
      0
    );
    const refundsTotal = dayReturns.reduce((a, r) => a + r.refundTotal, 0);

    const revenue = Math.max(0, dayCompleted.reduce((a, s) => a + s.total, 0) + returnRevenueDelta);
    const profit = dayCompleted.reduce((a, s) => a + s.profit, 0) + returnProfitDelta;
    const totalExpenses = dayExpenses.reduce((a, e) => a + e.amount, 0);
    const cashExpenses = dayExpenses
      .filter((e) => e.paymentMethod === 'cash')
      .reduce((a, e) => a + e.amount, 0);
    const netProfit = profit - totalExpenses;
    const tax = Math.max(0, dayCompleted.reduce((a, s) => a + s.taxAmount, 0) + returnTaxDelta);
    const orders = dayCompleted.length;
    const avgTicket = orders > 0 ? revenue / orders : 0;
    const margin = revenue > 0 ? (profit / revenue) * 100 : 0;

    const udhaarIssued = Math.max(
      0,
      dayCompleted.reduce((acc, s) => acc + getSaleCreditAmount(s), 0) -
        dayReturns.reduce((acc, r) => acc + (r.creditReversed ?? 0), 0)
    );
    const udhaarRecovery = mergedLedger
      .filter((entry) => entry.dateKey === reportDate && entry.type === 'payment')
      .reduce((acc, entry) => acc + entry.amount, 0);

    const rawTenders = dayCompleted.reduce(
      (acc, s) => {
        const b = getSaleTenderBreakdown(s);
        return {
          cash: acc.cash + b.cash,
          card: acc.card + b.card,
          bankQr: acc.bankQr + b.bank_qr,
        };
      },
      { cash: 0, card: 0, bankQr: 0 }
    );

    let { cash, card, bankQr } = rawTenders;
    for (const r of dayReturns) {
      if (r.refundMethod === 'cash') {
        cash -= r.cashRefundedAmount ?? r.refundTotal;
      } else if (r.refundMethod === 'udhaar_adjust') {
        cash -= r.cashRefundedAmount ?? 0;
      } else if (r.refundMethod === 'exchange_net') {
        const delta = r.netExchangeDelta ?? 0;
        const method = r.exchangeNetMethod ?? 'cash';
        if (delta < 0) {
          if (method === 'cash') cash -= r.cashRefundedAmount ?? Math.abs(delta);
          else if (method === 'card') card -= Math.abs(delta);
          else if (method === 'bank_qr') bankQr -= Math.abs(delta);
        } else if (delta > 0) {
          if (method === 'cash') cash += delta;
          else if (method === 'card') card += delta;
          else if (method === 'bank_qr') bankQr += delta;
        }
      }
    }

    const paymentChart = [
      { method: 'Cash', amount: Number(cash.toFixed(2)) },
      { method: 'Card', amount: Number(card.toFixed(2)) },
      { method: 'Bank/QR', amount: Number(bankQr.toFixed(2)) },
      ...(udhaarIssued > 0
        ? [{ method: 'Udhaar', amount: Number(udhaarIssued.toFixed(2)) }]
        : []),
    ];

    return {
      revenue: Number(revenue.toFixed(2)),
      profit: Number(profit.toFixed(2)),
      totalExpenses,
      cashExpenses,
      expensesCount: dayExpenses.length,
      netProfit: Number(netProfit.toFixed(2)),
      tax: Number(tax.toFixed(2)),
      orders,
      voidedCount: dayVoided.length,
      returnsCount: dayReturns.length,
      refundsTotal: Number(refundsTotal.toFixed(2)),
      avgTicket,
      margin,
      udhaarIssued: Number(udhaarIssued.toFixed(2)),
      udhaarRecovery: Number(udhaarRecovery.toFixed(2)),
      paymentChart,
    };
  }, [completedSales, mergedSales, mergedExpenses, mergedReturns, mergedLedger, reportDate]);

  const trendData = useMemo(() => {
    const days: { dateKey: string; label: string; revenue: number; profit: number }[] = [];
    const now = new Date();
    for (let i = rangeDays - 1; i >= 0; i--) {
      const d = new Date(now);
      d.setDate(now.getDate() - i);
      const key = getTodayDateKey(d);
      const label = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
      const matching = completedRangeSales.filter((s) => s.dateKey === key);
      const matchingReturns = rangeReturns.filter((r) => r.dateKey === key);
      const revDelta = matchingReturns.reduce(
        (a, r) => a + ((r.exchangeNewTotal ?? 0) - r.refundTotal),
        0
      );
      const profDelta = matchingReturns.reduce((a, r) => {
        const exProfit = (r.exchangeNewSubtotal ?? 0) - (r.exchangeNewCostTotal ?? 0);
        const retProfitLost = r.refundSubtotal - r.refundDiscount - r.returnCostTotal;
        return a + (exProfit - retProfitLost);
      }, 0);
      days.push({
        dateKey: key,
        label,
        revenue: Math.max(
          0,
          Number((matching.reduce((a, s) => a + s.total, 0) + revDelta).toFixed(2))
        ),
        profit: Number((matching.reduce((a, s) => a + s.profit, 0) + profDelta).toFixed(2)),
      });
    }
    return days;
  }, [completedRangeSales, rangeReturns, rangeDays]);

  const topProducts = useMemo(
    () => computeTopProductsAnalytics(completedRangeSales, 8, rangeReturns),
    [completedRangeSales, rangeReturns]
  );

  const lowStockItems = useMemo(
    () => products.filter((p) => isProductStockTracked(p) && p.stock <= p.minStock).slice(0, 6),
    [products]
  );

  const staffReport = useMemo(() => {
    const map = new Map<
      string,
      { name: string; role: string; orders: number; voided: number; discounts: number; revenue: number }
    >();

    employees.forEach((emp) => {
      map.set(emp.id, {
        name: emp.name,
        role: emp.role,
        orders: 0,
        voided: 0,
        discounts: 0,
        revenue: 0,
      });
    });

    const daySales = mergedSales.filter((s) => s.dateKey === reportDate);
    for (const s of daySales) {
      if (!s.employeeId && !s.employeeName) continue;
      const key = s.employeeId || `name_${s.employeeName}`;
      const existing = map.get(key) ?? {
        name: s.employeeName || 'Staff',
        role: 'Staff',
        orders: 0,
        voided: 0,
        discounts: 0,
        revenue: 0,
      };
      if (s.status === 'voided') {
        existing.voided += 1;
      } else {
        existing.orders += 1;
        existing.revenue += s.total;
        existing.discounts += s.discount;
      }
      map.set(key, existing);
    }

    return Array.from(map.values())
      .filter((r) => r.orders > 0 || r.voided > 0 || employees.length > 0)
      .sort((a, b) => b.revenue - a.revenue || b.voided - a.voided);
  }, [employees, mergedSales, reportDate]);

  return (
    <div className="space-y-5">
      {/* Daily Summary Export & Date Controls */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2 text-xs font-medium text-slate-600 dark:text-slate-300">
            <Calendar className="w-4 h-4 text-slate-400" />
            <label htmlFor="report-date-picker">Daily Summary Date</label>
          </div>
          <input
            id="report-date-picker"
            type="date"
            value={reportDate}
            onChange={(e) => setReportDate(e.target.value)}
            className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100"
          />
          {rangeLoading && (
            <span className="inline-flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
              <Loader2 className="w-3.5 h-3.5 animate-spin brand-text" />
              <span>Loading {rangeDays}D data...</span>
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={rangeLoading}
            onClick={() =>
              exportDailySummaryCSV(store, reportDate, mergedSales, mergedExpenses, mergedReturns)
            }
            className="inline-flex items-center gap-2 rounded-lg brand-bg px-3.5 py-2 text-xs font-semibold text-white whitespace-nowrap disabled:opacity-60 cursor-pointer"
          >
            <FileSpreadsheet className="w-4 h-4" />
            <span>Export Daily Summary CSV</span>
          </button>

          <button
            type="button"
            disabled={rangeLoading}
            onClick={() =>
              onPrintJob({
                type: 'daily_report',
                dateKey: reportDate,
                sales: mergedSales,
                products,
                expenses: mergedExpenses,
                returns: mergedReturns,
              })
            }
            className="inline-flex items-center gap-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3.5 py-2 text-xs font-medium text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-700 whitespace-nowrap disabled:opacity-60 cursor-pointer"
          >
            <Printer className="w-3.5 h-3.5" />
            <span>Print Z-Report</span>
          </button>

          <button
            type="button"
            disabled={rangeLoading}
            onClick={() => exportSalesLedgerCSV(store, mergedSales)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap disabled:opacity-60 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            <span>{rangeDays}D Sales CSV</span>
          </button>

          <button
            type="button"
            onClick={() => exportInventoryCSV(store, products)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Stock CSV</span>
          </button>
        </div>
      </div>

      {rangeError && (
        <div className="rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/40 px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-800 dark:text-amber-200">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{rangeError} (Showing cached/live recent data)</span>
          </div>
          <button
            type="button"
            onClick={() => setReloadTick((t) => t + 1)}
            className="rounded-md border border-amber-300 dark:border-amber-700 bg-white dark:bg-slate-900 px-3 py-1 text-[11px] font-semibold cursor-pointer"
          >
            Retry
          </button>
        </div>
      )}

      {truncatedSales && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 px-4 py-2 text-xs text-slate-600 dark:text-slate-300">
          Showing the latest 2,000 bills in this {rangeDays}-day analytics window.
        </div>
      )}

      {/* 5-Column Owner KPI Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-4">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">Revenue ({reportDate})</div>
          <div className="mt-1 text-xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
            {formatMoney(dayStats.revenue, store.currency)}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            Tax: {formatMoney(dayStats.tax, store.currency)}
            {dayStats.returnsCount > 0 && (
              <span className="ml-1.5 text-amber-700 dark:text-amber-400">
                · {dayStats.returnsCount} Ret (-{formatMoney(dayStats.refundsTotal, store.currency)})
              </span>
            )}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">Gross Profit</div>
          <div className="mt-1 text-xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
            {formatMoney(dayStats.profit, store.currency)}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            Margin: {dayStats.margin.toFixed(1)}%
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">Daily Expenses</div>
          <div className="mt-1 text-xl font-bold font-mono tabular-nums text-red-600 dark:text-red-400">
            {formatMoney(dayStats.totalExpenses, store.currency)}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            {dayStats.expensesCount} entries · Cash {formatMoney(dayStats.cashExpenses, store.currency)}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">Net Profit</div>
          <div
            className={`mt-1 text-xl font-bold font-mono tabular-nums ${
              dayStats.netProfit >= 0
                ? 'text-emerald-700 dark:text-emerald-400'
                : 'text-red-600 dark:text-red-400'
            }`}
          >
            {formatMoney(dayStats.netProfit, store.currency)}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            After daily expenses
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 col-span-2 sm:col-span-1">
          <div className="text-xs text-slate-500 dark:text-slate-400">Orders & Avg Bill</div>
          <div className="mt-1 text-xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
            {dayStats.orders}{' '}
            <span className="text-xs font-normal text-slate-500 dark:text-slate-400">
              ({dayStats.voidedCount} void)
            </span>
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            Avg: {formatMoney(dayStats.avgTicket, store.currency)}
          </div>
        </div>
      </div>

      {/* Charts Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        <div className="lg:col-span-8 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
          <div className="flex items-center justify-between gap-3 mb-4">
            <div>
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Revenue & Profit Trend
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Daily performance across completed bills
              </p>
            </div>
            <div className="flex items-center gap-1 p-1 rounded-lg bg-slate-100 dark:bg-slate-800">
              {([7, 30] as const).map((days) => (
                <button
                  key={days}
                  type="button"
                  onClick={() => setRangeDays(days)}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md cursor-pointer ${
                    rangeDays === days
                      ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-slate-100 shadow-xs'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  {days}D
                </button>
              ))}
            </div>
          </div>

          <div className="h-64 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={trendData} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#94a3b8" strokeOpacity={0.2} />
                <XAxis dataKey="label" tick={{ fontSize: 11, fill: '#64748b' }} />
                <YAxis tick={{ fontSize: 11, fill: '#64748b' }} width={64} />
                <Tooltip
                  contentStyle={{
                    backgroundColor: '#0f172a',
                    borderColor: '#334155',
                    borderRadius: '8px',
                    fontSize: '12px',
                    color: '#f8fafc',
                  }}
                />
                <Area
                  type="monotone"
                  dataKey="revenue"
                  name="Revenue"
                  stroke={store.primaryColor}
                  fill={store.primaryColor}
                  fillOpacity={0.14}
                  strokeWidth={2}
                />
                <Area
                  type="monotone"
                  dataKey="profit"
                  name="Profit"
                  stroke="#16a34a"
                  fill="#16a34a"
                  fillOpacity={0.1}
                  strokeWidth={2}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div className="lg:col-span-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
          <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
            Payment Split ({reportDate})
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400 mb-3">
            Cash drawer vs digital tenders
          </p>
          {(dayStats.udhaarIssued > 0 || dayStats.udhaarRecovery > 0) && (
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-[11px] font-mono tabular-nums">
              <span className="text-amber-700 dark:text-amber-400">
                Udhaar: {formatMoney(dayStats.udhaarIssued, store.currency)}
              </span>
              <span className="text-emerald-700 dark:text-emerald-400">
                Wasooli: {formatMoney(dayStats.udhaarRecovery, store.currency)}
              </span>
            </div>
          )}
          <div className="h-64 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={dayStats.paymentChart} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#94a3b8" strokeOpacity={0.2} />
                <XAxis dataKey="method" tick={{ fontSize: 11, fill: '#64748b' }} />
                <YAxis tick={{ fontSize: 11, fill: '#64748b' }} width={58} />
                <Tooltip
                  contentStyle={{
                    backgroundColor: '#0f172a',
                    borderColor: '#334155',
                    borderRadius: '8px',
                    fontSize: '12px',
                    color: '#f8fafc',
                  }}
                />
                <Bar dataKey="amount" name="Sales" fill={store.primaryColor} radius={[6, 6, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>

      {/* Bottom Tables: Top Sellers & Low Stock */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        <div className="lg:col-span-7 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Top Selling Items (Last {rangeDays} Days)
            </h3>
            {rangeLoading && <Loader2 className="w-3.5 h-3.5 animate-spin text-slate-400" />}
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 bg-slate-50/70 dark:bg-slate-950/40">
                  <th className="py-2.5 px-4">Item</th>
                  <th className="py-2.5 px-4 text-right">Qty Sold</th>
                  <th className="py-2.5 px-4 text-right">Revenue</th>
                  <th className="py-2.5 px-4 text-right">Profit</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {topProducts.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="py-8 text-center text-slate-500 dark:text-slate-400">
                      Complete sales to populate item rankings.
                    </td>
                  </tr>
                ) : (
                  topProducts.map((item) => (
                    <tr key={item.name}>
                      <td className="py-2.5 px-4 font-medium text-slate-900 dark:text-slate-100">
                        {item.name}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                        {item.qty}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums font-medium text-slate-900 dark:text-slate-100">
                        {formatMoney(item.revenue, store.currency)}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums text-emerald-700 dark:text-emerald-400">
                        {formatMoney(item.profit, store.currency)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>

        <div className="lg:col-span-5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Low Stock Alerts
            </h3>
          </div>
          <div className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
            {lowStockItems.length === 0 ? (
              <div className="py-8 px-5 text-center text-slate-500 dark:text-slate-400">
                All items are stocked above their minimum threshold.
              </div>
            ) : (
              lowStockItems.map((p) => (
                <div key={p.id} className="px-5 py-3 flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-medium text-slate-900 dark:text-slate-100 truncate">
                      {p.name}
                    </div>
                    <div className="text-slate-500 dark:text-slate-400">
                      {p.category} · Min {p.minStock} {p.unit}
                    </div>
                  </div>
                  <div
                    className={`font-mono font-semibold tabular-nums shrink-0 ${
                      p.stock <= 0
                        ? 'text-red-600 dark:text-red-400'
                        : 'text-amber-600 dark:text-amber-400'
                    }`}
                  >
                    {p.stock} {p.unit}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      {/* Staff Accountability & Performance Table (Selected Date) */}
      {staffReport.length > 0 && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Staff Accountability & Performance ({reportDate})
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Track handled orders, discounts granted, and voided bills per employee
              </p>
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 bg-slate-50/70 dark:bg-slate-950/40">
                  <th className="py-2.5 px-4">Employee</th>
                  <th className="py-2.5 px-4">Role</th>
                  <th className="py-2.5 px-4 text-right">Completed</th>
                  <th className="py-2.5 px-4 text-right">Voided</th>
                  <th className="py-2.5 px-4 text-right">Discounts</th>
                  <th className="py-2.5 px-4 text-right">Revenue</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {staffReport.map((row) => (
                  <tr key={`${row.name}-${row.role}`}>
                    <td className="py-2.5 px-4 font-semibold text-slate-900 dark:text-slate-100">
                      {row.name}
                    </td>
                    <td className="py-2.5 px-4 text-slate-600 dark:text-slate-400">{row.role}</td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200">
                      {row.orders}
                    </td>
                    <td
                      className={`py-2.5 px-4 text-right font-mono tabular-nums ${
                        row.voided > 0
                          ? 'text-red-600 dark:text-red-400 font-semibold'
                          : 'text-slate-400'
                      }`}
                    >
                      {row.voided}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-600 dark:text-slate-300">
                      {formatMoney(row.discounts, store.currency)}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                      {formatMoney(row.revenue, store.currency)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
