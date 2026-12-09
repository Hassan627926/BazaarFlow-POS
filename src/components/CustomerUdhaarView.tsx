import React, { useEffect, useMemo, useState } from 'react';
import {
  Banknote,
  BookOpen,
  CreditCard,
  Download,
  Edit3,
  Loader2,
  MessageCircle,
  Plus,
  Printer,
  QrCode,
  Search,
  UserPlus,
  X,
} from 'lucide-react';
import { doc, serverTimestamp, writeBatch } from 'firebase/firestore';
import { commitFirestoreWrite, db, handleFirestoreError, OperationType } from '../firebase';
import {
  BLUEPRINT_LIMITS,
  type Customer,
  type CustomerLedgerEntry,
  type Employee,
  type ExpensePaymentMethod,
  type LockedEmployeeInfo,
  type PrintJob,
  type StoreConfig,
} from '../types';
import {
  exportUdhaarCSV,
  formatDateTime,
  formatMoney,
  generateSafeId,
  getTodayDateKey,
} from '../utils/posHelpers';
import {
  fetchCustomerKhataHistory,
  mergeCreatedAtRecords,
  resolveStoreQueryScope,
  type StoreQueryScope,
} from '../utils/firestoreQueries';
import { useBackHandler } from '../hooks/useBackNavigation';

interface CustomerUdhaarViewProps {
  store: StoreConfig;
  customers: Customer[];
  customerLedger: CustomerLedgerEntry[];
  employees: Employee[];
  ownerId: string;
  queryScope?: StoreQueryScope;
  lockedEmployee?: LockedEmployeeInfo | null;
  onPrintJob: (job: PrintJob) => void;
}

function normalizePhoneDigits(raw: string): string {
  return raw.replace(/\D/g, '').slice(0, 24);
}

function formatWhatsAppDigits(raw: string, currency: string): string {
  let digits = raw.replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (currency.toUpperCase() === 'PKR' && digits.length === 11 && digits.startsWith('03')) {
    digits = `92${digits.slice(1)}`;
  }
  return digits;
}

