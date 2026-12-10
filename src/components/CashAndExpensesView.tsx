import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowDownCircle,
  ArrowUpCircle,
  CheckCircle2,
  Download,
  Edit3,
  Lock,
  Plus,
  Printer,
  Search,
  Trash2,
  Unlock,
  Wallet,
  X,
} from 'lucide-react';
import { deleteDoc, doc, serverTimestamp, setDoc, updateDoc } from 'firebase/firestore';
import { commitFirestoreWrite, db, handleFirestoreError, OperationType } from '../firebase';
import {
  BLUEPRINT_LIMITS,
  type CashShift,
  type CustomerLedgerEntry,
  type Employee,
  type Expense,
  type ExpensePaymentMethod,
  type LockedEmployeeInfo,
  type PrintJob,
  type PurchaseBill,
  type ReturnRecord,
  type Sale,
  type StoreConfig,
  type SupplierPayment,
} from '../types';
import {
  EXPENSE_CATEGORIES,
  exportExpensesCSV,
  formatDateTime,
  formatMoney,
  generateSafeId,
  getSaleTenderBreakdown,
  getTodayDateKey,
} from '../utils/posHelpers';
import { getReturnCashInflow, getReturnCashOutflow } from '../utils/returnTransactions';

interface CashAndExpensesViewProps {
  store: StoreConfig;
  sales: Sale[];
  expenses: Expense[];
  cashShifts: CashShift[];
  customerLedger?: CustomerLedgerEntry[];
  supplierPayments?: SupplierPayment[];
  purchaseBills?: PurchaseBill[];
  returns?: ReturnRecord[];
  employees: Employee[];
  ownerId: string;
  lockedEmployee?: LockedEmployeeInfo | null;
  allowDeleteExpense?: boolean;
  hideProfit?: boolean;
  onPrintJob: (job: PrintJob) => void;
}

export const CashAndExpensesView: React.FC<CashAndExpensesViewProps> = ({
  store,
  sales,
  expenses,
  cashShifts,
  customerLedger = [],
  supplierPayments = [],
  purchaseBills = [],
  returns = [],
  employees,
  ownerId,
  lockedEmployee = null,
  allowDeleteExpense = true,
  hideProfit = false,
  onPrintJob,
}) => {
  const todayKey = getTodayDateKey();
  const activeEmployees = useMemo(() => employees.filter((e) => e.active), [employees]);

  // ── Shift Lookup & Live Drawer Math ────────────────────────────────────────
  const openShift = useMemo(
    () => cashShifts.find((s) => s.status === 'open') ?? null,
    [cashShifts]
  );

  const closedShifts = useMemo(
    () =>
      cashShifts
        .filter((s) => s.status === 'closed')
        .sort((a, b) => {
          const tA = a.closedAt?.toMillis?.() ?? a.openedAt?.toMillis?.() ?? 0;
          const tB = b.closedAt?.toMillis?.() ?? b.openedAt?.toMillis?.() ?? 0;
          return tB - tA;
        }),
    [cashShifts]
  );

  const lastClosedShiftMs = useMemo(() => {
    const latest = closedShifts[0];
    return latest?.closedAt?.toMillis?.() ?? latest?.updatedAt?.toMillis?.() ?? 0;
  }, [closedShifts]);

  const liveShiftTotals = useMemo(() => {
    if (!openShift) {
      return {
        cashSalesTotal: 0,
        cashRecoveriesTotal: 0,
        cashExpensesTotal: 0,
        cashSupplierPaidTotal: 0,
        cashReturnsTotal: 0,
        cashExchangeInTotal: 0,
        expectedClosingCash: 0,
        cashOrdersCount: 0,
        cashRecoveriesCount: 0,
        cashExpensesCount: 0,
        cashSupplierPaidCount: 0,
        cashReturnsCount: 0,
        cashExchangeInCount: 0,
      };
    }

    const shiftStartMs =
      openShift.openedAt?.toMillis?.() ?? openShift.createdAt?.toMillis?.() ?? 0;

    let cashSalesTotal = 0;
    let cashOrdersCount = 0;
    for (const sale of sales) {
      if (sale.status !== 'completed') continue;
      const saleMs = sale.createdAt?.toMillis?.() ?? null;
      const belongsToShift =
        shiftStartMs > 0
          ? saleMs !== null
            ? saleMs >= shiftStartMs - 2000
            : sale.dateKey >= openShift.dateKey
          : saleMs === null
          ? sale.dateKey >= openShift.dateKey
          : saleMs > lastClosedShiftMs && saleMs >= Date.now() - 10000;

      if (!belongsToShift) continue;
      const { cash } = getSaleTenderBreakdown(sale);
      if (cash > 0) {
        cashSalesTotal += cash;
        cashOrdersCount += 1;
      }
    }

    let cashRecoveriesTotal = 0;
    let cashRecoveriesCount = 0;
    for (const entry of customerLedger) {
      if (entry.type !== 'payment' || entry.paymentMethod !== 'cash') continue;
      if (entry.dateKey < openShift.dateKey) continue;
      const entryMs = entry.createdAt?.toMillis?.() ?? null;
      const belongsToShift =
        shiftStartMs > 0
          ? entryMs !== null
            ? entryMs >= shiftStartMs - 2000
            : true
          : entryMs === null || (entryMs > lastClosedShiftMs && entryMs >= Date.now() - 10000);

      if (!belongsToShift) continue;
      cashRecoveriesTotal += entry.amount;
      cashRecoveriesCount += 1;
    }

    let cashExpensesTotal = 0;
    let cashExpensesCount = 0;
    for (const exp of expenses) {
      if (exp.paymentMethod !== 'cash') continue;
      if (exp.dateKey < openShift.dateKey) continue;
      const expMs = exp.createdAt?.toMillis?.() ?? null;
      const belongsToShift =
        shiftStartMs > 0
          ? expMs !== null
            ? expMs >= shiftStartMs - 2000
            : true
          : expMs === null || (expMs > lastClosedShiftMs && expMs >= Date.now() - 10000);

      if (!belongsToShift) continue;
      cashExpensesTotal += exp.amount;
      cashExpensesCount += 1;
    }

    const voidedBillIds = new Set(
      purchaseBills.filter((b) => b.status === 'voided').map((b) => b.id)
    );
    let cashSupplierPaidTotal = 0;
    let cashSupplierPaidCount = 0;
    for (const entry of supplierPayments) {
      if (entry.type !== 'payment' || entry.paymentMethod !== 'cash') continue;
      if (entry.billId && voidedBillIds.has(entry.billId)) continue;
      if (entry.dateKey < openShift.dateKey) continue;
      const entryMs = entry.createdAt?.toMillis?.() ?? null;
      const belongsToShift =
        shiftStartMs > 0
          ? entryMs !== null
            ? entryMs >= shiftStartMs - 2000
            : true
          : entryMs === null || (entryMs > lastClosedShiftMs && entryMs >= Date.now() - 10000);

      if (!belongsToShift) continue;
      cashSupplierPaidTotal += entry.amount;
      cashSupplierPaidCount += 1;
    }

    let cashReturnsTotal = 0;
    let cashReturnsCount = 0;
    let cashExchangeInTotal = 0;
    let cashExchangeInCount = 0;
    for (const ret of returns) {
      if (ret.dateKey < openShift.dateKey) continue;
      const retMs = ret.createdAt?.toMillis?.() ?? null;
      const belongsToShift =
        shiftStartMs > 0
          ? retMs !== null
            ? retMs >= shiftStartMs - 2000
            : true
          : retMs === null || (retMs > lastClosedShiftMs && retMs >= Date.now() - 10000);

      if (!belongsToShift) continue;
      const outflow = getReturnCashOutflow(ret);
      if (outflow > 0) {
        cashReturnsTotal += outflow;
        cashReturnsCount += 1;
      }
      const inflow = getReturnCashInflow(ret);
      if (inflow > 0) {
        cashExchangeInTotal += inflow;
        cashExchangeInCount += 1;
      }
    }

    const expectedClosingCash = Number(
      (
        openShift.openingCash +
        cashSalesTotal +
        cashRecoveriesTotal +
        cashExchangeInTotal +
        (openShift.cashInAdjustments ?? 0) -
        cashExpensesTotal -
        cashSupplierPaidTotal -
        cashReturnsTotal -
        (openShift.cashOutAdjustments ?? 0)
      ).toFixed(2)
    );

    return {
      cashSalesTotal: Number(cashSalesTotal.toFixed(2)),
      cashRecoveriesTotal: Number(cashRecoveriesTotal.toFixed(2)),
      cashExpensesTotal: Number(cashExpensesTotal.toFixed(2)),
      cashSupplierPaidTotal: Number(cashSupplierPaidTotal.toFixed(2)),
      cashReturnsTotal: Number(cashReturnsTotal.toFixed(2)),
      cashExchangeInTotal: Number(cashExchangeInTotal.toFixed(2)),
      expectedClosingCash,
      cashOrdersCount,
      cashRecoveriesCount,
      cashExpensesCount,
      cashSupplierPaidCount,
      cashReturnsCount,
      cashExchangeInCount,
    };
  }, [
    openShift,
    sales,
    customerLedger,
    supplierPayments,
    purchaseBills,
    expenses,
    returns,
    lastClosedShiftMs,
  ]);

  // ── Today Overview Metrics ─────────────────────────────────────────────────
  const todayOverview = useMemo(() => {
    const todayCompleted = sales.filter((s) => s.dateKey === todayKey && s.status === 'completed');
    const todayReturns = returns.filter((r) => r.dateKey === todayKey);
    const todayCashSalesRaw = todayCompleted.reduce(
      (sum, s) => sum + getSaleTenderBreakdown(s).cash,
      0
    );
    const todayCashReturnNet = todayReturns.reduce(
      (sum, r) => sum + getReturnCashInflow(r) - getReturnCashOutflow(r),
      0
    );
    const todayCashSales = todayCashSalesRaw + todayCashReturnNet;

    const todayReturnProfitDelta = todayReturns.reduce((sum, r) => {
      const exProfit = (r.exchangeNewSubtotal ?? 0) - (r.exchangeNewCostTotal ?? 0);
      const retProfitLost = r.refundSubtotal - r.refundDiscount - r.returnCostTotal;
      return sum + (exProfit - retProfitLost);
    }, 0);
    const todayGrossProfit =
      todayCompleted.reduce((sum, s) => sum + s.profit, 0) + todayReturnProfitDelta;

    const todayExpenses = expenses.filter((e) => e.dateKey === todayKey);
    const todayTotalExpenses = todayExpenses.reduce((sum, e) => sum + e.amount, 0);
    const todayCashExpenses = todayExpenses
      .filter((e) => e.paymentMethod === 'cash')
      .reduce((sum, e) => sum + e.amount, 0);
    const todayDigitalExpenses = todayTotalExpenses - todayCashExpenses;
    const todayNetProfit = todayGrossProfit - todayTotalExpenses;

    return {
      todayCompletedCount: todayCompleted.length,
      todayCashSales: Number(todayCashSales.toFixed(2)),
      todayGrossProfit: Number(todayGrossProfit.toFixed(2)),
      todayTotalExpenses: Number(todayTotalExpenses.toFixed(2)),
      todayCashExpenses: Number(todayCashExpenses.toFixed(2)),
      todayDigitalExpenses: Number(todayDigitalExpenses.toFixed(2)),
      todayNetProfit: Number(todayNetProfit.toFixed(2)),
    };
  }, [sales, expenses, returns, todayKey]);

  // ── Open Shift State ───────────────────────────────────────────────────────
  const [openingCashInput, setOpeningCashInput] = useState<string>(() =>
    closedShifts[0]?.actualClosingCash
      ? String(closedShifts[0].actualClosingCash)
      : '0'
  );
  const [openedByInput, setOpenedByInput] = useState<string>(
    () => lockedEmployee?.name || 'Owner / Counter'
  );
  const [openShiftNote, setOpenShiftNote] = useState<string>('');
  const [shiftBusy, setShiftBusy] = useState(false);
  const [shiftError, setShiftError] = useState<string | null>(null);

  // ── Drawer Cash In / Out Adjustment State ──────────────────────────────────
  const [adjMode, setAdjMode] = useState<'in' | 'out' | null>(null);
  const [adjAmount, setAdjAmount] = useState<string>('');
  const [adjNote, setAdjNote] = useState<string>('');

  // ── Close Shift State ──────────────────────────────────────────────────────
  const [closePanelOpen, setClosePanelOpen] = useState(false);
  const [actualClosingInput, setActualClosingInput] = useState<string>('');
  const [closedByInput, setClosedByInput] = useState<string>(
    () => lockedEmployee?.name || 'Owner / Counter'
  );
  const [closeNoteInput, setCloseNoteInput] = useState<string>('');

  useEffect(() => {
    if (lockedEmployee?.name) {
      setOpenedByInput(lockedEmployee.name);
      setClosedByInput(lockedEmployee.name);
    }
  }, [lockedEmployee?.name]);

  const parsedActualClosing = useMemo(() => {
    const n = Number(actualClosingInput);
    return Number.isFinite(n) && n >= 0 ? Number(n.toFixed(2)) : 0;
  }, [actualClosingInput]);

  const liveClosingDifference = useMemo(
    () => Number((parsedActualClosing - liveShiftTotals.expectedClosingCash).toFixed(2)),
    [parsedActualClosing, liveShiftTotals.expectedClosingCash]
  );

  // ── Expense Form & Ledger Filter State ─────────────────────────────────────
  const [expFormOpen, setExpFormOpen] = useState(false);
  const [editingExpense, setEditingExpense] = useState<Expense | null>(null);
  const [expDateKey, setExpDateKey] = useState<string>(todayKey);
  const [expCategory, setExpCategory] = useState<string>(EXPENSE_CATEGORIES[0]);
  const [expTitle, setExpTitle] = useState<string>('');
  const [expAmount, setExpAmount] = useState<string>('');
  const [expMethod, setExpMethod] = useState<ExpensePaymentMethod>('cash');
  const [expPaidTo, setExpPaidTo] = useState<string>('');
  const [expEmployeeId, setExpEmployeeId] = useState<string>('');
  const [expNote, setExpNote] = useState<string>('');
  const [expBusy, setExpBusy] = useState(false);
  const [expError, setExpError] = useState<string | null>(null);
  const [confirmDeleteExpId, setConfirmDeleteExpId] = useState<string | null>(null);
  const [deletingExpId, setDeletingExpId] = useState<string | null>(null);

  const [expDateRange, setExpDateRange] = useState<'today' | '7d' | 'month' | 'all'>('today');
  const [expCategoryFilter, setExpCategoryFilter] = useState<string>('all');
  const [expSearch, setExpSearch] = useState<string>('');

  const filteredExpenses = useMemo(() => {
    const q = expSearch.trim().toLowerCase();
    const now = new Date();
    const sevenDaysAgo = new Date(now);
    sevenDaysAgo.setDate(now.getDate() - 6);
    const sevenDayKey = getTodayDateKey(sevenDaysAgo);
    const monthPrefix = todayKey.slice(0, 7);

    return expenses.filter((e) => {
      if (expDateRange === 'today' && e.dateKey !== todayKey) return false;
      if (expDateRange === '7d' && e.dateKey < sevenDayKey) return false;
      if (expDateRange === 'month' && !e.dateKey.startsWith(monthPrefix)) return false;
      if (expCategoryFilter !== 'all' && e.category !== expCategoryFilter) return false;
      if (!q) return true;
      return (
        e.title.toLowerCase().includes(q) ||
        e.category.toLowerCase().includes(q) ||
        (e.paidTo ?? '').toLowerCase().includes(q) ||
        (e.employeeName ?? '').toLowerCase().includes(q) ||
        e.note.toLowerCase().includes(q)
      );
    });
  }, [expenses, expDateRange, expCategoryFilter, expSearch, todayKey]);

  const filteredExpensesTotal = useMemo(
    () => filteredExpenses.reduce((sum, e) => sum + e.amount, 0),
    [filteredExpenses]
  );

  // ── Cash Shift Handlers ────────────────────────────────────────────────────
  const handleOpenShift = async (e: React.FormEvent) => {
    e.preventDefault();
    setShiftError(null);
    if (openShift) {
      setShiftError('A cash drawer shift is already open.');
      return;
    }
    const opening = Number(openingCashInput);
    if (!Number.isFinite(opening) || opening < 0) {
      setShiftError('Enter a valid opening cash amount (0 or more).');
      return;
    }
    const cleanOpenedBy = openedByInput.trim().slice(0, BLUEPRINT_LIMITS.SHIFT_STAFF_MAX);
    if (!cleanOpenedBy) {
      setShiftError('Specify who is opening the cash drawer.');
      return;
    }

    const shiftId = generateSafeId('shift');
    const shiftPath = `stores/${store.id}/cashShifts/${shiftId}`;
    const safeOpening = Number(opening.toFixed(2));
    const cleanNotes = openShiftNote.trim().slice(0, BLUEPRINT_LIMITS.SHIFT_NOTE_MAX);

    setShiftBusy(true);
    try {
      await commitFirestoreWrite(() =>
        setDoc(doc(db, 'stores', store.id, 'cashShifts', shiftId), {
          ownerId,
          storeId: store.id,
          dateKey: getTodayDateKey(),
          status: 'open',
          openedBy: cleanOpenedBy,
          openingCash: safeOpening,
          cashSalesTotal: 0,
          cashRecoveriesTotal: 0,
          cashExpensesTotal: 0,
          cashSupplierPaidTotal: 0,
          cashInAdjustments: 0,
          cashOutAdjustments: 0,
          expectedClosingCash: safeOpening,
          actualClosingCash: 0,
          difference: 0,
          notes: cleanNotes,
          openedAt: serverTimestamp(),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );
      setOpenShiftNote('');
      setClosePanelOpen(false);
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, shiftPath);
    } finally {
      setShiftBusy(false);
    }
  };

  const handleSaveCashAdjustment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!openShift || !adjMode) return;
    setShiftError(null);

    const amt = Number(adjAmount);
    if (!Number.isFinite(amt) || amt <= 0) {
      setShiftError('Enter a cash adjustment amount greater than 0.');
      return;
    }
    const cleanAdj = Number(amt.toFixed(2));
    const nextIn =
      adjMode === 'in'
        ? Number(((openShift.cashInAdjustments ?? 0) + cleanAdj).toFixed(2))
        : openShift.cashInAdjustments ?? 0;
    const nextOut =
      adjMode === 'out'
        ? Number(((openShift.cashOutAdjustments ?? 0) + cleanAdj).toFixed(2))
        : openShift.cashOutAdjustments ?? 0;

    const noteEntry = `${adjMode === 'in' ? '+Cash In' : '-Cash Drop'} ${formatMoney(
      cleanAdj,
      store.currency
    )}${adjNote.trim() ? ` (${adjNote.trim()})` : ''}`;
    const combinedNotes = [openShift.notes?.trim(), noteEntry]
      .filter(Boolean)
      .join(' · ')
      .slice(0, BLUEPRINT_LIMITS.SHIFT_NOTE_MAX);

    const nextExpected = Number(
      (
        openShift.openingCash +
        liveShiftTotals.cashSalesTotal +
        liveShiftTotals.cashRecoveriesTotal +
        liveShiftTotals.cashExchangeInTotal +
        nextIn -
        liveShiftTotals.cashExpensesTotal -
        liveShiftTotals.cashSupplierPaidTotal -
        liveShiftTotals.cashReturnsTotal -
        nextOut
      ).toFixed(2)
    );

    const shiftPath = `stores/${store.id}/cashShifts/${openShift.id}`;
    setShiftBusy(true);
    try {
      await commitFirestoreWrite(() =>
        updateDoc(doc(db, 'stores', store.id, 'cashShifts', openShift.id), {
          cashSalesTotal: liveShiftTotals.cashSalesTotal,
          cashRecoveriesTotal: liveShiftTotals.cashRecoveriesTotal,
          cashExpensesTotal: liveShiftTotals.cashExpensesTotal,
          cashSupplierPaidTotal: liveShiftTotals.cashSupplierPaidTotal,
          cashReturnsTotal: liveShiftTotals.cashReturnsTotal,
          cashExchangeInTotal: liveShiftTotals.cashExchangeInTotal,
          cashInAdjustments: nextIn,
          cashOutAdjustments: nextOut,
          expectedClosingCash: nextExpected,
          notes: combinedNotes,
          updatedAt: serverTimestamp(),
        })
      );
      setAdjMode(null);
      setAdjAmount('');
      setAdjNote('');
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, shiftPath);
    } finally {
      setShiftBusy(false);
    }
  };

  const handleCloseShift = async (printAfterClose: boolean) => {
    if (!openShift) return;
    setShiftError(null);

    const counted = Number(actualClosingInput);
    if (actualClosingInput.trim() === '' || !Number.isFinite(counted) || counted < 0) {
      setShiftError('Enter the actual counted cash in the drawer.');
      return;
    }
    const cleanClosedBy = closedByInput.trim().slice(0, BLUEPRINT_LIMITS.SHIFT_STAFF_MAX);
    if (!cleanClosedBy) {
      setShiftError('Specify who is closing the cash drawer.');
      return;
    }

    const safeCounted = Number(counted.toFixed(2));
    const expected = liveShiftTotals.expectedClosingCash;
    const diff = Number((safeCounted - expected).toFixed(2));
    const finalNotes = (closeNoteInput.trim() || openShift.notes || '').slice(
      0,
      BLUEPRINT_LIMITS.SHIFT_NOTE_MAX
    );

    const shiftPath = `stores/${store.id}/cashShifts/${openShift.id}`;
    setShiftBusy(true);
    try {
      await commitFirestoreWrite(() =>
        updateDoc(doc(db, 'stores', store.id, 'cashShifts', openShift.id), {
          status: 'closed',
          closedBy: cleanClosedBy,
          cashSalesTotal: liveShiftTotals.cashSalesTotal,
          cashRecoveriesTotal: liveShiftTotals.cashRecoveriesTotal,
          cashExpensesTotal: liveShiftTotals.cashExpensesTotal,
          cashSupplierPaidTotal: liveShiftTotals.cashSupplierPaidTotal,
          cashReturnsTotal: liveShiftTotals.cashReturnsTotal,
          cashExchangeInTotal: liveShiftTotals.cashExchangeInTotal,
          cashInAdjustments: openShift.cashInAdjustments ?? 0,
          cashOutAdjustments: openShift.cashOutAdjustments ?? 0,
          expectedClosingCash: expected,
          actualClosingCash: safeCounted,
          difference: diff,
          notes: finalNotes,
          closedAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );

      if (printAfterClose) {
        onPrintJob({
          type: 'shift_report',
          shift: {
            ...openShift,
            status: 'closed',
            closedBy: cleanClosedBy,
            cashSalesTotal: liveShiftTotals.cashSalesTotal,
            cashRecoveriesTotal: liveShiftTotals.cashRecoveriesTotal,
            cashExpensesTotal: liveShiftTotals.cashExpensesTotal,
            cashSupplierPaidTotal: liveShiftTotals.cashSupplierPaidTotal,
            cashReturnsTotal: liveShiftTotals.cashReturnsTotal,
            cashExchangeInTotal: liveShiftTotals.cashExchangeInTotal,
            expectedClosingCash: expected,
            actualClosingCash: safeCounted,
            difference: diff,
            notes: finalNotes,
          },
        });
      }

      setOpeningCashInput(String(safeCounted));
      setClosePanelOpen(false);
      setActualClosingInput('');
      setCloseNoteInput('');
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, shiftPath);
    } finally {
      setShiftBusy(false);
    }
  };

  // ── Expense Handlers ───────────────────────────────────────────────────────
  const resetExpenseForm = () => {
    setEditingExpense(null);
    setExpDateKey(todayKey);
    setExpCategory(EXPENSE_CATEGORIES[0]);
    setExpTitle('');
    setExpAmount('');
    setExpMethod('cash');
    setExpPaidTo('');
    setExpEmployeeId(lockedEmployee?.id ?? '');
    setExpNote('');
    setExpError(null);
  };

  const openAddExpense = () => {
    resetExpenseForm();
    setExpFormOpen(true);
  };

  const openEditExpense = (expense: Expense) => {
    setEditingExpense(expense);
    setExpDateKey(expense.dateKey);
    setExpCategory(expense.category);
    setExpTitle(expense.title);
    setExpAmount(String(expense.amount));
    setExpMethod(expense.paymentMethod);
    setExpPaidTo(expense.paidTo ?? '');
    setExpEmployeeId(expense.employeeId ?? '');
    setExpNote(expense.note ?? '');
    setExpError(null);
    setExpFormOpen(true);
  };

  const handleSaveExpense = async (e: React.FormEvent) => {
    e.preventDefault();
    setExpError(null);

    const cleanTitle = expTitle.trim().slice(0, BLUEPRINT_LIMITS.EXPENSE_TITLE_MAX);
    const cleanCategory = expCategory.trim().slice(0, BLUEPRINT_LIMITS.EXPENSE_CATEGORY_MAX);
    const amt = Number(expAmount);

    if (!cleanTitle) {
      setExpError('Enter an expense title / description.');
      return;
    }
    if (!cleanCategory) {
      setExpError('Select an expense category.');
      return;
    }
    if (!Number.isFinite(amt) || amt <= 0) {
      setExpError('Expense amount must be greater than 0.');
      return;
    }
    if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(expDateKey)) {
      setExpError('Choose a valid expense date.');
      return;
    }

    const selectedEmp = lockedEmployee
      ? lockedEmployee
      : activeEmployees.find((emp) => emp.id === expEmployeeId) ?? null;
    const cleanPaidTo = expPaidTo.trim().slice(0, BLUEPRINT_LIMITS.EXPENSE_PAID_TO_MAX);
    const cleanNote = expNote.trim().slice(0, BLUEPRINT_LIMITS.EXPENSE_NOTE_MAX);
    const safeAmount = Number(amt.toFixed(2));

    setExpBusy(true);
    try {
      if (editingExpense) {
        const expPath = `stores/${store.id}/expenses/${editingExpense.id}`;
        await commitFirestoreWrite(() =>
          updateDoc(doc(db, 'stores', store.id, 'expenses', editingExpense.id), {
            dateKey: expDateKey,
            category: cleanCategory,
            title: cleanTitle,
            amount: safeAmount,
            paymentMethod: expMethod,
            paidTo: cleanPaidTo,
            note: cleanNote,
            employeeId: selectedEmp ? selectedEmp.id : '',
            employeeName: selectedEmp ? selectedEmp.name.slice(0, BLUEPRINT_LIMITS.EMPLOYEE_NAME_MAX) : '',
            updatedAt: serverTimestamp(),
          })
        );
      } else {
        const expId = generateSafeId('exp');
        const expPath = `stores/${store.id}/expenses/${expId}`;
        await commitFirestoreWrite(() =>
          setDoc(doc(db, 'stores', store.id, 'expenses', expId), {
            ownerId,
            storeId: store.id,
            dateKey: expDateKey,
            category: cleanCategory,
            title: cleanTitle,
            amount: safeAmount,
            paymentMethod: expMethod,
            paidTo: cleanPaidTo,
            note: cleanNote,
            employeeId: selectedEmp ? selectedEmp.id : '',
            employeeName: selectedEmp ? selectedEmp.name.slice(0, BLUEPRINT_LIMITS.EMPLOYEE_NAME_MAX) : '',
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          })
        );
      }
      resetExpenseForm();
      setExpFormOpen(false);
    } catch (err) {
      const targetPath = editingExpense
        ? `stores/${store.id}/expenses/${editingExpense.id}`
        : `stores/${store.id}/expenses`;
      handleFirestoreError(err, editingExpense ? OperationType.UPDATE : OperationType.CREATE, targetPath);
    } finally {
      setExpBusy(false);
    }
  };

  const handleDeleteExpense = async (expenseId: string) => {
    setDeletingExpId(expenseId);
    const expPath = `stores/${store.id}/expenses/${expenseId}`;
    try {
      await commitFirestoreWrite(() =>
        deleteDoc(doc(db, 'stores', store.id, 'expenses', expenseId))
      );
      setConfirmDeleteExpId(null);
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, expPath);
    } finally {
      setDeletingExpId(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* 4-Card Summary Strip (3 cards when hideProfit is true) */}
      <div className={`grid grid-cols-2 ${hideProfit ? 'lg:grid-cols-3' : 'lg:grid-cols-4'} gap-4`}>
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
            <span>Cash Drawer</span>
            <span
              className={`font-semibold uppercase tracking-wide ${
                openShift
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-slate-500 dark:text-slate-400'
              }`}
            >
              {openShift ? 'Open' : 'Closed'}
            </span>
          </div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
            {openShift
              ? formatMoney(liveShiftTotals.expectedClosingCash, store.currency)
              : closedShifts[0]
              ? formatMoney(closedShifts[0].actualClosingCash, store.currency)
              : formatMoney(0, store.currency)}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400 truncate">
            {openShift
              ? `Opened ${openShift.openedBy} · Opening ${formatMoney(openShift.openingCash, store.currency)}`
              : closedShifts[0]
              ? `Last counted ${formatMoney(closedShifts[0].actualClosingCash, store.currency)}`
              : 'Open shift to track live drawer'}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">
            {openShift ? 'Shift Cash Sales' : "Today's Cash Sales"}
          </div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
            {formatMoney(
              openShift ? liveShiftTotals.cashSalesTotal : todayOverview.todayCashSales,
              store.currency
            )}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            {openShift
              ? `${liveShiftTotals.cashOrdersCount} cash/split bills in shift`
              : hideProfit
              ? `${todayOverview.todayCompletedCount} completed bills today`
              : `Today Gross Profit: ${formatMoney(todayOverview.todayGrossProfit, store.currency)}`}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">Today&apos;s Expenses</div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-red-600 dark:text-red-400">
            {formatMoney(todayOverview.todayTotalExpenses, store.currency)}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            Cash {formatMoney(todayOverview.todayCashExpenses, store.currency)} · Bank{' '}
            {formatMoney(todayOverview.todayDigitalExpenses, store.currency)}
          </div>
        </div>

        {!hideProfit && (
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
            <div className="text-xs text-slate-500 dark:text-slate-400">
              Today&apos;s Net Profit
            </div>
            <div
              className={`mt-1 text-2xl font-bold font-mono tabular-nums ${
                todayOverview.todayNetProfit >= 0
                  ? 'text-emerald-700 dark:text-emerald-400'
                  : 'text-red-600 dark:text-red-400'
              }`}
            >
              {formatMoney(todayOverview.todayNetProfit, store.currency)}
            </div>
            <div className="mt-1 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
              Gross Profit − Daily Expenses
            </div>
          </div>
        )}
      </div>

      {/* Section 1: Cash Drawer Opening & Closing */}
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Wallet className="w-4 h-4 brand-text shrink-0" />
            <div>
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Cash Drawer Shift Control
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Open counter float, record cash drops/additions, and reconcile closing cash
              </p>
            </div>
          </div>

          {openShift && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setAdjMode((m) => (m === 'in' ? null : 'in'));
                  setAdjAmount('');
                  setAdjNote('');
                  setShiftError(null);
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 whitespace-nowrap cursor-pointer"
              >
                <ArrowDownCircle className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                <span>Cash In</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setAdjMode((m) => (m === 'out' ? null : 'out'));
                  setAdjAmount('');
                  setAdjNote('');
                  setShiftError(null);
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 whitespace-nowrap cursor-pointer"
              >
                <ArrowUpCircle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                <span>Cash Drop</span>
              </button>
              <button
                type="button"
                onClick={() =>
                  onPrintJob({
                    type: 'shift_report',
                    shift: {
                      ...openShift,
                      cashSalesTotal: liveShiftTotals.cashSalesTotal,
                      cashRecoveriesTotal: liveShiftTotals.cashRecoveriesTotal,
                      cashExpensesTotal: liveShiftTotals.cashExpensesTotal,
                      cashSupplierPaidTotal: liveShiftTotals.cashSupplierPaidTotal,
                      cashReturnsTotal: liveShiftTotals.cashReturnsTotal,
                      cashExchangeInTotal: liveShiftTotals.cashExchangeInTotal,
                      expectedClosingCash: liveShiftTotals.expectedClosingCash,
                    },
                  })
                }
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 whitespace-nowrap cursor-pointer"
              >
                <Printer className="w-3.5 h-3.5" />
                <span>Print Live Slip</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setClosePanelOpen((v) => !v);
                  setActualClosingInput(String(liveShiftTotals.expectedClosingCash));
                  setClosedByInput(lockedEmployee?.name || openShift.openedBy || 'Owner / Counter');
                  setCloseNoteInput(openShift.notes || '');
                  setShiftError(null);
                }}
                className="inline-flex items-center gap-1.5 rounded-lg brand-bg px-3.5 py-1.5 text-xs font-semibold text-white whitespace-nowrap cursor-pointer"
              >
                <Lock className="w-3.5 h-3.5" />
                <span>{closePanelOpen ? 'Cancel Close' : 'Close Drawer'}</span>
              </button>
            </div>
          )}
        </div>

        <div className="p-5 space-y-5">
          {shiftError && (
            <div className="rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 px-3.5 py-2.5 text-xs text-red-700 dark:text-red-300">
              {shiftError}
            </div>
          )}

          {!openShift ? (
            <form
              onSubmit={(e) => void handleOpenShift(e)}
              className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end"
            >
              <div className="md:col-span-3">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Opening Cash Float ({store.currency})
                </label>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  required
                  value={openingCashInput}
                  onChange={(e) => setOpeningCashInput(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-sm font-mono tabular-nums text-slate-900 dark:text-slate-100"
                />
              </div>

              <div className="md:col-span-3">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Opened By (Cashier / Staff)
                </label>
                <input
                  type="text"
                  list={lockedEmployee ? undefined : 'shift-staff-options'}
                  required
                  readOnly={Boolean(lockedEmployee)}
                  maxLength={BLUEPRINT_LIMITS.SHIFT_STAFF_MAX}
                  value={openedByInput}
                  onChange={(e) => {
                    if (!lockedEmployee) setOpenedByInput(e.target.value);
                  }}
                  placeholder="Owner / Cashier name"
                  className={`w-full rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 ${
                    lockedEmployee
                      ? 'bg-slate-100 dark:bg-slate-800/70 font-semibold'
                      : 'bg-slate-50 dark:bg-slate-950'
                  }`}
                />
                {!lockedEmployee && (
                  <datalist id="shift-staff-options">
                    <option value="Owner / Counter" />
                    {activeEmployees.map((emp) => (
                      <option key={emp.id} value={emp.name} />
                    ))}
                  </datalist>
                )}
              </div>

              <div className="md:col-span-4">
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Shift Note (Optional)
                </label>
                <input
                  type="text"
                  maxLength={BLUEPRINT_LIMITS.SHIFT_NOTE_MAX}
                  value={openShiftNote}
                  onChange={(e) => setOpenShiftNote(e.target.value)}
                  placeholder="Morning counter float, coins verified..."
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                />
              </div>

              <div className="md:col-span-2">
                <button
                  type="submit"
                  disabled={shiftBusy}
                  className="w-full inline-flex items-center justify-center gap-2 rounded-lg brand-bg px-4 py-2 text-sm font-semibold text-white whitespace-nowrap disabled:opacity-60 cursor-pointer"
                >
                  <Unlock className="w-4 h-4" />
                  <span>{shiftBusy ? 'Opening...' : 'Open Shift'}</span>
                </button>
              </div>
            </form>
          ) : (
            <div className="space-y-4">
              {/* Live Drawer Formula Breakdown */}
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
                <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3">
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">Opening Cash</div>
                  <div className="mt-1 text-sm font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                    {formatMoney(openShift.openingCash, store.currency)}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3">
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">+ Cash Sales</div>
                  <div className="mt-1 text-sm font-bold font-mono tabular-nums text-emerald-700 dark:text-emerald-400">
                    {formatMoney(liveShiftTotals.cashSalesTotal, store.currency)}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3">
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">+ Cash Wasooli</div>
                  <div className="mt-1 text-sm font-bold font-mono tabular-nums text-emerald-700 dark:text-emerald-400">
                    {formatMoney(liveShiftTotals.cashRecoveriesTotal, store.currency)}
                  </div>
                </div>
                {liveShiftTotals.cashExchangeInTotal > 0 && (
                  <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3">
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">+ Exchange Cash</div>
                    <div className="mt-1 text-sm font-bold font-mono tabular-nums text-emerald-700 dark:text-emerald-400">
                      {formatMoney(liveShiftTotals.cashExchangeInTotal, store.currency)}
                    </div>
                  </div>
                )}
                <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3">
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">+ Cash In</div>
                  <div className="mt-1 text-sm font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                    {formatMoney(openShift.cashInAdjustments ?? 0, store.currency)}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3">
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">- Cash Expenses</div>
                  <div className="mt-1 text-sm font-bold font-mono tabular-nums text-red-600 dark:text-red-400">
                    {formatMoney(liveShiftTotals.cashExpensesTotal, store.currency)}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3">
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">- Cash Suppliers</div>
                  <div className="mt-1 text-sm font-bold font-mono tabular-nums text-red-600 dark:text-red-400">
                    {formatMoney(liveShiftTotals.cashSupplierPaidTotal, store.currency)}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3">
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">- Cash Returns</div>
                  <div className="mt-1 text-sm font-bold font-mono tabular-nums text-red-600 dark:text-red-400">
                    {formatMoney(liveShiftTotals.cashReturnsTotal, store.currency)}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3">
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">- Cash Drops</div>
                  <div className="mt-1 text-sm font-bold font-mono tabular-nums text-amber-600 dark:text-amber-400">
                    {formatMoney(openShift.cashOutAdjustments ?? 0, store.currency)}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 p-3">
                  <div className="text-[11px] font-medium text-slate-600 dark:text-slate-300">
                    Expected Drawer
                  </div>
                  <div className="mt-1 text-sm font-bold font-mono tabular-nums brand-text">
                    {formatMoney(liveShiftTotals.expectedClosingCash, store.currency)}
                  </div>
                </div>
              </div>

              <div className="text-xs text-slate-500 dark:text-slate-400 flex flex-wrap items-center gap-x-4 gap-y-1">
                <span>
                  Shift Date: <strong className="font-mono text-slate-700 dark:text-slate-200">{openShift.dateKey}</strong>
                </span>
                <span>
                  Opened: <strong className="text-slate-700 dark:text-slate-200">{formatDateTime(openShift.openedAt)}</strong> by{' '}
                  <strong className="text-slate-700 dark:text-slate-200">{openShift.openedBy}</strong>
                </span>
                {openShift.notes && (
                  <span className="truncate">Notes: {openShift.notes}</span>
                )}
              </div>

              {/* Cash In / Cash Drop Adjustment Form */}
              {adjMode && (
                <form
                  onSubmit={(e) => void handleSaveCashAdjustment(e)}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 p-4 grid grid-cols-1 sm:grid-cols-12 gap-3 items-end"
                >
                  <div className="sm:col-span-3">
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      {adjMode === 'in' ? 'Cash Added to Drawer' : 'Cash Drop / Safe Removal'} ({store.currency})
                    </label>
                    <input
                      type="number"
                      min="0.01"
                      step="0.01"
                      required
                      value={adjAmount}
                      onChange={(e) => setAdjAmount(e.target.value)}
                      placeholder="0.00"
                      className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm font-mono tabular-nums text-slate-900 dark:text-slate-100"
                    />
                  </div>
                  <div className="sm:col-span-6">
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Reason / Note
                    </label>
                    <input
                      type="text"
                      maxLength={80}
                      value={adjNote}
                      onChange={(e) => setAdjNote(e.target.value)}
                      placeholder={adjMode === 'in' ? 'Extra change added' : 'Moved cash to owner safe'}
                      className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                    />
                  </div>
                  <div className="sm:col-span-3 flex items-center gap-2">
                    <button
                      type="submit"
                      disabled={shiftBusy}
                      className="flex-1 rounded-lg brand-bg px-3 py-2 text-xs font-semibold text-white whitespace-nowrap disabled:opacity-60 cursor-pointer"
                    >
                      {shiftBusy ? 'Saving...' : adjMode === 'in' ? 'Add Cash' : 'Record Drop'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setAdjMode(null)}
                      className="rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2 text-xs font-medium text-slate-600 dark:text-slate-300 cursor-pointer"
                    >
                      Cancel
                    </button>
                  </div>
                </form>
              )}

              {/* Close Shift Reconciliation Form */}
              {closePanelOpen && (
                <div className="rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 p-4 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                        Close & Reconcile Cash Drawer
                      </h3>
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        Count physical cash in drawer and compare against expected{' '}
                        <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                          {formatMoney(liveShiftTotals.expectedClosingCash, store.currency)}
                        </span>
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        setActualClosingInput(String(liveShiftTotals.expectedClosingCash))
                      }
                      className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap cursor-pointer"
                    >
                      Fill Exact Expected
                    </button>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-12 gap-3">
                    <div className="sm:col-span-3">
                      <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                        Actual Counted Cash ({store.currency})
                      </label>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={actualClosingInput}
                        onChange={(e) => setActualClosingInput(e.target.value)}
                        className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm font-mono tabular-nums text-slate-900 dark:text-slate-100"
                      />
                    </div>

                    <div className="sm:col-span-3">
                      <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                        Closed By
                      </label>
                      <input
                        type="text"
                        list={lockedEmployee ? undefined : 'shift-staff-options'}
                        readOnly={Boolean(lockedEmployee)}
                        maxLength={BLUEPRINT_LIMITS.SHIFT_STAFF_MAX}
                        value={closedByInput}
                        onChange={(e) => {
                          if (!lockedEmployee) setClosedByInput(e.target.value);
                        }}
                        className={`w-full rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2 text-sm text-slate-900 dark:text-slate-100 ${
                          lockedEmployee
                            ? 'bg-slate-100 dark:bg-slate-800/70 font-semibold'
                            : 'bg-white dark:bg-slate-900'
                        }`}
                      />
                    </div>

                    <div className="sm:col-span-3">
                      <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                        Drawer Difference
                      </label>
                      <div
                        className={`rounded-lg border px-3 py-2 text-sm font-mono font-bold tabular-nums ${
                          Math.abs(liveClosingDifference) < 0.01
                            ? 'border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30 text-emerald-700 dark:text-emerald-400'
                            : liveClosingDifference > 0
                            ? 'border-sky-200 dark:border-sky-800 bg-sky-50 dark:bg-sky-950/30 text-sky-700 dark:text-sky-400'
                            : 'border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-950/30 text-red-700 dark:text-red-400'
                        }`}
                      >
                        {Math.abs(liveClosingDifference) < 0.01
                          ? 'Exact Match (0.00)'
                          : `${liveClosingDifference > 0 ? '+' : ''}${formatMoney(
                              liveClosingDifference,
                              store.currency
                            )} ${liveClosingDifference > 0 ? 'Excess' : 'Short'}`}
                      </div>
                    </div>

                    <div className="sm:col-span-3">
                      <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                        Closing Notes
                      </label>
                      <input
                        type="text"
                        maxLength={BLUEPRINT_LIMITS.SHIFT_NOTE_MAX}
                        value={closeNoteInput}
                        onChange={(e) => setCloseNoteInput(e.target.value)}
                        placeholder="Optional handover remarks"
                        className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                      />
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <button
                      type="button"
                      disabled={shiftBusy}
                      onClick={() => void handleCloseShift(false)}
                      className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-4 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap disabled:opacity-60 cursor-pointer"
                    >
                      Close Shift Only
                    </button>
                    <button
                      type="button"
                      disabled={shiftBusy}
                      onClick={() => void handleCloseShift(true)}
                      className="inline-flex items-center gap-1.5 rounded-lg brand-bg px-4 py-2 text-xs font-semibold text-white whitespace-nowrap disabled:opacity-60 cursor-pointer"
                    >
                      <Printer className="w-3.5 h-3.5" />
                      <span>{shiftBusy ? 'Closing...' : 'Close Shift & Print Slip'}</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Recent Closed Shifts History */}
          {closedShifts.length > 0 && (
            <div className="pt-2 border-t border-slate-200 dark:border-slate-800">
              <div className="text-xs font-semibold text-slate-700 dark:text-slate-300 mb-2.5">
                Recent Shift Closings ({closedShifts.length})
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 bg-slate-50/70 dark:bg-slate-950/40">
                      <th className="py-2 px-3">Date</th>
                      <th className="py-2 px-3">Staff (Open → Close)</th>
                      <th className="py-2 px-3 text-right">Opening</th>
                      <th className="py-2 px-3 text-right">Cash Sales</th>
                      <th className="py-2 px-3 text-right">Cash Exp</th>
                      <th className="py-2 px-3 text-right">Expected</th>
                      <th className="py-2 px-3 text-right">Counted</th>
                      <th className="py-2 px-3 text-right">Diff</th>
                      <th className="py-2 px-3 text-right">Slip</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {closedShifts.slice(0, 10).map((s) => (
                      <tr key={s.id} className="hover:bg-slate-50/60 dark:hover:bg-slate-800/40">
                        <td className="py-2.5 px-3 font-mono whitespace-nowrap text-slate-700 dark:text-slate-300">
                          {s.dateKey}
                        </td>
                        <td className="py-2.5 px-3 text-slate-900 dark:text-slate-100">
                          {s.openedBy} → {s.closedBy || s.openedBy}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                          {formatMoney(s.openingCash, store.currency)}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums text-emerald-700 dark:text-emerald-400">
                          {formatMoney(s.cashSalesTotal, store.currency)}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums text-red-600 dark:text-red-400">
                          {formatMoney(s.cashExpensesTotal, store.currency)}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                          {formatMoney(s.expectedClosingCash, store.currency)}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                          {formatMoney(s.actualClosingCash, store.currency)}
                        </td>
                        <td
                          className={`py-2.5 px-3 text-right font-mono tabular-nums font-semibold whitespace-nowrap ${
                            Math.abs(s.difference) < 0.01
                              ? 'text-emerald-600 dark:text-emerald-400'
                              : s.difference > 0
                              ? 'text-sky-600 dark:text-sky-400'
                              : 'text-red-600 dark:text-red-400'
                          }`}
                        >
                          {Math.abs(s.difference) < 0.01
                            ? 'Exact'
                            : `${s.difference > 0 ? '+' : ''}${formatMoney(
                                s.difference,
                                store.currency
                              )}`}
                        </td>
                        <td className="py-2.5 px-3 text-right">
                          <button
                            type="button"
                            onClick={() => onPrintJob({ type: 'shift_report', shift: s })}
                            className="inline-flex items-center gap-1 rounded-md border border-slate-200 dark:border-slate-700 px-2 py-1 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap cursor-pointer"
                          >
                            <Printer className="w-3 h-3" />
                            <span>Slip</span>
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Section 2: Daily Expenses Ledger */}
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Daily Expenses Ledger
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Cash expenses paid from counter automatically deduct from the open cash drawer
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => exportExpensesCSV(store, filteredExpenses)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 whitespace-nowrap cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Export CSV</span>
            </button>
            <button
              type="button"
              onClick={() => (expFormOpen ? setExpFormOpen(false) : openAddExpense())}
              className="inline-flex items-center gap-1.5 rounded-lg brand-bg px-3.5 py-2 text-xs font-semibold text-white whitespace-nowrap cursor-pointer"
            >
              {expFormOpen ? <X className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
              <span>{expFormOpen ? 'Close Form' : 'Add Expense'}</span>
            </button>
          </div>
        </div>

        {/* Add / Edit Expense Form */}
        {expFormOpen && (
          <form
            onSubmit={(e) => void handleSaveExpense(e)}
            className="p-5 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-600 dark:text-slate-300">
                {editingExpense ? 'Edit Expense Entry' : 'New Daily Expense'}
              </h3>
            </div>

            {expError && (
              <div className="rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 px-3.5 py-2 text-xs text-red-700 dark:text-red-300">
                {expError}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Title / Description *
                </label>
                <input
                  type="text"
                  required
                  maxLength={BLUEPRINT_LIMITS.EXPENSE_TITLE_MAX}
                  value={expTitle}
                  onChange={(e) => setExpTitle(e.target.value)}
                  placeholder="e.g. Milk & Chai Supplies, Electricity Bill"
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Category *
                </label>
                <select
                  value={expCategory}
                  onChange={(e) => setExpCategory(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                >
                  {EXPENSE_CATEGORIES.map((cat) => (
                    <option key={cat} value={cat}>
                      {cat}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Amount ({store.currency}) *
                </label>
                <input
                  type="number"
                  min="0.01"
                  step="0.01"
                  required
                  value={expAmount}
                  onChange={(e) => setExpAmount(e.target.value)}
                  placeholder="0.00"
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm font-mono tabular-nums text-slate-900 dark:text-slate-100"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Paid From *
                </label>
                <select
                  value={expMethod}
                  onChange={(e) => setExpMethod(e.target.value as ExpensePaymentMethod)}
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                >
                  <option value="cash">Cash (Deduct from Drawer)</option>
                  <option value="bank_qr">Bank / EasyPaisa / QR</option>
                  <option value="card">Card</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Date *
                </label>
                <input
                  type="date"
                  required
                  value={expDateKey}
                  onChange={(e) => setExpDateKey(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm font-mono text-slate-900 dark:text-slate-100"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Paid To / Vendor
                </label>
                <input
                  type="text"
                  maxLength={BLUEPRINT_LIMITS.EXPENSE_PAID_TO_MAX}
                  value={expPaidTo}
                  onChange={(e) => setExpPaidTo(e.target.value)}
                  placeholder="Optional vendor or person"
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Staff Member
                </label>
                {lockedEmployee ? (
                  <div className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800/70 px-3 py-2 text-sm font-semibold text-slate-800 dark:text-slate-100">
                    {lockedEmployee.name} (Cashier)
                  </div>
                ) : (
                  <select
                    value={expEmployeeId}
                    onChange={(e) => setExpEmployeeId(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                  >
                    <option value="">Owner / Counter</option>
                    {activeEmployees.map((emp) => (
                      <option key={emp.id} value={emp.id}>
                        {emp.name} ({emp.role})
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Note
                </label>
                <input
                  type="text"
                  maxLength={BLUEPRINT_LIMITS.EXPENSE_NOTE_MAX}
                  value={expNote}
                  onChange={(e) => setExpNote(e.target.value)}
                  placeholder="Optional note or bill #"
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  resetExpenseForm();
                  setExpFormOpen(false);
                }}
                className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-4 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={expBusy}
                className="inline-flex items-center gap-1.5 rounded-lg brand-bg px-4 py-2 text-xs font-semibold text-white whitespace-nowrap disabled:opacity-60 cursor-pointer"
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                <span>{expBusy ? 'Saving...' : editingExpense ? 'Update Expense' : 'Save Expense'}</span>
              </button>
            </div>
          </form>
        )}

        {/* Filters */}
        <div className="px-5 py-3.5 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2 flex-1 min-w-[240px]">
            <div className="relative flex-1 min-w-[180px] max-w-xs">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="search"
                value={expSearch}
                onChange={(e) => setExpSearch(e.target.value)}
                placeholder="Search expense, vendor, staff..."
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 pl-8 pr-3 py-1.5 text-xs text-slate-900 dark:text-slate-100"
              />
            </div>

            <div className="flex items-center gap-1 rounded-lg bg-slate-100 dark:bg-slate-800 p-1">
              {(
                [
                  { id: 'today', label: 'Today' },
                  { id: '7d', label: '7 Days' },
                  { id: 'month', label: 'This Month' },
                  { id: 'all', label: 'All' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setExpDateRange(tab.id)}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md whitespace-nowrap cursor-pointer ${
                    expDateRange === tab.id
                      ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-slate-100 shadow-xs'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <select
              value={expCategoryFilter}
              onChange={(e) => setExpCategoryFilter(e.target.value)}
              className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100"
            >
              <option value="all">All Categories</option>
              {EXPENSE_CATEGORIES.map((cat) => (
                <option key={cat} value={cat}>
                  {cat}
                </option>
              ))}
            </select>
          </div>

          <div className="text-xs text-slate-600 dark:text-slate-300 font-mono tabular-nums">
            Showing {filteredExpenses.length} · Total{' '}
            <strong className="text-red-600 dark:text-red-400">
              {formatMoney(filteredExpensesTotal, store.currency)}
            </strong>
          </div>
        </div>

        {/* Expense Table */}
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-500 dark:text-slate-400 bg-slate-50/70 dark:bg-slate-950/40">
                <th className="py-2.5 px-4">Date</th>
                <th className="py-2.5 px-4">Expense</th>
                <th className="py-2.5 px-4">Category</th>
                <th className="py-2.5 px-4">Paid From</th>
                <th className="py-2.5 px-4">Paid To / Staff</th>
                <th className="py-2.5 px-4 text-right">Amount</th>
                <th className="py-2.5 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {filteredExpenses.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-10 px-4 text-center text-slate-500 dark:text-slate-400">
                    No expenses recorded for this filter.
                  </td>
                </tr>
              ) : (
                filteredExpenses.map((exp) => (
                  <tr key={exp.id} className="hover:bg-slate-50/60 dark:hover:bg-slate-800/40">
                    <td className="py-2.5 px-4 font-mono whitespace-nowrap text-slate-600 dark:text-slate-400">
                      {exp.dateKey}
                    </td>
                    <td className="py-2.5 px-4">
                      <div className="font-semibold text-slate-900 dark:text-slate-100">
                        {exp.title}
                      </div>
                      {exp.note && (
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate max-w-xs">
                          {exp.note}
                        </div>
                      )}
                    </td>
                    <td className="py-2.5 px-4 text-slate-700 dark:text-slate-300">
                      {exp.category}
                    </td>
                    <td className="py-2.5 px-4 uppercase font-medium text-slate-600 dark:text-slate-300 whitespace-nowrap">
                      {exp.paymentMethod === 'bank_qr' ? 'Bank / QR' : exp.paymentMethod}
                    </td>
                    <td className="py-2.5 px-4 text-slate-600 dark:text-slate-300">
                      {[exp.paidTo, exp.employeeName].filter(Boolean).join(' · ') || '—'}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums font-semibold text-red-600 dark:text-red-400 whitespace-nowrap">
                      {formatMoney(exp.amount, store.currency)}
                    </td>
                    <td className="py-2.5 px-4 text-right whitespace-nowrap">
                      {confirmDeleteExpId === exp.id ? (
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={deletingExpId === exp.id}
                            onClick={() => void handleDeleteExpense(exp.id)}
                            className="rounded-md bg-red-600 hover:bg-red-700 px-2 py-1 text-[11px] font-semibold text-white cursor-pointer"
                          >
                            {deletingExpId === exp.id ? '...' : 'Confirm'}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteExpId(null)}
                            className="rounded-md border border-slate-200 dark:border-slate-700 px-2 py-1 text-[11px] text-slate-600 dark:text-slate-300 cursor-pointer"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => openEditExpense(exp)}
                            className="rounded-md p-1.5 text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                            title="Edit expense"
                            aria-label="Edit expense"
                          >
                            <Edit3 className="w-3.5 h-3.5" />
                          </button>
                          {allowDeleteExpense && (
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteExpId(exp.id)}
                              className="rounded-md p-1.5 text-slate-500 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 cursor-pointer"
                              title="Delete expense"
                              aria-label="Delete expense"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
};