export const CustomerUdhaarView: React.FC<CustomerUdhaarViewProps> = ({
  store,
  customers,
  customerLedger,
  employees,
  ownerId,
  queryScope,
  lockedEmployee = null,
  onPrintJob,
}) => {
  const todayKey = getTodayDateKey();
  const effectiveScope = useMemo(
    () => queryScope ?? resolveStoreQueryScope({ storeId: store.id, ownerId }),
    [queryScope, store.id, ownerId]
  );
  const activeEmployees = useMemo(() => employees.filter((e) => e.active), [employees]);

  const [search, setSearch] = useState('');
  const [balanceFilter, setBalanceFilter] = useState<'all' | 'pending' | 'settled'>('all');
  const [sortBy, setSortBy] = useState<'balance_desc' | 'recent' | 'name'>('balance_desc');

  // Add / Edit Customer Modal
  const [custModalOpen, setCustModalOpen] = useState(false);
  const [editingCustomer, setEditingCustomer] = useState<Customer | null>(null);
  const [custName, setCustName] = useState('');
  const [custPhone, setCustPhone] = useState('');
  const [custAddress, setCustAddress] = useState('');
  const [custLimitInput, setCustLimitInput] = useState('0');
  const [custOpeningInput, setCustOpeningInput] = useState('0');
  const [custNotes, setCustNotes] = useState('');
  const [custBusy, setCustBusy] = useState(false);
  const [custError, setCustError] = useState<string | null>(null);

  // Receive Payment (Wasooli) Modal
  const [payCustomer, setPayCustomer] = useState<Customer | null>(null);
  const [payAmountInput, setPayAmountInput] = useState('');
  const [payMethod, setPayMethod] = useState<ExpensePaymentMethod>('cash');
  const [payDateKey, setPayDateKey] = useState(todayKey);
  const [payEmployeeId, setPayEmployeeId] = useState('');
  const [payNote, setPayNote] = useState('');
  const [payBusy, setPayBusy] = useState(false);
  const [payError, setPayError] = useState<string | null>(null);

  // Customer Khata / Ledger Modal + Optional Manual Charge
  const [ledgerCustomerId, setLedgerCustomerId] = useState<string | null>(null);
  const [remoteCustomerLedger, setRemoteCustomerLedger] = useState<CustomerLedgerEntry[]>([]);
  const [remoteLedgerLoading, setRemoteLedgerLoading] = useState(false);
  const [chargeOpen, setChargeOpen] = useState(false);
  const [chargeAmountInput, setChargeAmountInput] = useState('');
  const [chargeDateKey, setChargeDateKey] = useState(todayKey);
  const [chargeNote, setChargeNote] = useState('');
  const [chargeBusy, setChargeBusy] = useState(false);
  const [chargeError, setChargeError] = useState<string | null>(null);

  useBackHandler(custModalOpen, () => setCustModalOpen(false), 84);
  useBackHandler(payCustomer !== null, () => setPayCustomer(null), 85);
  useBackHandler(ledgerCustomerId !== null, () => {
    setLedgerCustomerId(null);
    setChargeOpen(false);
  }, 83);

  useEffect(() => {
    if (!ledgerCustomerId) {
      setRemoteCustomerLedger([]);
      setRemoteLedgerLoading(false);
      return;
    }
    let cancelled = false;
    setRemoteLedgerLoading(true);
    void fetchCustomerKhataHistory({
      storeId: store.id,
      scope: effectiveScope,
      customerId: ledgerCustomerId,
    })
      .then((entries) => {
        if (!cancelled) setRemoteCustomerLedger(entries);
      })
      .catch(() => {
        if (!cancelled) setRemoteCustomerLedger([]);
      })
      .finally(() => {
        if (!cancelled) setRemoteLedgerLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [ledgerCustomerId, store.id, effectiveScope]);

  const ledgerCustomer = useMemo(
    () => customers.find((c) => c.id === ledgerCustomerId) ?? null,
    [customers, ledgerCustomerId]
  );

  // ── KPI Summary Metrics ────────────────────────────────────────────────────
  const summary = useMemo(() => {
    let totalReceivable = 0;
    let pendingAccounts = 0;
    for (const c of customers) {
      const bal = Number(c.creditBalance ?? 0);
      if (bal > 0.009) {
        totalReceivable += bal;
        pendingAccounts += 1;
      }
    }

    let todayNewUdhaar = 0;
    let todayRecovery = 0;
    let todayCashRecovery = 0;
    for (const entry of customerLedger) {
      if (entry.dateKey !== todayKey) continue;
      if (entry.type === 'credit_sale' || entry.type === 'opening_balance') {
        todayNewUdhaar += entry.amount;
      } else if (entry.type === 'payment') {
        todayRecovery += entry.amount;
        if (entry.paymentMethod === 'cash') {
          todayCashRecovery += entry.amount;
        }
      }
    }

    return {
      totalReceivable: Number(totalReceivable.toFixed(2)),
      pendingAccounts,
      totalCustomers: customers.length,
      todayNewUdhaar: Number(todayNewUdhaar.toFixed(2)),
      todayRecovery: Number(todayRecovery.toFixed(2)),
      todayCashRecovery: Number(todayCashRecovery.toFixed(2)),
    };
  }, [customers, customerLedger, todayKey]);

  const filteredCustomers = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = customers.filter((c) => {
      const bal = Number(c.creditBalance ?? 0);
      if (balanceFilter === 'pending' && bal <= 0.009) return false;
      if (balanceFilter === 'settled' && bal > 0.009) return false;
      if (!q) return true;
      return (
        c.name.toLowerCase().includes(q) ||
        c.phone.toLowerCase().includes(q) ||
        c.phoneDigits.includes(q) ||
        (c.address ?? '').toLowerCase().includes(q)
      );
    });

    list.sort((a, b) => {
      if (sortBy === 'balance_desc') {
        const diff = Number(b.creditBalance ?? 0) - Number(a.creditBalance ?? 0);
        if (Math.abs(diff) > 0.009) return diff;
        return a.name.localeCompare(b.name);
      }
      if (sortBy === 'recent') {
        const tA = a.updatedAt?.toMillis?.() ?? a.createdAt?.toMillis?.() ?? 0;
        const tB = b.updatedAt?.toMillis?.() ?? b.createdAt?.toMillis?.() ?? 0;
        return tB - tA;
      }
      return a.name.localeCompare(b.name);
    });
    return list;
  }, [customers, search, balanceFilter, sortBy]);

  const selectedCustomerLedger = useMemo(() => {
    if (!ledgerCustomer) return [];
    const liveMatching = customerLedger.filter((e) => e.customerId === ledgerCustomer.id);
    return mergeCreatedAtRecords(remoteCustomerLedger, liveMatching).sort((a, b) => {
      const tA = a.createdAt?.toMillis?.() ?? 0;
      const tB = b.createdAt?.toMillis?.() ?? 0;
      if (tB !== tA) return tB - tA;
      return b.dateKey.localeCompare(a.dateKey);
    });
  }, [customerLedger, remoteCustomerLedger, ledgerCustomer]);

  // ── Add / Edit Customer Handlers ───────────────────────────────────────────
  const openAddCustomerModal = () => {
    setEditingCustomer(null);
    setCustName('');
    setCustPhone('');
    setCustAddress('');
    setCustLimitInput('0');
    setCustOpeningInput('0');
    setCustNotes('');
    setCustError(null);
    setCustModalOpen(true);
  };

  const openEditCustomerModal = (c: Customer) => {
    setEditingCustomer(c);
    setCustName(c.name);
    setCustPhone(c.phone);
    setCustAddress(c.address ?? '');
    setCustLimitInput(String(c.creditLimit ?? 0));
    setCustOpeningInput('0');
    setCustNotes(c.notes ?? '');
    setCustError(null);
    setCustModalOpen(true);
  };

  const handleSaveCustomer = async (e: React.FormEvent) => {
    e.preventDefault();
    setCustError(null);

    const cleanName = custName.trim().slice(0, BLUEPRINT_LIMITS.CUSTOMER_NAME_MAX);
    const cleanPhone = custPhone.trim().slice(0, BLUEPRINT_LIMITS.PHONE_MAX);
    const cleanDigits = normalizePhoneDigits(cleanPhone);
    const cleanAddress = custAddress.trim().slice(0, BLUEPRINT_LIMITS.CUSTOMER_ADDRESS_MAX);
    const cleanNotes = custNotes.trim().slice(0, BLUEPRINT_LIMITS.LEDGER_NOTE_MAX);
    const parsedLimit = Number(custLimitInput);
    const creditLimit =
      Number.isFinite(parsedLimit) && parsedLimit >= 0 ? Number(parsedLimit.toFixed(2)) : 0;

    if (!cleanName) {
      setCustError('Customer name is required.');
      return;
    }
    if (cleanDigits.length < 4) {
      setCustError('Enter a valid phone number (at least 4 digits).');
      return;
    }

    setCustBusy(true);
    try {
      if (editingCustomer) {
        const path = `stores/${store.id}/customers/${editingCustomer.id}`;
        const batch = writeBatch(db);
        batch.update(doc(db, 'stores', store.id, 'customers', editingCustomer.id), {
          name: cleanName,
          phone: cleanPhone,
          address: cleanAddress,
          creditLimit,
          notes: cleanNotes,
          updatedAt: serverTimestamp(),
        });
        await commitFirestoreWrite(() => batch.commit());
        setCustModalOpen(false);
        return;
      }

      const duplicate = customers.find((c) => c.phoneDigits === cleanDigits);
      if (duplicate) {
        setCustError(`A customer account already exists for this phone (${duplicate.name}).`);
        setCustBusy(false);
        return;
      }

      const parsedOpening = Number(custOpeningInput);
      const openingBalance =
        Number.isFinite(parsedOpening) && parsedOpening > 0
          ? Number(parsedOpening.toFixed(2))
          : 0;

      const custId = `cust_${cleanDigits}`;
      const custPath = `stores/${store.id}/customers/${custId}`;
      const batch = writeBatch(db);

      batch.set(doc(db, 'stores', store.id, 'customers', custId), {
        ownerId,
        storeId: store.id,
        name: cleanName,
        phone: cleanPhone,
        phoneDigits: cleanDigits,
        address: cleanAddress,
        orderCount: 0,
        creditBalance: openingBalance,
        totalCreditIssued: openingBalance,
        totalCreditPaid: 0,
        creditLimit,
        notes: cleanNotes,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      if (openingBalance > 0) {
        const entryId = generateSafeId('ldg');
        batch.set(doc(db, 'stores', store.id, 'customerLedger', entryId), {
          ownerId,
          storeId: store.id,
          customerId: custId,
          customerName: cleanName,
          customerPhone: cleanPhone,
          dateKey: todayKey,
          type: 'opening_balance',
          amount: openingBalance,
          balanceAfter: openingBalance,
          note: cleanNotes || 'Previous Khata / Opening Udhaar Balance',
          createdAt: serverTimestamp(),
        });
      }

      await commitFirestoreWrite(() => batch.commit());
      setCustModalOpen(false);
    } catch (err) {
      handleFirestoreError(
        err,
        editingCustomer ? OperationType.UPDATE : OperationType.CREATE,
        `stores/${store.id}/customers`
      );
    } finally {
      setCustBusy(false);
    }
  };

  // ── Receive Payment (Wasooli) Handlers ─────────────────────────────────────
  const openWasooliModal = (customer: Customer) => {
    const bal = Number(customer.creditBalance ?? 0);
    setPayCustomer(customer);
    setPayAmountInput(bal > 0 ? String(bal) : '');
    setPayMethod('cash');
    setPayDateKey(todayKey);
    setPayEmployeeId(lockedEmployee?.id ?? '');
    setPayNote('');
    setPayError(null);
  };

  const parsedPayAmount = useMemo(() => {
    const n = Number(payAmountInput);
    return Number.isFinite(n) && n > 0 ? Number(n.toFixed(2)) : 0;
  }, [payAmountInput]);

  const handleSaveWasooli = async (printAfter: boolean) => {
    if (!payCustomer) return;
    setPayError(null);
    const currentBalance = Number((payCustomer.creditBalance ?? 0).toFixed(2));
    if (currentBalance <= 0) {
      setPayError('This customer has no pending Udhaar balance.');
      return;
    }
    if (parsedPayAmount <= 0) {
      setPayError('Enter a payment amount greater than 0.');
      return;
    }
    if (parsedPayAmount > Number((currentBalance + 0.01).toFixed(2))) {
      setPayError(
        `Payment cannot exceed pending Udhaar (${formatMoney(currentBalance, store.currency)}).`
      );
      return;
    }
    if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(payDateKey)) {
      setPayError('Select a valid payment date.');
      return;
    }

    const safePaid = Math.min(currentBalance, parsedPayAmount);
    const nextBalance = Math.max(0, Number((currentBalance - safePaid).toFixed(2)));
    const nextTotalPaid = Number(((payCustomer.totalCreditPaid ?? 0) + safePaid).toFixed(2));
    const selectedEmp = lockedEmployee
      ? lockedEmployee
      : activeEmployees.find((e) => e.id === payEmployeeId) ?? null;
    const cleanNote = (payNote.trim() || 'Udhaar payment received (Wasooli)').slice(
      0,
      BLUEPRINT_LIMITS.LEDGER_NOTE_MAX
    );
    const entryId = generateSafeId('ldg');
    const path = `stores/${store.id}/customerLedger/${entryId}`;

    setPayBusy(true);
    try {
      const batch = writeBatch(db);
      batch.update(doc(db, 'stores', store.id, 'customers', payCustomer.id), {
        creditBalance: nextBalance,
        totalCreditPaid: nextTotalPaid,
        updatedAt: serverTimestamp(),
      });

      const entryData = {
        ownerId,
        storeId: store.id,
        customerId: payCustomer.id,
        customerName: payCustomer.name,
        customerPhone: payCustomer.phone,
        dateKey: payDateKey,
        type: 'payment' as const,
        amount: safePaid,
        balanceAfter: nextBalance,
        paymentMethod: payMethod,
        note: cleanNote,
        ...(selectedEmp
          ? {
              employeeId: selectedEmp.id,
              employeeName: selectedEmp.name.slice(0, BLUEPRINT_LIMITS.EMPLOYEE_NAME_MAX),
            }
          : {}),
      };

      batch.set(doc(db, 'stores', store.id, 'customerLedger', entryId), {
        ...entryData,
        createdAt: serverTimestamp(),
      });

      await commitFirestoreWrite(() => batch.commit());

      const targetCustomer: Customer = {
        ...payCustomer,
        creditBalance: nextBalance,
        totalCreditPaid: nextTotalPaid,
      };
      setPayCustomer(null);

      if (printAfter) {
        onPrintJob({
          type: 'udhaar_slip',
          customer: targetCustomer,
          entry: {
            id: entryId,
            ...entryData,
            createdAt: null,
          },
        });
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, path);
    } finally {
      setPayBusy(false);
    }
  };

  // ── Manual Udhaar Charge inside Ledger Modal ───────────────────────────────
  const handleAddManualCharge = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ledgerCustomer) return;
    setChargeError(null);

    const amt = Number(chargeAmountInput);
    if (!Number.isFinite(amt) || amt <= 0) {
      setChargeError('Enter a charge amount greater than 0.');
      return;
    }
    if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(chargeDateKey)) {
      setChargeError('Select a valid date.');
      return;
    }
    const safeAmt = Number(amt.toFixed(2));
    const currentBal = Number((ledgerCustomer.creditBalance ?? 0).toFixed(2));
    const nextBal = Number((currentBal + safeAmt).toFixed(2));
    const nextIssued = Number(((ledgerCustomer.totalCreditIssued ?? 0) + safeAmt).toFixed(2));
    const cleanNote = (chargeNote.trim() || 'Manual Udhaar charge').slice(
      0,
      BLUEPRINT_LIMITS.LEDGER_NOTE_MAX
    );
    const entryId = generateSafeId('ldg');
    const path = `stores/${store.id}/customerLedger/${entryId}`;

    setChargeBusy(true);
    try {
      const batch = writeBatch(db);
      batch.update(doc(db, 'stores', store.id, 'customers', ledgerCustomer.id), {
        creditBalance: nextBal,
        totalCreditIssued: nextIssued,
        updatedAt: serverTimestamp(),
      });
      batch.set(doc(db, 'stores', store.id, 'customerLedger', entryId), {
        ownerId,
        storeId: store.id,
        customerId: ledgerCustomer.id,
        customerName: ledgerCustomer.name,
        customerPhone: ledgerCustomer.phone,
        dateKey: chargeDateKey,
        type: 'opening_balance',
        amount: safeAmt,
        balanceAfter: nextBal,
        note: cleanNote,
        createdAt: serverTimestamp(),
      });
      await commitFirestoreWrite(() => batch.commit());
      setChargeOpen(false);
      setChargeAmountInput('');
      setChargeNote('');
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, path);
    } finally {
      setChargeBusy(false);
    }
  };

  const buildReminderUrl = (customer: Customer) => {
    const waDigits = formatWhatsAppDigits(customer.phone, store.currency);
    const bal = formatMoney(customer.creditBalance ?? 0, store.currency);
    const msg = `Assalam-o-Alaikum ${customer.name},\n\nFriendly reminder from *${store.name}*.\nYour pending Udhaar / Credit balance is *${bal}*.\n\nKindly clear it at your earliest convenience. Thank you!`;
    return `https://wa.me/${waDigits}?text=${encodeURIComponent(msg)}`;
  };

  return (
    <div className="space-y-6">
      {/* 4-Card Summary Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">Total Market Udhaar</div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-amber-700 dark:text-amber-400">
            {formatMoney(summary.totalReceivable, store.currency)}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            Total receivable across accounts
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">Pending Accounts</div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
            {summary.pendingAccounts}
            <span className="text-sm font-normal text-slate-400"> / {summary.totalCustomers}</span>
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Customers with unpaid balance
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">Today&apos;s New Udhaar</div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
            {formatMoney(summary.todayNewUdhaar, store.currency)}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Issued today ({todayKey})
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">
            Today&apos;s Wasooli (Recovery)
          </div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-emerald-700 dark:text-emerald-400">
            {formatMoney(summary.todayRecovery, store.currency)}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            Cash to Drawer: {formatMoney(summary.todayCashRecovery, store.currency)}
          </div>
        </div>
      </div>

      {/* Customer Directory & Khata Table */}
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              Customer Udhaar &amp; Khata Ledger
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Track customer credit balances, record Wasooli payments (syncs cash with drawer), and send WhatsApp reminders
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => exportUdhaarCSV(store, filteredCustomers)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Export CSV</span>
            </button>
            <button
              type="button"
              onClick={openAddCustomerModal}
              className="inline-flex items-center gap-1.5 rounded-lg brand-bg px-3.5 py-1.5 text-xs font-semibold text-white whitespace-nowrap cursor-pointer"
            >
              <UserPlus className="w-3.5 h-3.5" />
              <span>Add Customer / Khata</span>
            </button>
          </div>
        </div>

        {/* Filters */}
        <div className="p-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3 bg-slate-50/70 dark:bg-slate-950/30">
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1 p-1 rounded-lg bg-slate-100 dark:bg-slate-800">
              {(
                [
                  { id: 'all', label: 'All Customers' },
                  { id: 'pending', label: 'Udhaar Pending' },
                  { id: 'settled', label: 'Clear / Settled' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setBalanceFilter(tab.id)}
                  className={`px-3 py-1 text-xs font-medium rounded-md whitespace-nowrap cursor-pointer ${
                    balanceFilter === tab.id
                      ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-slate-100 shadow-xs'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as 'balance_desc' | 'recent' | 'name')}
              className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs text-slate-800 dark:text-slate-200"
            >
              <option value="balance_desc">Sort: Highest Udhaar</option>
              <option value="recent">Sort: Recent Activity</option>
              <option value="name">Sort: Name (A–Z)</option>
            </select>
          </div>

          <div className="relative w-full sm:w-64">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search name, phone, address..."
              className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 pl-8 pr-3 py-1.5 text-xs text-slate-900 dark:text-slate-100"
            />
          </div>
        </div>

        {/* Table */}
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400 bg-slate-50/80 dark:bg-slate-950/40">
                <th className="py-3 px-4">Customer</th>
                <th className="py-3 px-4">Phone</th>
                <th className="py-3 px-4 text-right">Orders</th>
                <th className="py-3 px-4 text-right">Total Udhaar</th>
                <th className="py-3 px-4 text-right">Total Paid</th>
                <th className="py-3 px-4 text-right">Pending Balance</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
              {filteredCustomers.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-10 text-center text-sm text-slate-500 dark:text-slate-400">
                    {customers.length === 0
                      ? 'No customers yet. Create an Udhaar bill in POS Billing or click "Add Customer / Khata" above.'
                      : 'No customer matches this filter.'}
                  </td>
                </tr>
              ) : (
                filteredCustomers.map((cust) => {
                  const balance = Number(cust.creditBalance ?? 0);
                  const limit = Number(cust.creditLimit ?? 0);
                  const overLimit = limit > 0 && balance > limit;
                  return (
                    <tr
                      key={cust.id}
                      className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                    >
                      <td className="py-3 px-4">
                        <div className="font-semibold text-slate-900 dark:text-slate-100">
                          {cust.name}
                        </div>
                        {(cust.address || cust.notes) && (
                          <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate max-w-[240px]">
                            {cust.address || cust.notes}
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-4 font-mono text-slate-600 dark:text-slate-300 whitespace-nowrap">
                        {cust.phone}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-600 dark:text-slate-400">
                        {cust.orderCount ?? 0}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300 whitespace-nowrap">
                        {formatMoney(cust.totalCreditIssued ?? 0, store.currency)}
                      </td>
                      <td className="py-3 px-4 text-right font-mono tabular-nums text-emerald-700 dark:text-emerald-400 whitespace-nowrap">
                        {formatMoney(cust.totalCreditPaid ?? 0, store.currency)}
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        <div
                          className={`font-mono font-bold tabular-nums ${
                            balance > 0.009
                              ? overLimit
                                ? 'text-red-600 dark:text-red-400'
                                : 'text-amber-700 dark:text-amber-400'
                              : 'text-emerald-700 dark:text-emerald-400'
                          }`}
                        >
                          {balance > 0.009 ? formatMoney(balance, store.currency) : 'Clear (0.00)'}
                        </div>
                        {limit > 0 && (
                          <div className="text-[10px] font-mono text-slate-400">
                            Limit: {formatMoney(limit, store.currency)}
                            {overLimit ? ' · Exceeded' : ''}
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          {balance > 0.009 && (
                            <button
                              type="button"
                              onClick={() => openWasooliModal(cust)}
                              className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 px-2.5 py-1.5 text-[11px] font-semibold text-white cursor-pointer"
                            >
                              <Banknote className="w-3.5 h-3.5" />
                              <span>Wasooli</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => {
                              setLedgerCustomerId(cust.id);
                              setChargeOpen(false);
                              setChargeError(null);
                            }}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2.5 py-1.5 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer"
                          >
                            <BookOpen className="w-3.5 h-3.5" />
                            <span>Khata</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => openEditCustomerModal(cust)}
                            className="rounded-lg p-1.5 text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                            title="Edit customer details"
                            aria-label={`Edit ${cust.name}`}
                          >
                            <Edit3 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Add / Edit Customer Modal */}
      {custModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 p-4 overflow-y-auto"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 shadow-2xl my-auto space-y-4">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
              <h3 className="text-base font-bold font-display text-slate-900 dark:text-slate-100">
                {editingCustomer ? 'Edit Customer Account' : 'Add Customer / Khata'}
              </h3>
              <button
                type="button"
                onClick={() => setCustModalOpen(false)}
                className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {custError && (
              <div className="rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 px-3 py-2 text-xs text-red-700 dark:text-red-300">
                {custError}
              </div>
            )}

            <form onSubmit={(e) => void handleSaveCustomer(e)} className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Customer Name *
                </label>
                <input
                  type="text"
                  required
                  maxLength={BLUEPRINT_LIMITS.CUSTOMER_NAME_MAX}
                  value={custName}
                  onChange={(e) => setCustName(e.target.value)}
                  placeholder="e.g. Haji Aslam / Bilal Traders"
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Phone Number *
                </label>
                <input
                  type="tel"
                  required
                  maxLength={BLUEPRINT_LIMITS.PHONE_MAX}
                  value={custPhone}
                  onChange={(e) => setCustPhone(e.target.value)}
                  placeholder="03001234567"
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-sm font-mono text-slate-900 dark:text-slate-100"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Credit Limit ({store.currency})
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="any"
                    value={custLimitInput}
                    onChange={(e) => setCustLimitInput(e.target.value)}
                    placeholder="0 = No Limit"
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-sm font-mono tabular-nums text-slate-900 dark:text-slate-100"
                  />
                </div>

                {!editingCustomer && (
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Opening Udhaar ({store.currency})
                    </label>
                    <input
                      type="number"
                      min="0"
                      step="any"
                      value={custOpeningInput}
                      onChange={(e) => setCustOpeningInput(e.target.value)}
                      placeholder="0.00"
                      className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-sm font-mono tabular-nums text-slate-900 dark:text-slate-100"
                    />
                  </div>
                )}
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Address (Optional)
                </label>
                <input
                  type="text"
                  maxLength={BLUEPRINT_LIMITS.CUSTOMER_ADDRESS_MAX}
                  value={custAddress}
                  onChange={(e) => setCustAddress(e.target.value)}
                  placeholder="Shop #, Street, Area..."
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Notes (Optional)
                </label>
                <input
                  type="text"
                  maxLength={BLUEPRINT_LIMITS.LEDGER_NOTE_MAX}
                  value={custNotes}
                  onChange={(e) => setCustNotes(e.target.value)}
                  placeholder="Monthly settlement, guarantor..."
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setCustModalOpen(false)}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 px-3.5 py-2 text-xs font-medium text-slate-600 dark:text-slate-300 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={custBusy}
                  className="rounded-lg brand-bg px-4 py-2 text-xs font-semibold text-white disabled:opacity-60 cursor-pointer"
                >
                  {custBusy
                    ? 'Saving...'
                    : editingCustomer
                    ? 'Save Customer'
                    : 'Create Customer Khata'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Receive Payment (Wasooli) Modal */}
      {payCustomer && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 p-4 overflow-y-auto"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 shadow-2xl my-auto space-y-4">
            <div className="flex items-start justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
              <div>
                <h3 className="text-base font-bold font-display text-slate-900 dark:text-slate-100">
                  Receive Udhaar Payment (Wasooli)
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {payCustomer.name} · <span className="font-mono">{payCustomer.phone}</span>
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPayCustomer(null)}
                className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="rounded-lg border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/30 p-3 flex items-center justify-between text-xs">
              <span className="font-medium text-amber-900 dark:text-amber-200">
                Pending Udhaar Balance
              </span>
              <span className="text-base font-bold font-mono tabular-nums text-amber-900 dark:text-amber-300">
                {formatMoney(payCustomer.creditBalance ?? 0, store.currency)}
              </span>
            </div>

            {payError && (
              <div className="rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 px-3 py-2 text-xs text-red-700 dark:text-red-300">
                {payError}
              </div>
            )}

            <div className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Amount Received ({store.currency}) *
                </label>
                <input
                  type="number"
                  min="0.01"
                  step="any"
                  value={payAmountInput}
                  onChange={(e) => setPayAmountInput(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-base font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100"
                />
                <div className="flex flex-wrap gap-1.5 mt-2">
                  {[
                    { label: 'Full', val: Number((payCustomer.creditBalance ?? 0).toFixed(2)) },
                    {
                      label: '50%',
                      val: Number(((payCustomer.creditBalance ?? 0) / 2).toFixed(2)),
                    },
                    { label: '1,000', val: 1000 },
                    { label: '5,000', val: 5000 },
                  ]
                    .filter((q) => q.val > 0 && q.val <= (payCustomer.creditBalance ?? 0) + 0.01)
                    .map((q) => (
                      <button
                        key={q.label}
                        type="button"
                        onClick={() => setPayAmountInput(String(q.val))}
                        className="rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-2.5 py-1 text-[11px] font-mono text-slate-700 dark:text-slate-200 hover:border-slate-400 cursor-pointer"
                      >
                        {q.label}
                      </button>
                    ))}
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Received Via
                </label>
                <div className="grid grid-cols-3 gap-2">
                  {(
                    [
                      { id: 'cash', label: 'Cash', icon: Banknote },
                      { id: 'card', label: 'Card', icon: CreditCard },
                      { id: 'bank_qr', label: 'Bank / QR', icon: QrCode },
                    ] as const
                  ).map(({ id, label, icon: Icon }) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setPayMethod(id)}
                      className={`flex items-center justify-center gap-1.5 rounded-lg border py-2 px-2 text-xs font-medium cursor-pointer ${
                        payMethod === id
                          ? 'brand-border brand-soft-bg brand-text font-semibold'
                          : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      <Icon className="w-3.5 h-3.5" />
                      <span>{label}</span>
                    </button>
                  ))}
                </div>
                {payMethod === 'cash' && (
                  <p className="text-[11px] text-emerald-700 dark:text-emerald-400 mt-1">
                    Cash recovery automatically adds to your open Cash Drawer shift.
                  </p>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Date
                  </label>
                  <input
                    type="date"
                    value={payDateKey}
                    onChange={(e) => setPayDateKey(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-xs font-mono text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Received By (Staff)
                  </label>
                  {lockedEmployee ? (
                    <div className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800/70 px-3 py-2 text-xs font-semibold text-slate-800 dark:text-slate-100">
                      {lockedEmployee.name} (Cashier)
                    </div>
                  ) : (
                    <select
                      value={payEmployeeId}
                      onChange={(e) => setPayEmployeeId(e.target.value)}
                      className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100"
                    >
                      <option value="">Owner / Counter</option>
                      {activeEmployees.map((emp) => (
                        <option key={emp.id} value={emp.id}>
                          {emp.name}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Note (Optional)
                </label>
                <input
                  type="text"
                  maxLength={BLUEPRINT_LIMITS.LEDGER_NOTE_MAX}
                  value={payNote}
                  onChange={(e) => setPayNote(e.target.value)}
                  placeholder="Receipt ref, partial installment..."
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100"
                />
              </div>

              <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3 flex items-center justify-between text-xs">
                <span className="text-slate-600 dark:text-slate-400">Remaining After Payment</span>
                <span className="font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                  {formatMoney(
                    Math.max(0, (payCustomer.creditBalance ?? 0) - parsedPayAmount),
                    store.currency
                  )}
                </span>
              </div>

              <div className="flex flex-col sm:flex-row gap-2 pt-1">
                <button
                  type="button"
                  disabled={payBusy}
                  onClick={() => void handleSaveWasooli(true)}
                  className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg brand-bg px-4 py-2.5 text-xs font-semibold text-white disabled:opacity-60 cursor-pointer"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>{payBusy ? 'Saving...' : 'Save & Print Wasooli Slip'}</span>
                </button>
                <button
                  type="button"
                  disabled={payBusy}
                  onClick={() => void handleSaveWasooli(false)}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3.5 py-2.5 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-60 cursor-pointer"
                >
                  Save Only
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Customer Khata / Ledger Modal */}
      {ledgerCustomer && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 p-4 overflow-y-auto"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-2xl rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 shadow-2xl my-auto space-y-4">
            <div className="flex items-start justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-3">
              <div>
                <h3 className="text-base font-bold font-display text-slate-900 dark:text-slate-100">
                  {ledgerCustomer.name} — Khata Ledger
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  <span className="font-mono">{ledgerCustomer.phone}</span>
                  {ledgerCustomer.address ? ` · ${ledgerCustomer.address}` : ''}
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setLedgerCustomerId(null);
                  setChargeOpen(false);
                }}
                className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-3 gap-3">
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3">
                <div className="text-[11px] text-slate-500 dark:text-slate-400">Total Udhaar</div>
                <div className="mt-1 text-sm font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                  {formatMoney(ledgerCustomer.totalCreditIssued ?? 0, store.currency)}
                </div>
              </div>
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3">
                <div className="text-[11px] text-slate-500 dark:text-slate-400">Total Wasooli</div>
                <div className="mt-1 text-sm font-bold font-mono tabular-nums text-emerald-700 dark:text-emerald-400">
                  {formatMoney(ledgerCustomer.totalCreditPaid ?? 0, store.currency)}
                </div>
              </div>
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3">
                <div className="text-[11px] text-slate-500 dark:text-slate-400">Pending Balance</div>
                <div className="mt-1 text-sm font-bold font-mono tabular-nums text-amber-700 dark:text-amber-400">
                  {formatMoney(ledgerCustomer.creditBalance ?? 0, store.currency)}
                </div>
              </div>
            </div>

            {/* Quick Ledger Actions */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                {(ledgerCustomer.creditBalance ?? 0) > 0.009 && (
                  <>
                    <button
                      type="button"
                      onClick={() => openWasooliModal(ledgerCustomer)}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white cursor-pointer"
                    >
                      <Banknote className="w-3.5 h-3.5" />
                      <span>Receive Wasooli</span>
                    </button>
                    <a
                      href={buildReminderUrl(ledgerCustomer)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30 px-3 py-1.5 text-xs font-semibold text-emerald-800 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-950/60"
                    >
                      <MessageCircle className="w-3.5 h-3.5" />
                      <span>WhatsApp Reminder</span>
                    </a>
                  </>
                )}
              </div>

              <button
                type="button"
                onClick={() => {
                  setChargeOpen((v) => !v);
                  setChargeAmountInput('');
                  setChargeNote('');
                  setChargeDateKey(todayKey);
                  setChargeError(null);
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Manual Charge</span>
              </button>
            </div>

            {chargeOpen && (
              <form
                onSubmit={(e) => void handleAddManualCharge(e)}
                className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3.5 space-y-2.5"
              >
                {chargeError && (
                  <div className="text-xs text-red-600 dark:text-red-400">{chargeError}</div>
                )}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                      Charge Amount ({store.currency}) *
                    </label>
                    <input
                      type="number"
                      min="0.01"
                      step="any"
                      required
                      value={chargeAmountInput}
                      onChange={(e) => setChargeAmountInput(e.target.value)}
                      placeholder="0.00"
                      className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                      Date
                    </label>
                    <input
                      type="date"
                      value={chargeDateKey}
                      onChange={(e) => setChargeDateKey(e.target.value)}
                      className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                      Note / Item
                    </label>
                    <input
                      type="text"
                      maxLength={BLUEPRINT_LIMITS.LEDGER_NOTE_MAX}
                      value={chargeNote}
                      onChange={(e) => setChargeNote(e.target.value)}
                      placeholder="Old register balance..."
                      className="w-full rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                    />
                  </div>
                </div>
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setChargeOpen(false)}
                    className="text-xs text-slate-500 px-2.5 py-1 cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={chargeBusy}
                    className="rounded-md brand-bg px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-60 cursor-pointer"
                  >
                    {chargeBusy ? 'Adding...' : 'Add to Udhaar'}
                  </button>
                </div>
              </form>
            )}

            {/* Ledger Timeline Table */}
            <div className="max-h-[48vh] overflow-y-auto border border-slate-200 dark:border-slate-800 rounded-lg">
              {remoteLedgerLoading && (
                <div className="px-3 py-2 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 flex items-center gap-2 text-[11px] text-slate-600 dark:text-slate-300">
                  <Loader2 className="w-3 h-3 animate-spin brand-text" />
                  <span>Loading full Khata history...</span>
                </div>
              )}
              <table className="w-full text-left border-collapse">
                <thead className="sticky top-0 bg-slate-50 dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  <tr>
                    <th className="py-2.5 px-3">Date</th>
                    <th className="py-2.5 px-3">Type &amp; Details</th>
                    <th className="py-2.5 px-3 text-right">Amount</th>
                    <th className="py-2.5 px-3 text-right">Balance</th>
                    <th className="py-2.5 px-3 text-right">Slip</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                  {selectedCustomerLedger.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="py-8 text-center text-slate-500 dark:text-slate-400">
                        {remoteLedgerLoading
                          ? 'Loading Khata transactions...'
                          : 'No Udhaar transactions recorded for this customer yet.'}
                      </td>
                    </tr>
                  ) : (
                    selectedCustomerLedger.map((entry) => {
                      const isReduction = entry.type === 'payment' || entry.type === 'adjustment';
                      return (
                        <tr key={entry.id}>
                          <td className="py-2.5 px-3 font-mono text-[11px] text-slate-500 dark:text-slate-400 whitespace-nowrap">
                            <div>{entry.dateKey}</div>
                            <div className="text-[10px]">
                              {formatDateTime(entry.createdAt)}
                            </div>
                          </td>
                          <td className="py-2.5 px-3">
                            <div className="font-semibold text-slate-900 dark:text-slate-100">
                              {entry.type === 'credit_sale'
                                ? `Credit Bill ${entry.invoiceNumber || ''}`
                                : entry.type === 'payment'
                                ? `Wasooli (${(entry.paymentMethod ?? 'cash')
                                    .replace('_', '/')
                                    .toUpperCase()})`
                                : entry.type === 'opening_balance'
                                ? 'Udhaar / Opening Balance'
                                : 'Void Reversal / Adjustment'}
                            </div>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400">
                              {entry.note}
                              {entry.employeeName ? ` · Staff: ${entry.employeeName}` : ''}
                            </div>
                          </td>
                          <td
                            className={`py-2.5 px-3 text-right font-mono font-semibold tabular-nums whitespace-nowrap ${
                              isReduction
                                ? 'text-emerald-700 dark:text-emerald-400'
                                : 'text-amber-700 dark:text-amber-400'
                            }`}
                          >
                            {isReduction ? '-' : '+'}
                            {formatMoney(entry.amount, store.currency)}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono font-bold tabular-nums text-slate-900 dark:text-slate-100 whitespace-nowrap">
                            {formatMoney(entry.balanceAfter, store.currency)}
                          </td>
                          <td className="py-2.5 px-3 text-right">
                            <button
                              type="button"
                              onClick={() =>
                                onPrintJob({
                                  type: 'udhaar_slip',
                                  customer: ledgerCustomer,
                                  entry,
                                })
                              }
                              className="rounded-md p-1 text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                              title="Print thermal slip"
                            >
                              <Printer className="w-3.5 h-3.5" />
                            </button>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
