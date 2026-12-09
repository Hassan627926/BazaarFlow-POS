import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Banknote,
  BookOpen,
  Building2,
  CheckCircle2,
  CreditCard,
  Download,
  Edit3,
  FilePlus2,
  FileText,
  MessageCircle,
  PackagePlus,
  Plus,
  Printer,
  QrCode,
  Search,
  Trash2,
  Truck,
  X,
} from 'lucide-react';
import { doc, serverTimestamp, writeBatch } from 'firebase/firestore';
import { commitFirestoreWrite, db, handleFirestoreError, OperationType } from '../firebase';
import {
  BLUEPRINT_LIMITS,
  type Employee,
  type ExpensePaymentMethod,
  type PrintJob,
  type Product,
  type ProductVariant,
  type PurchaseBill,
  type PurchaseBillItem,
  type StoreConfig,
  type Supplier,
  type SupplierPayment,
} from '../types';
import {
  exportPurchaseBillsCSV,
  exportSuppliersCSV,
  formatDateTime,
  formatMoney,
  generatePurchaseBillNumber,
  generateSafeId,
  getTodayDateKey,
  hasVariantStockTracking,
  isProductStockTracked,
  recomputeParentStockFromVariants,
} from '../utils/posHelpers';
import { findVariantMatchIndex } from '../utils/variantStockTransactions';
import { useBackHandler } from '../hooks/useBackNavigation';

interface SuppliersAndPurchasesViewProps {
  store: StoreConfig;
  suppliers: Supplier[];
  purchaseBills: PurchaseBill[];
  supplierPayments: SupplierPayment[];
  products: Product[];
  employees: Employee[];
  ownerId: string;
  onPrintJob: (job: PrintJob) => void;
}

interface DraftBillLine {
  key: string;
  productId?: string;
  variantId?: string;
  variantName?: string;
  name: string;
  sku?: string;
  unit: string;
  quantity: string;
  unitCost: string;
  stockUpdated: boolean;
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

function createEmptyCustomLine(): DraftBillLine {
  return {
    key: generateSafeId('line'),
    name: '',
    unit: 'pcs',
    quantity: '1',
    unitCost: '',
    stockUpdated: false,
  };
}

export const SuppliersAndPurchasesView: React.FC<SuppliersAndPurchasesViewProps> = ({
  store,
  suppliers,
  purchaseBills,
  supplierPayments,
  products,
  employees,
  ownerId,
  onPrintJob,
}) => {
  const todayKey = getTodayDateKey();
  const activeEmployees = useMemo(() => employees.filter((e) => e.active), [employees]);
  const activeSuppliers = useMemo(() => suppliers.filter((s) => s.active), [suppliers]);
  const activeProducts = useMemo(() => products.filter((p) => p.active), [products]);

  const [subTab, setSubTab] = useState<'bills' | 'suppliers' | 'payments'>('bills');

  // Bills filters
  const [billSearch, setBillSearch] = useState('');
  const [billStatusFilter, setBillStatusFilter] = useState<'all' | 'recorded' | 'voided'>('all');
  const [billPayFilter, setBillPayFilter] = useState<'all' | 'due' | 'paid'>('all');

  // Suppliers filters
  const [supSearch, setSupSearch] = useState('');
  const [supBalanceFilter, setSupBalanceFilter] = useState<'all' | 'payable' | 'settled'>('all');

  // Payments ledger filters
  const [ledgerSearch, setLedgerSearch] = useState('');

  // Add / Edit Supplier Modal
  const [supModalOpen, setSupModalOpen] = useState(false);
  const [editingSupplier, setEditingSupplier] = useState<Supplier | null>(null);
  const [supName, setSupName] = useState('');
  const [supContact, setSupContact] = useState('');
  const [supPhone, setSupPhone] = useState('');
  const [supAddress, setSupAddress] = useState('');
  const [supOpeningInput, setSupOpeningInput] = useState('0');
  const [supNotes, setSupNotes] = useState('');
  const [supActive, setSupActive] = useState(true);
  const [supBusy, setSupBusy] = useState(false);
  const [supError, setSupError] = useState<string | null>(null);

  // Pay Supplier Modal
  const [paySupplier, setPaySupplier] = useState<Supplier | null>(null);
  const [payAmountInput, setPayAmountInput] = useState('');
  const [payMethod, setPayMethod] = useState<ExpensePaymentMethod>('cash');
  const [payDateKey, setPayDateKey] = useState(todayKey);
  const [payEmployeeId, setPayEmployeeId] = useState('');
  const [payNote, setPayNote] = useState('');
  const [payBusy, setPayBusy] = useState(false);
  const [payError, setPayError] = useState<string | null>(null);

  // Supplier Khata Modal + Manual Payable
  const [khataSupplierId, setKhataSupplierId] = useState<string | null>(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [manualAmountInput, setManualAmountInput] = useState('');
  const [manualDateKey, setManualDateKey] = useState(todayKey);
  const [manualNote, setManualNote] = useState('');
  const [manualBusy, setManualBusy] = useState(false);
  const [manualError, setManualError] = useState<string | null>(null);

  // New Purchase Bill Modal
  const [billModalOpen, setBillModalOpen] = useState(false);
  const [billSupplierId, setBillSupplierId] = useState('');
  const [billNumberInput, setBillNumberInput] = useState('');
  const [billDateKey, setBillDateKey] = useState(todayKey);
  const [billLines, setBillLines] = useState<DraftBillLine[]>([createEmptyCustomLine()]);
  const [billProductSearch, setBillProductSearch] = useState('');
  const [expandedCatalogProductId, setExpandedCatalogProductId] = useState<string | null>(null);
  const [billDiscountInput, setBillDiscountInput] = useState('0');
  const [billChargesInput, setBillChargesInput] = useState('0');
  const [billPayMode, setBillPayMode] = useState<ExpensePaymentMethod | 'credit'>('cash');
  const [billPaidNowInput, setBillPaidNowInput] = useState('0');
  const [billInitialMethod, setBillInitialMethod] = useState<ExpensePaymentMethod>('cash');
  const [billNoteInput, setBillNoteInput] = useState('');
  const [billBusy, setBillBusy] = useState(false);
  const [billError, setBillError] = useState<string | null>(null);

  // Purchase Bill Detail & Void Modal
  const [selectedBillId, setSelectedBillId] = useState<string | null>(null);
  const [confirmVoidBillId, setConfirmVoidBillId] = useState<string | null>(null);
  const [voidingBill, setVoidingBill] = useState(false);
  const [voidError, setVoidError] = useState<string | null>(null);

  useBackHandler(subTab !== 'bills', () => setSubTab('bills'), 60);
  useBackHandler(supModalOpen, () => setSupModalOpen(false), 86);
  useBackHandler(paySupplier !== null, () => setPaySupplier(null), 87);
  useBackHandler(
    khataSupplierId !== null,
    () => {
      setKhataSupplierId(null);
      setManualOpen(false);
    },
    84
  );
  useBackHandler(billModalOpen, () => setBillModalOpen(false), 88);
  useBackHandler(
    selectedBillId !== null,
    () => {
      setSelectedBillId(null);
      setConfirmVoidBillId(null);
      setVoidError(null);
    },
    85
  );

  const khataSupplier = useMemo(
    () => suppliers.find((s) => s.id === khataSupplierId) ?? null,
    [suppliers, khataSupplierId]
  );

  const selectedBill = useMemo(
    () => purchaseBills.find((b) => b.id === selectedBillId) ?? null,
    [purchaseBills, selectedBillId]
  );

  const voidedBillIds = useMemo(
    () => new Set(purchaseBills.filter((b) => b.status === 'voided').map((b) => b.id)),
    [purchaseBills]
  );

  // ── 4-Card KPI Summary ─────────────────────────────────────────────────────
  const summary = useMemo(() => {
    let totalPayable = 0;
    let suppliersWithDue = 0;
    for (const s of suppliers) {
      const bal = Number(s.payableBalance ?? 0);
      if (bal > 0.009) {
        totalPayable += bal;
        suppliersWithDue += 1;
      }
    }

    const monthPrefix = todayKey.slice(0, 7);
    let monthPurchaseTotal = 0;
    let monthBillCount = 0;
    for (const b of purchaseBills) {
      if (b.status !== 'recorded') continue;
      if (b.dateKey.startsWith(monthPrefix)) {
        monthPurchaseTotal += b.total;
        monthBillCount += 1;
      }
    }

    let todayPaidTotal = 0;
    let todayCashPaidTotal = 0;
    for (const entry of supplierPayments) {
      if (entry.type !== 'payment' || entry.dateKey !== todayKey) continue;
      if (entry.billId && voidedBillIds.has(entry.billId)) continue;
      todayPaidTotal += entry.amount;
      if (entry.paymentMethod === 'cash') {
        todayCashPaidTotal += entry.amount;
      }
    }

    return {
      totalPayable: Number(totalPayable.toFixed(2)),
      suppliersWithDue,
      activeCount: activeSuppliers.length,
      totalSuppliers: suppliers.length,
      monthPurchaseTotal: Number(monthPurchaseTotal.toFixed(2)),
      monthBillCount,
      todayPaidTotal: Number(todayPaidTotal.toFixed(2)),
      todayCashPaidTotal: Number(todayCashPaidTotal.toFixed(2)),
    };
  }, [suppliers, activeSuppliers.length, purchaseBills, supplierPayments, voidedBillIds, todayKey]);

  // ── Filtered Lists ─────────────────────────────────────────────────────────
  const filteredBills = useMemo(() => {
    const q = billSearch.trim().toLowerCase();
    return purchaseBills.filter((b) => {
      if (billStatusFilter !== 'all' && b.status !== billStatusFilter) return false;
      if (billPayFilter === 'due' && (b.status === 'voided' || b.balanceDue <= 0.009)) return false;
      if (billPayFilter === 'paid' && b.balanceDue > 0.009) return false;
      if (!q) return true;
      return (
        b.billNumber.toLowerCase().includes(q) ||
        b.supplierName.toLowerCase().includes(q) ||
        b.note.toLowerCase().includes(q) ||
        b.items.some((it) => it.name.toLowerCase().includes(q))
      );
    });
  }, [purchaseBills, billSearch, billStatusFilter, billPayFilter]);

  const filteredSuppliers = useMemo(() => {
    const q = supSearch.trim().toLowerCase();
    const list = suppliers.filter((s) => {
      const bal = Number(s.payableBalance ?? 0);
      if (supBalanceFilter === 'payable' && bal <= 0.009) return false;
      if (supBalanceFilter === 'settled' && bal > 0.009) return false;
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        s.contactPerson.toLowerCase().includes(q) ||
        s.phone.toLowerCase().includes(q) ||
        s.address.toLowerCase().includes(q)
      );
    });
    list.sort((a, b) => {
      const diff = Number(b.payableBalance ?? 0) - Number(a.payableBalance ?? 0);
      if (Math.abs(diff) > 0.009) return diff;
      return a.name.localeCompare(b.name);
    });
    return list;
  }, [suppliers, supSearch, supBalanceFilter]);

  const filteredPaymentsLedger = useMemo(() => {
    const q = ledgerSearch.trim().toLowerCase();
    return supplierPayments.filter((p) => {
      if (!q) return true;
      return (
        p.supplierName.toLowerCase().includes(q) ||
        (p.billNumber ?? '').toLowerCase().includes(q) ||
        p.note.toLowerCase().includes(q)
      );
    });
  }, [supplierPayments, ledgerSearch]);

  const selectedKhataEntries = useMemo(() => {
    if (!khataSupplier) return [];
    return supplierPayments
      .filter((e) => e.supplierId === khataSupplier.id)
      .sort((a, b) => {
        const tA = a.createdAt?.toMillis?.() ?? 0;
        const tB = b.createdAt?.toMillis?.() ?? 0;
        if (tB !== tA) return tB - tA;
        return b.dateKey.localeCompare(a.dateKey);
      });
  }, [supplierPayments, khataSupplier]);

  const matchingCatalogProducts = useMemo(() => {
    const q = billProductSearch.trim().toLowerCase();
    if (!q) return activeProducts.slice(0, 8);
    return activeProducts
      .filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          p.sku.toLowerCase().includes(q) ||
          p.barcode.toLowerCase().includes(q) ||
          p.category.toLowerCase().includes(q) ||
          (Array.isArray(p.variants) &&
            p.variants.some(
              (v) =>
                v.name.toLowerCase().includes(q) ||
                (v.sku || '').toLowerCase().includes(q) ||
                (v.barcode || '').toLowerCase().includes(q)
            ))
      )
      .slice(0, 10);
  }, [activeProducts, billProductSearch]);

  // ── Bill Builder Totals ────────────────────────────────────────────────────
  const draftBillCalc = useMemo(() => {
    let subtotal = 0;
    let totalUnits = 0;
    for (const line of billLines) {
      const qty = Number(line.quantity);
      const cost = Number(line.unitCost);
      const validQty = Number.isFinite(qty) && qty > 0 ? qty : 0;
      const validCost = Number.isFinite(cost) && cost >= 0 ? cost : 0;
      subtotal += validQty * validCost;
      totalUnits += validQty;
    }
    subtotal = Number(subtotal.toFixed(2));
    const rawDiscount = Number(billDiscountInput);
    const discount =
      Number.isFinite(rawDiscount) && rawDiscount > 0
        ? Math.min(subtotal, Number(rawDiscount.toFixed(2)))
        : 0;
    const rawCharges = Number(billChargesInput);
    const otherCharges =
      Number.isFinite(rawCharges) && rawCharges > 0 ? Number(rawCharges.toFixed(2)) : 0;
    const total = Math.max(0, Number((subtotal - discount + otherCharges).toFixed(2)));

    let paidAmount = total;
    if (billPayMode === 'credit') {
      const rawPaid = Number(billPaidNowInput);
      paidAmount =
        Number.isFinite(rawPaid) && rawPaid > 0
          ? Math.min(total, Number(rawPaid.toFixed(2)))
          : 0;
    }
    const balanceDue = Math.max(0, Number((total - paidAmount).toFixed(2)));

    return {
      subtotal,
      discount,
      otherCharges,
      total,
      paidAmount,
      balanceDue,
      itemCount: Math.max(1, Math.round(totalUnits) || billLines.length),
    };
  }, [billLines, billDiscountInput, billChargesInput, billPayMode, billPaidNowInput]);

  // ── Supplier Modal Handlers ────────────────────────────────────────────────
  const openAddSupplierModal = () => {
    setEditingSupplier(null);
    setSupName('');
    setSupContact('');
    setSupPhone('');
    setSupAddress('');
    setSupOpeningInput('0');
    setSupNotes('');
    setSupActive(true);
    setSupError(null);
    setSupModalOpen(true);
  };

  const openEditSupplierModal = (sup: Supplier) => {
    setEditingSupplier(sup);
    setSupName(sup.name);
    setSupContact(sup.contactPerson ?? '');
    setSupPhone(sup.phone ?? '');
    setSupAddress(sup.address ?? '');
    setSupOpeningInput('0');
    setSupNotes(sup.notes ?? '');
    setSupActive(sup.active);
    setSupError(null);
    setSupModalOpen(true);
  };

  const handleSaveSupplier = async (e: React.FormEvent) => {
    e.preventDefault();
    setSupError(null);

    const cleanName = supName.trim().slice(0, BLUEPRINT_LIMITS.SUPPLIER_NAME_MAX);
    const cleanContact = supContact.trim().slice(0, BLUEPRINT_LIMITS.SUPPLIER_NAME_MAX);
    const cleanPhone = supPhone.trim().slice(0, BLUEPRINT_LIMITS.PHONE_MAX);
    const cleanAddress = supAddress.trim().slice(0, BLUEPRINT_LIMITS.CUSTOMER_ADDRESS_MAX);
    const cleanNotes = supNotes.trim().slice(0, BLUEPRINT_LIMITS.LEDGER_NOTE_MAX);

    if (!cleanName) {
      setSupError('Supplier / Vendor name is required.');
      return;
    }

    setSupBusy(true);
    try {
      if (editingSupplier) {
        await commitFirestoreWrite(() => {
          const batch = writeBatch(db);
          batch.update(doc(db, 'stores', store.id, 'suppliers', editingSupplier.id), {
            name: cleanName,
            contactPerson: cleanContact,
            phone: cleanPhone,
            address: cleanAddress,
            notes: cleanNotes,
            active: supActive,
            updatedAt: serverTimestamp(),
          });
          return batch.commit();
        });
        setSupModalOpen(false);
        return;
      }

      const parsedOpening = Number(supOpeningInput);
      const openingPayable =
        Number.isFinite(parsedOpening) && parsedOpening > 0
          ? Number(parsedOpening.toFixed(2))
          : 0;

      const supId = generateSafeId('sup');
      const batch = writeBatch(db);
      batch.set(doc(db, 'stores', store.id, 'suppliers', supId), {
        ownerId,
        storeId: store.id,
        name: cleanName,
        contactPerson: cleanContact,
        phone: cleanPhone,
        address: cleanAddress,
        notes: cleanNotes,
        payableBalance: openingPayable,
        totalPurchased: openingPayable,
        totalPaid: 0,
        billCount: 0,
        active: true,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      if (openingPayable > 0) {
        const payId = generateSafeId('spay');
        batch.set(doc(db, 'stores', store.id, 'supplierPayments', payId), {
          ownerId,
          storeId: store.id,
          supplierId: supId,
          supplierName: cleanName,
          dateKey: todayKey,
          type: 'opening_balance',
          amount: openingPayable,
          balanceAfter: openingPayable,
          note: cleanNotes || 'Opening Payable Balance',
          createdAt: serverTimestamp(),
        });
      }

      await commitFirestoreWrite(() => batch.commit());
      setSupModalOpen(false);
      if (billModalOpen) {
        setBillSupplierId(supId);
      }
    } catch (err) {
      handleFirestoreError(
        err,
        editingSupplier ? OperationType.UPDATE : OperationType.CREATE,
        `stores/${store.id}/suppliers`
      );
    } finally {
      setSupBusy(false);
    }
  };

  // ── Pay Supplier Modal Handlers ────────────────────────────────────────────
  const openPaySupplierModal = (sup: Supplier) => {
    const bal = Number(sup.payableBalance ?? 0);
    setPaySupplier(sup);
    setPayAmountInput(bal > 0 ? String(bal) : '');
    setPayMethod('cash');
    setPayDateKey(todayKey);
    setPayEmployeeId('');
    setPayNote('');
    setPayError(null);
  };

  const parsedPayAmount = useMemo(() => {
    const n = Number(payAmountInput);
    return Number.isFinite(n) && n > 0 ? Number(n.toFixed(2)) : 0;
  }, [payAmountInput]);

  const handleSaveSupplierPayment = async (printAfter: boolean) => {
    if (!paySupplier) return;
    setPayError(null);

    const currentBalance = Number((paySupplier.payableBalance ?? 0).toFixed(2));
    if (currentBalance <= 0) {
      setPayError('This supplier has no pending payable balance.');
      return;
    }
    if (parsedPayAmount <= 0) {
      setPayError('Enter a payment amount greater than 0.');
      return;
    }
    if (parsedPayAmount > Number((currentBalance + 0.01).toFixed(2))) {
      setPayError(
        `Payment cannot exceed pending payable (${formatMoney(currentBalance, store.currency)}).`
      );
      return;
    }
    if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(payDateKey)) {
      setPayError('Select a valid payment date.');
      return;
    }

    const safePaid = Math.min(currentBalance, parsedPayAmount);
    const nextBalance = Math.max(0, Number((currentBalance - safePaid).toFixed(2)));
    const nextTotalPaid = Number(((paySupplier.totalPaid ?? 0) + safePaid).toFixed(2));
    const selectedEmp = activeEmployees.find((e) => e.id === payEmployeeId) ?? null;
    const cleanNote = (payNote.trim() || 'Supplier bill payment').slice(
      0,
      BLUEPRINT_LIMITS.LEDGER_NOTE_MAX
    );
    const entryId = generateSafeId('spay');
    const path = `stores/${store.id}/supplierPayments/${entryId}`;

    setPayBusy(true);
    try {
      const batch = writeBatch(db);
      batch.update(doc(db, 'stores', store.id, 'suppliers', paySupplier.id), {
        payableBalance: nextBalance,
        totalPaid: nextTotalPaid,
        updatedAt: serverTimestamp(),
      });

      const entryData = {
        ownerId,
        storeId: store.id,
        supplierId: paySupplier.id,
        supplierName: paySupplier.name,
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

      batch.set(doc(db, 'stores', store.id, 'supplierPayments', entryId), {
        ...entryData,
        createdAt: serverTimestamp(),
      });

      await commitFirestoreWrite(() => batch.commit());

      const updatedSupplier: Supplier = {
        ...paySupplier,
        payableBalance: nextBalance,
        totalPaid: nextTotalPaid,
      };
      setPaySupplier(null);

      if (printAfter) {
        onPrintJob({
          type: 'supplier_slip',
          supplier: updatedSupplier,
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

  // ── Manual Payable inside Supplier Khata Modal ─────────────────────────────
  const handleAddManualPayable = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!khataSupplier) return;
    setManualError(null);

    const amt = Number(manualAmountInput);
    if (!Number.isFinite(amt) || amt <= 0) {
      setManualError('Enter a payable amount greater than 0.');
      return;
    }
    if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(manualDateKey)) {
      setManualError('Select a valid date.');
      return;
    }

    const safeAmt = Number(amt.toFixed(2));
    const currentBal = Number((khataSupplier.payableBalance ?? 0).toFixed(2));
    const nextBal = Number((currentBal + safeAmt).toFixed(2));
    const nextPurchased = Number(((khataSupplier.totalPurchased ?? 0) + safeAmt).toFixed(2));
    const cleanNote = (manualNote.trim() || 'Manual payable entry').slice(
      0,
      BLUEPRINT_LIMITS.LEDGER_NOTE_MAX
    );
    const entryId = generateSafeId('spay');
    const path = `stores/${store.id}/supplierPayments/${entryId}`;

    setManualBusy(true);
    try {
      const batch = writeBatch(db);
      batch.update(doc(db, 'stores', store.id, 'suppliers', khataSupplier.id), {
        payableBalance: nextBal,
        totalPurchased: nextPurchased,
        updatedAt: serverTimestamp(),
      });
      batch.set(doc(db, 'stores', store.id, 'supplierPayments', entryId), {
        ownerId,
        storeId: store.id,
        supplierId: khataSupplier.id,
        supplierName: khataSupplier.name,
        dateKey: manualDateKey,
        type: 'opening_balance',
        amount: safeAmt,
        balanceAfter: nextBal,
        note: cleanNote,
        createdAt: serverTimestamp(),
      });
      await commitFirestoreWrite(() => batch.commit());
      setManualOpen(false);
      setManualAmountInput('');
      setManualNote('');
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, path);
    } finally {
      setManualBusy(false);
    }
  };

  // ── Purchase Bill Builder Handlers ─────────────────────────────────────────
  const openNewBillModal = (preselectedSupplierId?: string) => {
    const defaultSupId =
      preselectedSupplierId ||
      activeSuppliers[0]?.id ||
      suppliers[0]?.id ||
      '';
    setBillSupplierId(defaultSupId);
    setBillNumberInput(generatePurchaseBillNumber(store.name));
    setBillDateKey(todayKey);
    setBillLines([createEmptyCustomLine()]);
    setBillProductSearch('');
    setExpandedCatalogProductId(null);
    setBillDiscountInput('0');
    setBillChargesInput('0');
    setBillPayMode('cash');
    setBillPaidNowInput('0');
    setBillInitialMethod('cash');
    setBillNoteInput('');
    setBillError(null);
    setBillModalOpen(true);
  };

  const addCatalogProductToBill = (product: Product, variant?: ProductVariant) => {
    const tracked = isProductStockTracked(product);
    const targetVariantId = variant?.id ?? '';
    const lineName = variant
      ? `${product.name} - ${variant.name}`.slice(0, BLUEPRINT_LIMITS.PRODUCT_NAME_MAX)
      : product.name;
    const lineSku = (variant?.sku || product.sku || '').slice(0, BLUEPRINT_LIMITS.SKU_MAX);
    const defaultCost =
      variant?.costPrice && variant.costPrice > 0
        ? String(variant.costPrice)
        : product.costPrice > 0
        ? String(product.costPrice)
        : '';

    setBillLines((prev) => {
      // Remove single blank custom placeholder if untouched
      const cleaned =
        prev.length === 1 && !prev[0].productId && !prev[0].name.trim() && !prev[0].unitCost.trim()
          ? []
          : prev;
      const existingIdx = cleaned.findIndex(
        (l) => l.productId === product.id && (l.variantId || '') === targetVariantId
      );
      if (existingIdx >= 0) {
        return cleaned.map((l, idx) =>
          idx === existingIdx
            ? { ...l, quantity: String((Number(l.quantity) || 0) + 1) }
            : l
        );
      }
      if (cleaned.length >= BLUEPRINT_LIMITS.SALE_ITEMS_MAX) return cleaned;
      return [
        ...cleaned,
        {
          key: generateSafeId('line'),
          productId: product.id,
          ...(variant ? { variantId: variant.id, variantName: variant.name } : {}),
          name: lineName,
          sku: lineSku,
          unit: product.unit || 'pcs',
          quantity: '1',
          unitCost: defaultCost,
          stockUpdated: tracked,
        },
      ];
    });
    setExpandedCatalogProductId(null);
    setBillProductSearch('');
  };

  const updateBillLine = (key: string, patch: Partial<DraftBillLine>) => {
    setBillLines((prev) => prev.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  };

  const removeBillLine = (key: string) => {
    setBillLines((prev) => {
      const next = prev.filter((l) => l.key !== key);
      return next.length > 0 ? next : [createEmptyCustomLine()];
    });
  };

  const handleSavePurchaseBill = async (printAfter: boolean) => {
    setBillError(null);

    const supplier = suppliers.find((s) => s.id === billSupplierId);
    if (!supplier) {
      setBillError('Select or add a supplier first.');
      return;
    }

    const cleanBillNo = billNumberInput.trim().slice(0, BLUEPRINT_LIMITS.BILL_NUMBER_MAX);
    if (!cleanBillNo) {
      setBillError('Enter a purchase bill / invoice number.');
      return;
    }
    if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(billDateKey)) {
      setBillError('Select a valid bill date.');
      return;
    }

    const parsedItems: PurchaseBillItem[] = [];
    for (const line of billLines) {
      const cleanItemName = line.name.trim().slice(0, BLUEPRINT_LIMITS.PRODUCT_NAME_MAX);
      const qty = Number(line.quantity);
      const unitCost = Number(line.unitCost);
      if (!cleanItemName) {
        setBillError('Every bill line must have an item name (or remove empty rows).');
        return;
      }
      if (!Number.isFinite(qty) || qty <= 0) {
        setBillError(`Enter a valid quantity (> 0) for "${cleanItemName}".`);
        return;
      }
      if (!Number.isFinite(unitCost) || unitCost < 0) {
        setBillError(`Enter a valid unit cost (>= 0) for "${cleanItemName}".`);
        return;
      }
      const safeQty = Number(qty.toFixed(2));
      const safeCost = Number(unitCost.toFixed(2));
      const lineTotal = Number((safeQty * safeCost).toFixed(2));
      parsedItems.push({
        ...(line.productId ? { productId: line.productId } : {}),
        ...(line.variantId ? { variantId: line.variantId.slice(0, 128) } : {}),
        ...(line.variantName
          ? { variantName: line.variantName.slice(0, BLUEPRINT_LIMITS.VARIANT_NAME_MAX) }
          : {}),
        name: cleanItemName,
        ...(line.sku ? { sku: line.sku.slice(0, BLUEPRINT_LIMITS.SKU_MAX) } : {}),
        unit: (line.unit.trim() || 'pcs').slice(0, BLUEPRINT_LIMITS.UNIT_MAX),
        quantity: safeQty,
        unitCost: safeCost,
        lineTotal,
        stockUpdated: Boolean(line.productId && line.stockUpdated),
      });
    }

    if (parsedItems.length === 0 || parsedItems.length > BLUEPRINT_LIMITS.SALE_ITEMS_MAX) {
      setBillError(`Bill must contain 1 to ${BLUEPRINT_LIMITS.SALE_ITEMS_MAX} items.`);
      return;
    }

    const { subtotal, discount, otherCharges, total, paidAmount, balanceDue, itemCount } =
      draftBillCalc;
    const stockSynced = parsedItems.some((it) => it.stockUpdated);
    const cleanNote = billNoteInput.trim().slice(0, BLUEPRINT_LIMITS.LEDGER_NOTE_MAX);
    const effectivePayMethod: ExpensePaymentMethod =
      billPayMode === 'credit' ? billInitialMethod : billPayMode;

    const billId = generateSafeId('pbill');
    const billPath = `stores/${store.id}/purchaseBills/${billId}`;

    const prevPayable = Number((supplier.payableBalance ?? 0).toFixed(2));
    const balanceAfterBill = Number((prevPayable + total).toFixed(2));
    const nextPayable = Math.max(0, Number((prevPayable + balanceDue).toFixed(2)));
    const nextPurchased = Number(((supplier.totalPurchased ?? 0) + total).toFixed(2));
    const nextTotalPaid = Number(((supplier.totalPaid ?? 0) + paidAmount).toFixed(2));
    const nextBillCount = (supplier.billCount ?? 0) + 1;

    setBillBusy(true);
    try {
      const batch = writeBatch(db);

      const billPayload = {
        ownerId,
        storeId: store.id,
        billNumber: cleanBillNo,
        dateKey: billDateKey,
        supplierId: supplier.id,
        supplierName: supplier.name.slice(0, BLUEPRINT_LIMITS.SUPPLIER_NAME_MAX),
        ...(supplier.phone ? { supplierPhone: supplier.phone.slice(0, BLUEPRINT_LIMITS.PHONE_MAX) } : {}),
        items: parsedItems,
        itemCount,
        subtotal,
        discount,
        otherCharges,
        total,
        paidAmount,
        balanceDue,
        paymentMethod: billPayMode,
        ...(billPayMode === 'credit' && paidAmount > 0
          ? { initialPaymentMethod: effectivePayMethod }
          : {}),
        stockSynced,
        note: cleanNote,
        status: 'recorded' as const,
      };

      batch.set(doc(db, 'stores', store.id, 'purchaseBills', billId), {
        ...billPayload,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      batch.update(doc(db, 'stores', store.id, 'suppliers', supplier.id), {
        payableBalance: nextPayable,
        totalPurchased: nextPurchased,
        totalPaid: nextTotalPaid,
        billCount: nextBillCount,
        updatedAt: serverTimestamp(),
      });

      if (total > 0) {
        const billEntryId = generateSafeId('spay');
        batch.set(doc(db, 'stores', store.id, 'supplierPayments', billEntryId), {
          ownerId,
          storeId: store.id,
          supplierId: supplier.id,
          supplierName: supplier.name.slice(0, BLUEPRINT_LIMITS.SUPPLIER_NAME_MAX),
          dateKey: billDateKey,
          type: 'purchase_bill',
          amount: total,
          balanceAfter: balanceAfterBill,
          billId,
          billNumber: cleanBillNo,
          note: cleanNote || `Purchase Bill ${cleanBillNo}`,
          createdAt: serverTimestamp(),
        });
      }

      if (paidAmount > 0) {
        const payEntryId = generateSafeId('spay');
        batch.set(doc(db, 'stores', store.id, 'supplierPayments', payEntryId), {
          ownerId,
          storeId: store.id,
          supplierId: supplier.id,
          supplierName: supplier.name.slice(0, BLUEPRINT_LIMITS.SUPPLIER_NAME_MAX),
          dateKey: billDateKey,
          type: 'payment',
          amount: paidAmount,
          balanceAfter: nextPayable,
          paymentMethod: effectivePayMethod,
          billId,
          billNumber: cleanBillNo,
          note: `Paid on Bill ${cleanBillNo}`,
          createdAt: serverTimestamp(),
        });
      }

      // Aggregate catalog stock restocks & cost price updates (variant-aware)
      const restockByProduct = new Map<
        string,
        Array<{ variantId?: string; variantName?: string; qty: number; unitCost: number }>
      >();
      for (const it of parsedItems) {
        if (!it.productId || !it.stockUpdated) continue;
        const list = restockByProduct.get(it.productId) ?? [];
        const vKey = `${(it.variantId || '').toLowerCase()}::${(it.variantName || '').toLowerCase()}`;
        const existing = list.find(
          (e) =>
            `${(e.variantId || '').toLowerCase()}::${(e.variantName || '').toLowerCase()}` === vKey
        );
        if (existing) {
          existing.qty = Number((existing.qty + it.quantity).toFixed(2));
          existing.unitCost = it.unitCost;
        } else {
          list.push({
            variantId: it.variantId,
            variantName: it.variantName,
            qty: it.quantity,
            unitCost: it.unitCost,
          });
        }
        restockByProduct.set(it.productId, list);
      }

      for (const [prodId, reqList] of restockByProduct.entries()) {
        const product = products.find((p) => p.id === prodId);
        if (!product) continue;

        const hasVariants = Array.isArray(product.variants) && product.variants.length > 0;
        const hasVariantRestock =
          hasVariants && reqList.some((r) => Boolean(r.variantId || r.variantName));

        if (hasVariantRestock && product.variants) {
          const updatedVariants = product.variants.map((v) => ({ ...v }));
          const logRows: Array<{
            variantId: string;
            variantName: string;
            prevStock: number;
            newStock: number;
          }> = [];
          let fallbackProductQty = 0;
          let latestCost = product.costPrice;

          for (const req of reqList) {
            latestCost = req.unitCost;
            const vIdx = findVariantMatchIndex(updatedVariants, req.variantId, req.variantName);
            if (vIdx >= 0) {
              const targetVar = updatedVariants[vIdx];
              const prevVarStock =
                typeof targetVar.stock === 'number' && Number.isFinite(targetVar.stock)
                  ? Math.max(0, Number(targetVar.stock))
                  : 0;
              const nextVarStock = Math.min(
                10000000,
                Number((prevVarStock + req.qty).toFixed(2))
              );
              updatedVariants[vIdx] = {
                ...targetVar,
                stock: nextVarStock,
                costPrice: req.unitCost,
              };
              logRows.push({
                variantId: targetVar.id,
                variantName: targetVar.name,
                prevStock: prevVarStock,
                newStock: nextVarStock,
              });
            } else {
              fallbackProductQty = Number((fallbackProductQty + req.qty).toFixed(2));
            }
          }

          const prevParentStock = Number(product.stock ?? 0);
          const nextParentStock = hasVariantStockTracking({ variants: updatedVariants })
            ? Math.min(10000000, recomputeParentStockFromVariants(updatedVariants, prevParentStock))
            : Math.min(10000000, Number((prevParentStock + fallbackProductQty).toFixed(2)));

          batch.update(doc(db, 'stores', store.id, 'products', prodId), {
            stock: nextParentStock,
            costPrice: latestCost,
            variants: updatedVariants,
            updatedAt: serverTimestamp(),
          });

          logRows.forEach((lr) => {
            const logId = generateSafeId('stk');
            batch.set(doc(db, 'stores', store.id, 'stockLogs', logId), {
              ownerId,
              storeId: store.id,
              productId: prodId,
              productName: product.name.slice(0, BLUEPRINT_LIMITS.PRODUCT_NAME_MAX),
              variantId: lr.variantId.slice(0, 128),
              variantName: lr.variantName.slice(0, BLUEPRINT_LIMITS.VARIANT_NAME_MAX),
              change: Number((lr.newStock - lr.prevStock).toFixed(2)),
              previousStock: lr.prevStock,
              newStock: lr.newStock,
              reason: 'restock',
              note: `Purchase Bill ${cleanBillNo} (${supplier.name}) · ${lr.variantName}`.slice(
                0,
                BLUEPRINT_LIMITS.STOCK_NOTE_MAX
              ),
              createdAt: serverTimestamp(),
            });
          });
        } else {
          const totalQty = reqList.reduce((acc, r) => acc + r.qty, 0);
          const latestCost = reqList[reqList.length - 1]?.unitCost ?? product.costPrice;
          const prevStock = Number(product.stock ?? 0);
          const newStock = Math.min(10000000, Number((prevStock + totalQty).toFixed(2)));
          batch.update(doc(db, 'stores', store.id, 'products', prodId), {
            stock: newStock,
            costPrice: latestCost,
            updatedAt: serverTimestamp(),
          });
          const logId = generateSafeId('stk');
          batch.set(doc(db, 'stores', store.id, 'stockLogs', logId), {
            ownerId,
            storeId: store.id,
            productId: prodId,
            productName: product.name.slice(0, BLUEPRINT_LIMITS.PRODUCT_NAME_MAX),
            change: Number((newStock - prevStock).toFixed(2)),
            previousStock: prevStock,
            newStock,
            reason: 'restock',
            note: `Purchase Bill ${cleanBillNo} (${supplier.name})`.slice(
              0,
              BLUEPRINT_LIMITS.STOCK_NOTE_MAX
            ),
            createdAt: serverTimestamp(),
          });
        }
      }

      await commitFirestoreWrite(() => batch.commit());
      setBillModalOpen(false);

      if (printAfter) {
        onPrintJob({
          type: 'purchase_bill',
          bill: {
            id: billId,
            ...billPayload,
            createdAt: null,
            updatedAt: null,
          },
        });
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, billPath);
    } finally {
      setBillBusy(false);
    }
  };

  // ── Void Purchase Bill Handler ─────────────────────────────────────────────
  const handleVoidPurchaseBill = async (bill: PurchaseBill) => {
    if (bill.status !== 'recorded') return;
    setVoidError(null);
    setVoidingBill(true);

    const path = `stores/${store.id}/purchaseBills/${bill.id}`;
    try {
      const batch = writeBatch(db);
      batch.update(doc(db, 'stores', store.id, 'purchaseBills', bill.id), {
        status: 'voided',
        updatedAt: serverTimestamp(),
      });

      const supplier = suppliers.find((s) => s.id === bill.supplierId);
      if (supplier) {
        const nextPayable = Math.max(
          0,
          Number(((supplier.payableBalance ?? 0) - bill.balanceDue).toFixed(2))
        );
        const nextTotalPurchased = Math.max(
          0,
          Number(((supplier.totalPurchased ?? 0) - bill.total).toFixed(2))
        );
        const nextTotalPaid = Math.max(
          0,
          Number(((supplier.totalPaid ?? 0) - bill.paidAmount).toFixed(2))
        );
        const nextBillCount = Math.max(0, (supplier.billCount ?? 0) - 1);

        batch.update(doc(db, 'stores', store.id, 'suppliers', supplier.id), {
          payableBalance: nextPayable,
          totalPurchased: nextTotalPurchased,
          totalPaid: nextTotalPaid,
          billCount: nextBillCount,
          updatedAt: serverTimestamp(),
        });

        const reversalAmt = bill.total > 0 ? bill.total : bill.balanceDue;
        if (reversalAmt > 0) {
          const adjId = generateSafeId('spay');
          batch.set(doc(db, 'stores', store.id, 'supplierPayments', adjId), {
            ownerId,
            storeId: store.id,
            supplierId: supplier.id,
            supplierName: supplier.name.slice(0, BLUEPRINT_LIMITS.SUPPLIER_NAME_MAX),
            dateKey: todayKey,
            type: 'adjustment',
            amount: Number(reversalAmt.toFixed(2)),
            balanceAfter: nextPayable,
            billId: bill.id,
            billNumber: bill.billNumber.slice(0, BLUEPRINT_LIMITS.BILL_NUMBER_MAX),
            note: `Voided Bill ${bill.billNumber} (Reversed due ${formatMoney(
              bill.balanceDue,
              store.currency
            )})`.slice(0, BLUEPRINT_LIMITS.LEDGER_NOTE_MAX),
            createdAt: serverTimestamp(),
          });
        }
      }

      // Reverse synced catalog stock (variant-aware)
      const reverseByProduct = new Map<
        string,
        Array<{ variantId?: string; variantName?: string; qty: number }>
      >();
      for (const it of bill.items) {
        if (!it.productId || !it.stockUpdated) continue;
        const list = reverseByProduct.get(it.productId) ?? [];
        const vKey = `${(it.variantId || '').toLowerCase()}::${(it.variantName || '').toLowerCase()}`;
        const existing = list.find(
          (e) =>
            `${(e.variantId || '').toLowerCase()}::${(e.variantName || '').toLowerCase()}` === vKey
        );
        if (existing) {
          existing.qty = Number((existing.qty + it.quantity).toFixed(2));
        } else {
          list.push({
            variantId: it.variantId,
            variantName: it.variantName,
            qty: it.quantity,
          });
        }
        reverseByProduct.set(it.productId, list);
      }

      for (const [prodId, reqList] of reverseByProduct.entries()) {
        const product = products.find((p) => p.id === prodId);
        if (!product) continue;

        const hasVariants = Array.isArray(product.variants) && product.variants.length > 0;
        const hasVariantReverse =
          hasVariants && reqList.some((r) => Boolean(r.variantId || r.variantName));

        if (hasVariantReverse && product.variants) {
          const updatedVariants = product.variants.map((v) => ({ ...v }));
          const logRows: Array<{
            variantId: string;
            variantName: string;
            prevStock: number;
            newStock: number;
          }> = [];
          let fallbackQty = 0;

          for (const req of reqList) {
            const vIdx = findVariantMatchIndex(updatedVariants, req.variantId, req.variantName);
            if (vIdx >= 0) {
              const targetVar = updatedVariants[vIdx];
              const prevVarStock =
                typeof targetVar.stock === 'number' && Number.isFinite(targetVar.stock)
                  ? Math.max(0, Number(targetVar.stock))
                  : 0;
              const nextVarStock = Math.max(0, Number((prevVarStock - req.qty).toFixed(2)));
              updatedVariants[vIdx] = { ...targetVar, stock: nextVarStock };
              logRows.push({
                variantId: targetVar.id,
                variantName: targetVar.name,
                prevStock: prevVarStock,
                newStock: nextVarStock,
              });
            } else {
              fallbackQty = Number((fallbackQty + req.qty).toFixed(2));
            }
          }

          const prevParentStock = Number(product.stock ?? 0);
          const nextParentStock = hasVariantStockTracking({ variants: updatedVariants })
            ? Math.min(10000000, recomputeParentStockFromVariants(updatedVariants, prevParentStock))
            : Math.max(0, Number((prevParentStock - fallbackQty).toFixed(2)));

          batch.update(doc(db, 'stores', store.id, 'products', prodId), {
            stock: nextParentStock,
            variants: updatedVariants,
            updatedAt: serverTimestamp(),
          });

          logRows.forEach((lr) => {
            const logId = generateSafeId('stk');
            batch.set(doc(db, 'stores', store.id, 'stockLogs', logId), {
              ownerId,
              storeId: store.id,
              productId: prodId,
              productName: product.name.slice(0, BLUEPRINT_LIMITS.PRODUCT_NAME_MAX),
              variantId: lr.variantId.slice(0, 128),
              variantName: lr.variantName.slice(0, BLUEPRINT_LIMITS.VARIANT_NAME_MAX),
              change: Number((lr.newStock - lr.prevStock).toFixed(2)),
              previousStock: lr.prevStock,
              newStock: lr.newStock,
              reason: 'adjustment',
              note: `Voided Purchase Bill ${bill.billNumber} · ${lr.variantName}`.slice(
                0,
                BLUEPRINT_LIMITS.STOCK_NOTE_MAX
              ),
              createdAt: serverTimestamp(),
            });
          });
        } else {
          const totalQty = reqList.reduce((acc, r) => acc + r.qty, 0);
          const prevStock = Number(product.stock ?? 0);
          const newStock = Math.max(0, Number((prevStock - totalQty).toFixed(2)));
          batch.update(doc(db, 'stores', store.id, 'products', prodId), {
            stock: newStock,
            updatedAt: serverTimestamp(),
          });
          const logId = generateSafeId('stk');
          batch.set(doc(db, 'stores', store.id, 'stockLogs', logId), {
            ownerId,
            storeId: store.id,
            productId: prodId,
            productName: product.name.slice(0, BLUEPRINT_LIMITS.PRODUCT_NAME_MAX),
            change: Number((newStock - prevStock).toFixed(2)),
            previousStock: prevStock,
            newStock,
            reason: 'adjustment',
            note: `Voided Purchase Bill ${bill.billNumber}`.slice(
              0,
              BLUEPRINT_LIMITS.STOCK_NOTE_MAX
            ),
            createdAt: serverTimestamp(),
          });
        }
      }

      await commitFirestoreWrite(() => batch.commit());
      setConfirmVoidBillId(null);
      setSelectedBillId(null);
    } catch (err) {
      setVoidError(err instanceof Error ? err.message : 'Unable to void purchase bill.');
      handleFirestoreError(err, OperationType.UPDATE, path);
    } finally {
      setVoidingBill(false);
    }
  };

  const buildSupplierWhatsAppUrl = (sup: Supplier) => {
    const waDigits = formatWhatsAppDigits(sup.phone, store.currency);
    const bal = formatMoney(sup.payableBalance ?? 0, store.currency);
    const msg = `Assalam-o-Alaikum ${sup.contactPerson || sup.name},\n\nAccount update from *${store.name}*:\nTotal Purchased: ${formatMoney(
      sup.totalPurchased ?? 0,
      store.currency
    )}\nTotal Paid: ${formatMoney(sup.totalPaid ?? 0, store.currency)}\nRemaining Payable Balance: *${bal}*.`;
    return `https://wa.me/${waDigits}?text=${encodeURIComponent(msg)}`;
  };

  const formatBillPayLabel = (b: PurchaseBill) => {
    if (b.paymentMethod === 'credit') {
      return b.paidAmount > 0
        ? `Partial (${(b.initialPaymentMethod ?? 'cash').replace('_', '/').toUpperCase()} + Credit)`
        : 'Credit / Payable';
    }
    return b.paymentMethod === 'bank_qr' ? 'Bank / QR' : b.paymentMethod.toUpperCase();
  };

  return (
    <div className="space-y-6">
      {/* 4-Card Summary Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">Total Supplier Payable</div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-amber-700 dark:text-amber-400">
            {formatMoney(summary.totalPayable, store.currency)}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            {summary.suppliersWithDue} supplier{summary.suppliersWithDue === 1 ? '' : 's'} with due balance
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">Active Suppliers</div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
            {summary.activeCount}
            <span className="text-sm font-normal text-slate-400"> / {summary.totalSuppliers}</span>
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Vendors &amp; wholesale parties
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">This Month&apos;s Purchases</div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
            {formatMoney(summary.monthPurchaseTotal, store.currency)}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            {summary.monthBillCount} recorded bill{summary.monthBillCount === 1 ? '' : 's'}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">Today Paid to Suppliers</div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-emerald-700 dark:text-emerald-400">
            {formatMoney(summary.todayPaidTotal, store.currency)}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            Cash from Drawer: {formatMoney(summary.todayCashPaidTotal, store.currency)}
          </div>
        </div>
      </div>

      {/* Main Workspace Section */}
      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
        {/* Header & Sub-tabs */}
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2">
              <Truck className="w-4 h-4 brand-text shrink-0" />
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Suppliers &amp; Purchase Bills
              </h2>
            </div>

            <div className="flex items-center gap-1 rounded-lg bg-slate-100 dark:bg-slate-800 p-1">
              {(
                [
                  { id: 'bills', label: `Purchase Bills (${purchaseBills.length})` },
                  { id: 'suppliers', label: `Suppliers & Khata (${suppliers.length})` },
                  { id: 'payments', label: 'Payment Ledger' },
                ] as const
              ).map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setSubTab(t.id)}
                  className={`px-3 py-1 text-xs font-medium rounded-md whitespace-nowrap cursor-pointer ${
                    subTab === t.id
                      ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-slate-100 shadow-xs'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() =>
                subTab === 'suppliers'
                  ? exportSuppliersCSV(store, filteredSuppliers)
                  : exportPurchaseBillsCSV(store, filteredBills)
              }
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Export CSV</span>
            </button>
            <button
              type="button"
              onClick={openAddSupplierModal}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap cursor-pointer"
            >
              <Building2 className="w-3.5 h-3.5" />
              <span>Add Supplier</span>
            </button>
            <button
              type="button"
              onClick={() => openNewBillModal()}
              className="inline-flex items-center gap-1.5 rounded-lg brand-bg px-3.5 py-1.5 text-xs font-semibold text-white whitespace-nowrap cursor-pointer"
            >
              <FilePlus2 className="w-3.5 h-3.5" />
              <span>New Purchase Bill</span>
            </button>
          </div>
        </div>

        {/* Sub-tab 1: Purchase Bills */}
        {subTab === 'bills' && (
          <>
            <div className="p-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3 bg-slate-50/70 dark:bg-slate-950/30">
              <div className="flex flex-wrap items-center gap-2">
                <div className="flex items-center gap-1 p-1 rounded-lg bg-slate-100 dark:bg-slate-800">
                  {(
                    [
                      { id: 'all', label: 'All Bills' },
                      { id: 'recorded', label: 'Recorded' },
                      { id: 'voided', label: 'Voided' },
                    ] as const
                  ).map((st) => (
                    <button
                      key={st.id}
                      type="button"
                      onClick={() => setBillStatusFilter(st.id)}
                      className={`px-2.5 py-1 text-xs font-medium rounded-md whitespace-nowrap cursor-pointer ${
                        billStatusFilter === st.id
                          ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-slate-100 shadow-xs'
                          : 'text-slate-600 dark:text-slate-400'
                      }`}
                    >
                      {st.label}
                    </button>
                  ))}
                </div>

                <select
                  value={billPayFilter}
                  onChange={(e) => setBillPayFilter(e.target.value as 'all' | 'due' | 'paid')}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-xs text-slate-800 dark:text-slate-200"
                >
                  <option value="all">All Payment Status</option>
                  <option value="due">Balance Due / Payable</option>
                  <option value="paid">Fully Paid</option>
                </select>
              </div>

              <div className="relative w-full sm:w-64">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={billSearch}
                  onChange={(e) => setBillSearch(e.target.value)}
                  placeholder="Search bill #, supplier, item..."
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 pl-8 pr-3 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                />
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 font-medium text-slate-500 dark:text-slate-400 bg-slate-50/80 dark:bg-slate-950/40">
                    <th className="py-3 px-4">Date &amp; Bill #</th>
                    <th className="py-3 px-4">Supplier</th>
                    <th className="py-3 px-4">Items / Sync</th>
                    <th className="py-3 px-4">Payment Mode</th>
                    <th className="py-3 px-4 text-right">Total Bill</th>
                    <th className="py-3 px-4 text-right">Paid Now</th>
                    <th className="py-3 px-4 text-right">Balance Due</th>
                    <th className="py-3 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {filteredBills.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="py-10 text-center text-sm text-slate-500 dark:text-slate-400">
                        {purchaseBills.length === 0
                          ? 'No purchase bills recorded yet. Click "New Purchase Bill" to record stock intake or vendor invoices.'
                          : 'No purchase bills match this filter.'}
                      </td>
                    </tr>
                  ) : (
                    filteredBills.map((b) => {
                      const isVoided = b.status === 'voided';
                      return (
                        <tr
                          key={b.id}
                          className={`hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors ${
                            isVoided ? 'opacity-60' : ''
                          }`}
                        >
                          <td className="py-3 px-4 whitespace-nowrap">
                            <div className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                              {b.billNumber}
                              {isVoided && (
                                <span className="ml-2 text-[10px] font-bold uppercase text-red-600 dark:text-red-400">
                                  VOIDED
                                </span>
                              )}
                            </div>
                            <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                              {b.dateKey}
                            </div>
                          </td>
                          <td className="py-3 px-4">
                            <div className="font-semibold text-slate-900 dark:text-slate-100">
                              {b.supplierName}
                            </div>
                            {b.note && (
                              <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate max-w-[200px]">
                                {b.note}
                              </div>
                            )}
                          </td>
                          <td className="py-3 px-4 text-slate-700 dark:text-slate-300">
                            <span className="font-mono">{b.items.length}</span> line
                            {b.items.length === 1 ? '' : 's'} · {b.itemCount} qty
                            {b.stockSynced && (
                              <span className="block text-[10px] text-emerald-700 dark:text-emerald-400">
                                Stock synced
                              </span>
                            )}
                          </td>
                          <td className="py-3 px-4 text-slate-700 dark:text-slate-300 whitespace-nowrap">
                            {formatBillPayLabel(b)}
                          </td>
                          <td className="py-3 px-4 text-right font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100 whitespace-nowrap">
                            {formatMoney(b.total, store.currency)}
                          </td>
                          <td className="py-3 px-4 text-right font-mono tabular-nums text-emerald-700 dark:text-emerald-400 whitespace-nowrap">
                            {formatMoney(b.paidAmount, store.currency)}
                          </td>
                          <td className="py-3 px-4 text-right font-mono tabular-nums font-bold whitespace-nowrap">
                            <span
                              className={
                                isVoided
                                  ? 'text-slate-400 line-through'
                                  : b.balanceDue > 0.009
                                  ? 'text-amber-700 dark:text-amber-400'
                                  : 'text-emerald-700 dark:text-emerald-400'
                              }
                            >
                              {formatMoney(b.balanceDue, store.currency)}
                            </span>
                          </td>
                          <td className="py-3 px-4 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => {
                                  setSelectedBillId(b.id);
                                  setConfirmVoidBillId(null);
                                  setVoidError(null);
                                }}
                                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2.5 py-1.5 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer"
                              >
                                <FileText className="w-3.5 h-3.5" />
                                <span>View</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => onPrintJob({ type: 'purchase_bill', bill: b })}
                                className="rounded-lg p-1.5 text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                                title="Print purchase bill"
                                aria-label={`Print bill ${b.billNumber}`}
                              >
                                <Printer className="w-3.5 h-3.5" />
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
          </>
        )}

        {/* Sub-tab 2: Suppliers & Khata */}
        {subTab === 'suppliers' && (
          <>
            <div className="p-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3 bg-slate-50/70 dark:bg-slate-950/30">
              <div className="flex items-center gap-1 p-1 rounded-lg bg-slate-100 dark:bg-slate-800">
                {(
                  [
                    { id: 'all', label: 'All Suppliers' },
                    { id: 'payable', label: 'Payable Pending' },
                    { id: 'settled', label: 'Clear / Settled' },
                  ] as const
                ).map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => setSupBalanceFilter(f.id)}
                    className={`px-3 py-1 text-xs font-medium rounded-md whitespace-nowrap cursor-pointer ${
                      supBalanceFilter === f.id
                        ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-slate-100 shadow-xs'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>

              <div className="relative w-full sm:w-64">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={supSearch}
                  onChange={(e) => setSupSearch(e.target.value)}
                  placeholder="Search supplier, phone, contact..."
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 pl-8 pr-3 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                />
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 font-medium text-slate-500 dark:text-slate-400 bg-slate-50/80 dark:bg-slate-950/40">
                    <th className="py-3 px-4">Supplier / Vendor</th>
                    <th className="py-3 px-4">Contact &amp; Phone</th>
                    <th className="py-3 px-4 text-right">Bills</th>
                    <th className="py-3 px-4 text-right">Total Purchased</th>
                    <th className="py-3 px-4 text-right">Total Paid</th>
                    <th className="py-3 px-4 text-right">Pending Payable</th>
                    <th className="py-3 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {filteredSuppliers.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-10 text-center text-sm text-slate-500 dark:text-slate-400">
                        {suppliers.length === 0
                          ? 'No suppliers added yet. Click "Add Supplier" above to create your first vendor.'
                          : 'No supplier matches this filter.'}
                      </td>
                    </tr>
                  ) : (
                    filteredSuppliers.map((sup) => {
                      const bal = Number(sup.payableBalance ?? 0);
                      return (
                        <tr
                          key={sup.id}
                          className={`hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors ${
                            !sup.active ? 'opacity-65' : ''
                          }`}
                        >
                          <td className="py-3 px-4">
                            <div className="font-semibold text-slate-900 dark:text-slate-100">
                              {sup.name}
                              {!sup.active && (
                                <span className="ml-2 text-[10px] uppercase text-slate-400">
                                  Inactive
                                </span>
                              )}
                            </div>
                            {(sup.address || sup.notes) && (
                              <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate max-w-[230px]">
                                {sup.address || sup.notes}
                              </div>
                            )}
                          </td>
                          <td className="py-3 px-4">
                            <div className="text-slate-700 dark:text-slate-300">
                              {sup.contactPerson || '—'}
                            </div>
                            {sup.phone && (
                              <div className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                                {sup.phone}
                              </div>
                            )}
                          </td>
                          <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-600 dark:text-slate-400">
                            {sup.billCount ?? 0}
                          </td>
                          <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300 whitespace-nowrap">
                            {formatMoney(sup.totalPurchased ?? 0, store.currency)}
                          </td>
                          <td className="py-3 px-4 text-right font-mono tabular-nums text-emerald-700 dark:text-emerald-400 whitespace-nowrap">
                            {formatMoney(sup.totalPaid ?? 0, store.currency)}
                          </td>
                          <td className="py-3 px-4 text-right font-mono tabular-nums font-bold whitespace-nowrap">
                            <span
                              className={
                                bal > 0.009
                                  ? 'text-amber-700 dark:text-amber-400'
                                  : 'text-emerald-700 dark:text-emerald-400'
                              }
                            >
                              {bal > 0.009 ? formatMoney(bal, store.currency) : 'Clear (0.00)'}
                            </span>
                          </td>
                          <td className="py-3 px-4 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1.5">
                              {bal > 0.009 && (
                                <button
                                  type="button"
                                  onClick={() => openPaySupplierModal(sup)}
                                  className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 px-2.5 py-1.5 text-[11px] font-semibold text-white cursor-pointer"
                                >
                                  <Banknote className="w-3.5 h-3.5" />
                                  <span>Pay</span>
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => openNewBillModal(sup.id)}
                                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2.5 py-1.5 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer"
                              >
                                <Plus className="w-3.5 h-3.5" />
                                <span>Bill</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setKhataSupplierId(sup.id);
                                  setManualOpen(false);
                                  setManualError(null);
                                }}
                                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-2.5 py-1.5 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer"
                              >
                                <BookOpen className="w-3.5 h-3.5" />
                                <span>Khata</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => openEditSupplierModal(sup)}
                                className="rounded-lg p-1.5 text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                                title="Edit supplier"
                                aria-label={`Edit ${sup.name}`}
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
          </>
        )}

        {/* Sub-tab 3: Supplier Payments & Khata Audit Ledger */}
        {subTab === 'payments' && (
          <>
            <div className="p-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3 bg-slate-50/70 dark:bg-slate-950/30">
              <div className="text-xs text-slate-600 dark:text-slate-300">
                Append-only log of supplier purchase bills, payments, opening payables, and void adjustments
              </div>
              <div className="relative w-full sm:w-64">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={ledgerSearch}
                  onChange={(e) => setLedgerSearch(e.target.value)}
                  placeholder="Search supplier, bill #, note..."
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 pl-8 pr-3 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                />
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-slate-800 font-medium text-slate-500 dark:text-slate-400 bg-slate-50/80 dark:bg-slate-950/40">
                    <th className="py-3 px-4">Date</th>
                    <th className="py-3 px-4">Supplier</th>
                    <th className="py-3 px-4">Type</th>
                    <th className="py-3 px-4">Ref / Note</th>
                    <th className="py-3 px-4">Mode</th>
                    <th className="py-3 px-4 text-right">Amount</th>
                    <th className="py-3 px-4 text-right">Balance After</th>
                    <th className="py-3 px-4 text-right">Slip</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {filteredPaymentsLedger.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="py-10 text-center text-sm text-slate-500 dark:text-slate-400">
                        No supplier ledger entries recorded yet.
                      </td>
                    </tr>
                  ) : (
                    filteredPaymentsLedger.map((entry) => {
                      const isPay = entry.type === 'payment';
                      const isAdj = entry.type === 'adjustment';
                      const supObj = suppliers.find((s) => s.id === entry.supplierId);
                      return (
                        <tr key={entry.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                          <td className="py-2.5 px-4 font-mono whitespace-nowrap text-slate-600 dark:text-slate-400">
                            {entry.dateKey}
                          </td>
                          <td className="py-2.5 px-4 font-semibold text-slate-900 dark:text-slate-100">
                            {entry.supplierName}
                          </td>
                          <td className="py-2.5 px-4 uppercase font-medium whitespace-nowrap">
                            <span
                              className={
                                isPay
                                  ? 'text-emerald-700 dark:text-emerald-400'
                                  : isAdj
                                  ? 'text-sky-700 dark:text-sky-400'
                                  : 'text-amber-700 dark:text-amber-400'
                              }
                            >
                              {entry.type === 'payment'
                                ? 'Payment'
                                : entry.type === 'purchase_bill'
                                ? 'Purchase Bill'
                                : entry.type === 'opening_balance'
                                ? 'Opening / Manual'
                                : 'Void Reversal'}
                            </span>
                          </td>
                          <td className="py-2.5 px-4 text-slate-600 dark:text-slate-300">
                            {[entry.billNumber, entry.note, entry.employeeName]
                              .filter(Boolean)
                              .join(' · ') || '—'}
                          </td>
                          <td className="py-2.5 px-4 uppercase text-slate-600 dark:text-slate-300 whitespace-nowrap">
                            {entry.paymentMethod ? entry.paymentMethod.replace('_', '/') : '—'}
                          </td>
                          <td
                            className={`py-2.5 px-4 text-right font-mono tabular-nums font-semibold whitespace-nowrap ${
                              isPay
                                ? 'text-emerald-700 dark:text-emerald-400'
                                : isAdj
                                ? 'text-sky-700 dark:text-sky-400'
                                : 'text-amber-700 dark:text-amber-400'
                            }`}
                          >
                            {isPay || isAdj ? '-' : '+'}
                            {formatMoney(entry.amount, store.currency)}
                          </td>
                          <td className="py-2.5 px-4 text-right font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100 whitespace-nowrap">
                            {formatMoney(entry.balanceAfter, store.currency)}
                          </td>
                          <td className="py-2.5 px-4 text-right whitespace-nowrap">
                            {supObj && (
                              <button
                                type="button"
                                onClick={() =>
                                  onPrintJob({ type: 'supplier_slip', supplier: supObj, entry })
                                }
                                className="inline-flex items-center gap-1 rounded-md border border-slate-200 dark:border-slate-700 px-2 py-1 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                              >
                                <Printer className="w-3 h-3" />
                                <span>Slip</span>
                              </button>
                            )}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>

      {/* ── Add / Edit Supplier Modal ──────────────────────────────────────── */}
      {supModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 p-4 overflow-y-auto"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 shadow-2xl my-auto space-y-4">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
              <h3 className="text-base font-bold font-display text-slate-900 dark:text-slate-100">
                {editingSupplier ? 'Edit Supplier Account' : 'Add Supplier / Vendor'}
              </h3>
              <button
                type="button"
                onClick={() => setSupModalOpen(false)}
                className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {supError && (
              <div className="rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 px-3 py-2 text-xs text-red-700 dark:text-red-300">
                {supError}
              </div>
            )}

            <form onSubmit={(e) => void handleSaveSupplier(e)} className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Supplier / Company Name *
                </label>
                <input
                  type="text"
                  required
                  maxLength={BLUEPRINT_LIMITS.SUPPLIER_NAME_MAX}
                  value={supName}
                  onChange={(e) => setSupName(e.target.value)}
                  placeholder="e.g. Al-Madina Wholesale / Metro Cash & Carry"
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Contact Person
                  </label>
                  <input
                    type="text"
                    maxLength={BLUEPRINT_LIMITS.SUPPLIER_NAME_MAX}
                    value={supContact}
                    onChange={(e) => setSupContact(e.target.value)}
                    placeholder="e.g. Tariq Mahmood"
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Phone / WhatsApp
                  </label>
                  <input
                    type="tel"
                    maxLength={BLUEPRINT_LIMITS.PHONE_MAX}
                    value={supPhone}
                    onChange={(e) => setSupPhone(e.target.value)}
                    placeholder="03001234567"
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-sm font-mono text-slate-900 dark:text-slate-100"
                  />
                </div>
              </div>

              {!editingSupplier && (
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Opening Payable Balance ({store.currency})
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="any"
                    value={supOpeningInput}
                    onChange={(e) => setSupOpeningInput(e.target.value)}
                    placeholder="0.00"
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-sm font-mono tabular-nums text-slate-900 dark:text-slate-100"
                  />
                </div>
              )}

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Address (Optional)
                </label>
                <input
                  type="text"
                  maxLength={BLUEPRINT_LIMITS.CUSTOMER_ADDRESS_MAX}
                  value={supAddress}
                  onChange={(e) => setSupAddress(e.target.value)}
                  placeholder="Market, Warehouse #, City..."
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
                  value={supNotes}
                  onChange={(e) => setSupNotes(e.target.value)}
                  placeholder="Weekly supply terms, bank IBAN..."
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                />
              </div>

              {editingSupplier && (
                <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer pt-1">
                  <input
                    type="checkbox"
                    checked={supActive}
                    onChange={(e) => setSupActive(e.target.checked)}
                    className="rounded border-slate-300"
                  />
                  <span>Supplier is active for new purchase bills</span>
                </label>
              )}

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setSupModalOpen(false)}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 px-3.5 py-2 text-xs font-medium text-slate-600 dark:text-slate-300 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={supBusy}
                  className="rounded-lg brand-bg px-4 py-2 text-xs font-semibold text-white disabled:opacity-60 cursor-pointer"
                >
                  {supBusy
                    ? 'Saving...'
                    : editingSupplier
                    ? 'Save Supplier'
                    : 'Create Supplier'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ── Pay Supplier Modal ─────────────────────────────────────────────── */}
      {paySupplier && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 p-4 overflow-y-auto"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 shadow-2xl my-auto space-y-4">
            <div className="flex items-start justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
              <div>
                <h3 className="text-base font-bold font-display text-slate-900 dark:text-slate-100">
                  Pay Supplier Payable
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {paySupplier.name}
                  {paySupplier.phone ? (
                    <>
                      {' · '}
                      <span className="font-mono">{paySupplier.phone}</span>
                    </>
                  ) : null}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPaySupplier(null)}
                className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="rounded-lg border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/30 p-3 flex items-center justify-between text-xs">
              <span className="font-medium text-amber-900 dark:text-amber-200">
                Pending Supplier Payable
              </span>
              <span className="text-base font-bold font-mono tabular-nums text-amber-900 dark:text-amber-300">
                {formatMoney(paySupplier.payableBalance ?? 0, store.currency)}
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
                  Amount Paid ({store.currency}) *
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
                    { label: 'Full', val: Number((paySupplier.payableBalance ?? 0).toFixed(2)) },
                    {
                      label: '50%',
                      val: Number(((paySupplier.payableBalance ?? 0) / 2).toFixed(2)),
                    },
                    { label: '5,000', val: 5000 },
                    { label: '10,000', val: 10000 },
                  ]
                    .filter((q) => q.val > 0 && q.val <= (paySupplier.payableBalance ?? 0) + 0.01)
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
                  Paid From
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
                  <p className="text-[11px] text-amber-700 dark:text-amber-400 mt-1">
                    Cash payout automatically deducts from your open Cash Drawer shift.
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
                    Paid By (Staff)
                  </label>
                  <select
                    value={payEmployeeId}
                    onChange={(e) => setPayEmployeeId(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100"
                  >
                    <option value="">Owner / Counter</option>
                    {activeEmployees.map((emp) => (
                      <option key={emp.id} value={emp.id}>
                        {emp.name} ({emp.role})
                      </option>
                    ))}
                  </select>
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
                  placeholder="Cheque #, Meezan transfer ref, weekly bill..."
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100"
                />
              </div>

              {parsedPayAmount > 0 && (
                <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3 py-2 flex items-center justify-between text-xs">
                  <span className="text-slate-600 dark:text-slate-400">Balance After Payment</span>
                  <span className="font-mono font-bold text-slate-900 dark:text-slate-100">
                    {formatMoney(
                      Math.max(0, (paySupplier.payableBalance ?? 0) - parsedPayAmount),
                      store.currency
                    )}
                  </span>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  disabled={payBusy}
                  onClick={() => void handleSaveSupplierPayment(false)}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-60 cursor-pointer"
                >
                  Save Payment
                </button>
                <button
                  type="button"
                  disabled={payBusy}
                  onClick={() => void handleSaveSupplierPayment(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg brand-bg px-4 py-2 text-xs font-semibold text-white disabled:opacity-60 cursor-pointer"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>{payBusy ? 'Saving...' : 'Save & Print Slip'}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── Supplier Khata / Ledger Modal ──────────────────────────────────── */}
      {khataSupplier && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 p-4 overflow-y-auto"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-3xl rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-2xl my-auto overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-base font-bold font-display text-slate-900 dark:text-slate-100">
                  {khataSupplier.name} — Supplier Khata
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {[khataSupplier.contactPerson, khataSupplier.phone, khataSupplier.address]
                    .filter(Boolean)
                    .join(' · ') || 'Vendor Account'}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {khataSupplier.phone && (
                  <a
                    href={buildSupplierWhatsAppUrl(khataSupplier)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white whitespace-nowrap"
                  >
                    <MessageCircle className="w-3.5 h-3.5" />
                    <span>WhatsApp Statement</span>
                  </a>
                )}
                {(khataSupplier.payableBalance ?? 0) > 0.009 && (
                  <button
                    type="button"
                    onClick={() => openPaySupplierModal(khataSupplier)}
                    className="inline-flex items-center gap-1.5 rounded-lg brand-bg px-3 py-1.5 text-xs font-semibold text-white whitespace-nowrap cursor-pointer"
                  >
                    <Banknote className="w-3.5 h-3.5" />
                    <span>Pay Payable</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setManualOpen((v) => !v)}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add Payable</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setKhataSupplierId(null);
                    setManualOpen(false);
                  }}
                  className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="p-5 space-y-4 max-h-[75vh] overflow-y-auto">
              <div className="grid grid-cols-3 gap-3">
                <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3">
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">Total Purchased</div>
                  <div className="mt-0.5 text-sm font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                    {formatMoney(khataSupplier.totalPurchased ?? 0, store.currency)}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3">
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">Total Paid</div>
                  <div className="mt-0.5 text-sm font-bold font-mono tabular-nums text-emerald-700 dark:text-emerald-400">
                    {formatMoney(khataSupplier.totalPaid ?? 0, store.currency)}
                  </div>
                </div>
                <div className="rounded-lg border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/30 p-3">
                  <div className="text-[11px] text-amber-800 dark:text-amber-300">Pending Payable</div>
                  <div className="mt-0.5 text-sm font-bold font-mono tabular-nums text-amber-900 dark:text-amber-200">
                    {formatMoney(khataSupplier.payableBalance ?? 0, store.currency)}
                  </div>
                </div>
              </div>

              {manualOpen && (
                <form
                  onSubmit={(e) => void handleAddManualPayable(e)}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 p-4 space-y-3"
                >
                  <div className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                    Add Manual / Previous Payable Balance
                  </div>
                  {manualError && (
                    <div className="text-xs text-red-600 dark:text-red-400">{manualError}</div>
                  )}
                  <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end">
                    <div className="sm:col-span-3">
                      <label className="block text-[11px] text-slate-600 dark:text-slate-400 mb-1">
                        Amount ({store.currency})
                      </label>
                      <input
                        type="number"
                        min="0.01"
                        step="any"
                        required
                        value={manualAmountInput}
                        onChange={(e) => setManualAmountInput(e.target.value)}
                        className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100"
                      />
                    </div>
                    <div className="sm:col-span-3">
                      <label className="block text-[11px] text-slate-600 dark:text-slate-400 mb-1">
                        Date
                      </label>
                      <input
                        type="date"
                        required
                        value={manualDateKey}
                        onChange={(e) => setManualDateKey(e.target.value)}
                        className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100"
                      />
                    </div>
                    <div className="sm:col-span-4">
                      <label className="block text-[11px] text-slate-600 dark:text-slate-400 mb-1">
                        Note
                      </label>
                      <input
                        type="text"
                        maxLength={BLUEPRINT_LIMITS.LEDGER_NOTE_MAX}
                        value={manualNote}
                        onChange={(e) => setManualNote(e.target.value)}
                        placeholder="Old register balance..."
                        className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <button
                        type="submit"
                        disabled={manualBusy}
                        className="w-full rounded-lg brand-bg px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-60 cursor-pointer"
                      >
                        {manualBusy ? '...' : 'Add'}
                      </button>
                    </div>
                  </div>
                </form>
              )}

              <div className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-lg">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-slate-500 dark:text-slate-400">
                      <th className="py-2.5 px-3">Date</th>
                      <th className="py-2.5 px-3">Type</th>
                      <th className="py-2.5 px-3">Bill / Note</th>
                      <th className="py-2.5 px-3 text-right">Amount</th>
                      <th className="py-2.5 px-3 text-right">Balance</th>
                      <th className="py-2.5 px-3 text-right">Slip</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {selectedKhataEntries.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="py-8 text-center text-slate-500 dark:text-slate-400">
                          No Khata history recorded for this supplier yet.
                        </td>
                      </tr>
                    ) : (
                      selectedKhataEntries.map((entry) => {
                        const isPay = entry.type === 'payment';
                        const isAdj = entry.type === 'adjustment';
                        return (
                          <tr key={entry.id}>
                            <td className="py-2 px-3 font-mono whitespace-nowrap text-slate-600 dark:text-slate-400">
                              {entry.dateKey}
                            </td>
                            <td className="py-2 px-3 uppercase font-medium whitespace-nowrap">
                              <span
                                className={
                                  isPay
                                    ? 'text-emerald-700 dark:text-emerald-400'
                                    : isAdj
                                    ? 'text-sky-700 dark:text-sky-400'
                                    : 'text-amber-700 dark:text-amber-400'
                                }
                              >
                                {entry.type === 'payment'
                                  ? `Paid (${(entry.paymentMethod ?? 'cash').replace('_', '/')})`
                                  : entry.type === 'purchase_bill'
                                  ? 'Purchase Bill'
                                  : entry.type === 'opening_balance'
                                  ? 'Opening / Manual'
                                  : 'Void Adjustment'}
                              </span>
                            </td>
                            <td className="py-2 px-3 text-slate-700 dark:text-slate-300">
                              {[entry.billNumber, entry.note, entry.employeeName]
                                .filter(Boolean)
                                .join(' · ') || '—'}
                            </td>
                            <td
                              className={`py-2 px-3 text-right font-mono tabular-nums font-semibold whitespace-nowrap ${
                                isPay
                                  ? 'text-emerald-700 dark:text-emerald-400'
                                  : isAdj
                                  ? 'text-sky-700 dark:text-sky-400'
                                  : 'text-amber-700 dark:text-amber-400'
                              }`}
                            >
                              {isPay || isAdj ? '-' : '+'}
                              {formatMoney(entry.amount, store.currency)}
                            </td>
                            <td className="py-2 px-3 text-right font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100 whitespace-nowrap">
                              {formatMoney(entry.balanceAfter, store.currency)}
                            </td>
                            <td className="py-2 px-3 text-right whitespace-nowrap">
                              <button
                                type="button"
                                onClick={() =>
                                  onPrintJob({
                                    type: 'supplier_slip',
                                    supplier: khataSupplier,
                                    entry,
                                  })
                                }
                                className="rounded-md border border-slate-200 dark:border-slate-700 px-2 py-1 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                              >
                                <Printer className="w-3 h-3 inline mr-1" />
                                Slip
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
        </div>
      )}

      {/* ── New Purchase Bill Modal ────────────────────────────────────────── */}
      {billModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 p-3 sm:p-4 overflow-y-auto"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-4xl rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-2xl my-auto overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
              <div>
                <h3 className="text-base font-bold font-display text-slate-900 dark:text-slate-100">
                  Record Purchase Bill (Stock / Supplies Intake)
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Add catalog products to auto-restock &amp; update cost prices, or add custom raw material lines
                </p>
              </div>
              <button
                type="button"
                onClick={() => setBillModalOpen(false)}
                className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 max-h-[82vh] overflow-y-auto">
              {billError && (
                <div className="rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 px-3.5 py-2.5 text-xs text-red-700 dark:text-red-300">
                  {billError}
                </div>
              )}

              {/* Supplier, Bill # & Date */}
              <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end">
                <div className="sm:col-span-5">
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-xs font-medium text-slate-700 dark:text-slate-300">
                      Supplier / Vendor *
                    </label>
                    <button
                      type="button"
                      onClick={openAddSupplierModal}
                      className="text-[11px] font-semibold brand-text hover:underline cursor-pointer"
                    >
                      + New Supplier
                    </button>
                  </div>
                  <select
                    value={billSupplierId}
                    onChange={(e) => setBillSupplierId(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100"
                  >
                    <option value="">-- Select Supplier --</option>
                    {suppliers.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                        {!s.active ? ' (Inactive)' : ''}
                        {(s.payableBalance ?? 0) > 0
                          ? ` — Due ${formatMoney(s.payableBalance, store.currency)}`
                          : ''}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="sm:col-span-4">
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Purchase Bill / Ref # *
                  </label>
                  <input
                    type="text"
                    maxLength={BLUEPRINT_LIMITS.BILL_NUMBER_MAX}
                    value={billNumberInput}
                    onChange={(e) => setBillNumberInput(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-xs font-mono text-slate-900 dark:text-slate-100"
                  />
                </div>

                <div className="sm:col-span-3">
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Bill Date *
                  </label>
                  <input
                    type="date"
                    value={billDateKey}
                    onChange={(e) => setBillDateKey(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-xs font-mono text-slate-900 dark:text-slate-100"
                  />
                </div>
              </div>

              {/* Quick Catalog Product Picker */}
              <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 p-3 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                    <PackagePlus className="w-3.5 h-3.5 brand-text" />
                    <span>Add Item from Catalog (Auto-updates Inventory &amp; Cost)</span>
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      setBillLines((prev) =>
                        prev.length < BLUEPRINT_LIMITS.SALE_ITEMS_MAX
                          ? [...prev, createEmptyCustomLine()]
                          : prev
                      )
                    }
                    className="inline-flex items-center gap-1 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                  >
                    <Plus className="w-3 h-3" />
                    <span>Add Custom / Raw Material Line</span>
                  </button>
                </div>

                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={billProductSearch}
                    onChange={(e) => setBillProductSearch(e.target.value)}
                    placeholder="Search catalog product by name, SKU, or barcode to add..."
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 pl-8 pr-3 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                  />
                </div>

                {matchingCatalogProducts.length > 0 && (
                  <div className="space-y-2">
                    <div className="flex flex-wrap gap-1.5">
                      {matchingCatalogProducts.map((p) => {
                        const hasVars = Array.isArray(p.variants) && p.variants.length > 0;
                        const isExpanded = expandedCatalogProductId === p.id;
                        return (
                          <button
                            key={p.id}
                            type="button"
                            onClick={() => {
                              if (hasVars) {
                                setExpandedCatalogProductId(isExpanded ? null : p.id);
                              } else {
                                addCatalogProductToBill(p);
                              }
                            }}
                            className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px] cursor-pointer ${
                              isExpanded
                                ? 'brand-border brand-soft-bg brand-text font-semibold'
                                : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-800 dark:text-slate-200 hover:border-slate-400'
                            }`}
                          >
                            <Plus className="w-3 h-3 brand-text shrink-0" />
                            <span className="font-medium truncate max-w-[160px]">{p.name}</span>
                            {hasVars ? (
                              <span className="font-mono text-[10px] brand-text">
                                ({p.variants!.length} variants)
                              </span>
                            ) : (
                              <span className="font-mono text-slate-400">
                                {formatMoney(p.costPrice, store.currency)}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>

                    {(() => {
                      const expandedProd = matchingCatalogProducts.find(
                        (p) => p.id === expandedCatalogProductId
                      );
                      if (!expandedProd || !expandedProd.variants?.length) return null;
                      return (
                        <div className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-2.5 space-y-1.5">
                          <div className="flex items-center justify-between gap-2 text-[11px]">
                            <span className="font-semibold text-slate-800 dark:text-slate-200">
                              Select variant of {expandedProd.name}:
                            </span>
                            <button
                              type="button"
                              onClick={() => setExpandedCatalogProductId(null)}
                              className="text-slate-400 hover:text-slate-600 cursor-pointer"
                            >
                              Close
                            </button>
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            {expandedProd.variants.map((v) => {
                              const vCost =
                                v.costPrice && v.costPrice > 0
                                  ? v.costPrice
                                  : expandedProd.costPrice;
                              return (
                                <button
                                  key={v.id}
                                  type="button"
                                  onClick={() => addCatalogProductToBill(expandedProd, v)}
                                  className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2.5 py-1 text-[11px] text-slate-800 dark:text-slate-200 hover:border-slate-400 cursor-pointer"
                                >
                                  <Plus className="w-3 h-3 brand-text shrink-0" />
                                  <span className="font-semibold">{v.name}</span>
                                  {typeof v.stock === 'number' && (
                                    <span className="font-mono text-[10px] text-slate-500">
                                      ({v.stock} {expandedProd.unit})
                                    </span>
                                  )}
                                  <span className="font-mono text-slate-400">
                                    {formatMoney(vCost, store.currency)}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })()}
                  </div>
                )}
              </div>

              {/* Line Items Table */}
              <div className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-lg">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-slate-500 dark:text-slate-400">
                      <th className="py-2 px-3">Item / Supply Description</th>
                      <th className="py-2 px-2 w-20">Unit</th>
                      <th className="py-2 px-2 w-24 text-right">Qty</th>
                      <th className="py-2 px-2 w-28 text-right">Unit Cost</th>
                      <th className="py-2 px-2 w-24 text-center">Restock?</th>
                      <th className="py-2 px-3 w-28 text-right">Line Total</th>
                      <th className="py-2 px-2 w-10"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {billLines.map((line) => {
                      const q = Number(line.quantity);
                      const c = Number(line.unitCost);
                      const rowTotal =
                        Number.isFinite(q) && q > 0 && Number.isFinite(c) && c >= 0
                          ? q * c
                          : 0;
                      return (
                        <tr key={line.key}>
                          <td className="py-2 px-3">
                            <input
                              type="text"
                              maxLength={BLUEPRINT_LIMITS.PRODUCT_NAME_MAX}
                              value={line.name}
                              onChange={(e) => updateBillLine(line.key, { name: e.target.value })}
                              placeholder="Item or raw material name"
                              className="w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1 text-xs text-slate-900 dark:text-slate-100"
                            />
                            {line.variantName && (
                              <div className="mt-0.5 text-[10px] font-medium brand-text">
                                Variant: {line.variantName}
                                {line.sku ? ` · ${line.sku}` : ''}
                              </div>
                            )}
                          </td>
                          <td className="py-2 px-2">
                            <input
                              type="text"
                              maxLength={BLUEPRINT_LIMITS.UNIT_MAX}
                              value={line.unit}
                              onChange={(e) => updateBillLine(line.key, { unit: e.target.value })}
                              className="w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1 text-xs text-slate-900 dark:text-slate-100"
                            />
                          </td>
                          <td className="py-2 px-2">
                            <input
                              type="number"
                              min="0.01"
                              step="any"
                              value={line.quantity}
                              onChange={(e) => updateBillLine(line.key, { quantity: e.target.value })}
                              className="w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1 text-xs font-mono text-right text-slate-900 dark:text-slate-100"
                            />
                          </td>
                          <td className="py-2 px-2">
                            <input
                              type="number"
                              min="0"
                              step="any"
                              value={line.unitCost}
                              onChange={(e) => updateBillLine(line.key, { unitCost: e.target.value })}
                              placeholder="0.00"
                              className="w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1 text-xs font-mono text-right text-slate-900 dark:text-slate-100"
                            />
                          </td>
                          <td className="py-2 px-2 text-center">
                            {line.productId ? (
                              <input
                                type="checkbox"
                                checked={line.stockUpdated}
                                onChange={(e) =>
                                  updateBillLine(line.key, { stockUpdated: e.target.checked })
                                }
                                title="Increase product stock & update cost price"
                                className="rounded border-slate-300 cursor-pointer"
                              />
                            ) : (
                              <span className="text-[10px] text-slate-400">Custom</span>
                            )}
                          </td>
                          <td className="py-2 px-3 text-right font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100 whitespace-nowrap">
                            {formatMoney(rowTotal, store.currency)}
                          </td>
                          <td className="py-2 px-2 text-right">
                            <button
                              type="button"
                              onClick={() => removeBillLine(line.key)}
                              className="rounded p-1 text-slate-400 hover:text-red-600 dark:hover:text-red-400 cursor-pointer"
                              aria-label="Remove line"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* Totals & Payment Split */}
              <div className="grid grid-cols-1 md:grid-cols-12 gap-4 pt-1">
                <div className="md:col-span-7 space-y-3">
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                        Supplier Discount ({store.currency})
                      </label>
                      <input
                        type="number"
                        min="0"
                        step="any"
                        value={billDiscountInput}
                        onChange={(e) => setBillDiscountInput(e.target.value)}
                        className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                        Freight / Loading ({store.currency})
                      </label>
                      <input
                        type="number"
                        min="0"
                        step="any"
                        value={billChargesInput}
                        onChange={(e) => setBillChargesInput(e.target.value)}
                        className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Payment Mode *
                    </label>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                      {(
                        [
                          { id: 'cash', label: 'Cash Paid' },
                          { id: 'bank_qr', label: 'Bank / QR' },
                          { id: 'card', label: 'Card' },
                          { id: 'credit', label: 'Credit / Partial' },
                        ] as const
                      ).map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => setBillPayMode(m.id)}
                          className={`rounded-lg border py-2 px-2 text-xs font-medium cursor-pointer ${
                            billPayMode === m.id
                              ? 'brand-border brand-soft-bg brand-text font-semibold'
                              : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300'
                          }`}
                        >
                          {m.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {billPayMode === 'credit' && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 rounded-lg border border-amber-200 dark:border-amber-900/60 bg-amber-50/70 dark:bg-amber-950/20 p-3">
                      <div>
                        <label className="block text-[11px] font-medium text-slate-700 dark:text-slate-300 mb-1">
                          Paid Now ({store.currency})
                        </label>
                        <input
                          type="number"
                          min="0"
                          step="any"
                          value={billPaidNowInput}
                          onChange={(e) => setBillPaidNowInput(e.target.value)}
                          className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-medium text-slate-700 dark:text-slate-300 mb-1">
                          Paid Via
                        </label>
                        <select
                          value={billInitialMethod}
                          onChange={(e) =>
                            setBillInitialMethod(e.target.value as ExpensePaymentMethod)
                          }
                          className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                        >
                          <option value="cash">Cash (From Drawer)</option>
                          <option value="bank_qr">Bank / QR</option>
                          <option value="card">Card</option>
                        </select>
                      </div>
                    </div>
                  )}

                  {(billPayMode === 'cash' ||
                    (billPayMode === 'credit' &&
                      billInitialMethod === 'cash' &&
                      draftBillCalc.paidAmount > 0)) && (
                    <p className="text-[11px] text-amber-700 dark:text-amber-400">
                      Cash paid on this bill automatically deducts from your open Cash Drawer shift.
                    </p>
                  )}

                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Note / Invoice Ref (Optional)
                    </label>
                    <input
                      type="text"
                      maxLength={BLUEPRINT_LIMITS.LEDGER_NOTE_MAX}
                      value={billNoteInput}
                      onChange={(e) => setBillNoteInput(e.target.value)}
                      placeholder="Vendor challan #, batch note..."
                      className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                    />
                  </div>
                </div>

                <div className="md:col-span-5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-4 flex flex-col justify-between space-y-3">
                  <div className="space-y-1.5 text-xs">
                    <div className="flex justify-between text-slate-600 dark:text-slate-400">
                      <span>Subtotal ({draftBillCalc.itemCount} qty)</span>
                      <span className="font-mono tabular-nums">
                        {formatMoney(draftBillCalc.subtotal, store.currency)}
                      </span>
                    </div>
                    {draftBillCalc.discount > 0 && (
                      <div className="flex justify-between text-emerald-700 dark:text-emerald-400">
                        <span>Discount</span>
                        <span className="font-mono tabular-nums">
                          -{formatMoney(draftBillCalc.discount, store.currency)}
                        </span>
                      </div>
                    )}
                    {draftBillCalc.otherCharges > 0 && (
                      <div className="flex justify-between text-slate-600 dark:text-slate-400">
                        <span>Freight / Charges</span>
                        <span className="font-mono tabular-nums">
                          +{formatMoney(draftBillCalc.otherCharges, store.currency)}
                        </span>
                      </div>
                    )}
                    <div className="flex justify-between border-t border-slate-200 dark:border-slate-800 pt-2 text-sm font-bold text-slate-900 dark:text-slate-100">
                      <span>Net Bill Total</span>
                      <span className="font-mono tabular-nums">
                        {formatMoney(draftBillCalc.total, store.currency)}
                      </span>
                    </div>
                    <div className="flex justify-between text-emerald-700 dark:text-emerald-400 font-medium">
                      <span>Paid Now</span>
                      <span className="font-mono tabular-nums">
                        {formatMoney(draftBillCalc.paidAmount, store.currency)}
                      </span>
                    </div>
                    <div className="flex justify-between text-amber-700 dark:text-amber-400 font-bold">
                      <span>Added to Payable</span>
                      <span className="font-mono tabular-nums">
                        {formatMoney(draftBillCalc.balanceDue, store.currency)}
                      </span>
                    </div>
                  </div>

                  <div className="flex flex-col gap-2 pt-2">
                    <button
                      type="button"
                      disabled={billBusy}
                      onClick={() => void handleSavePurchaseBill(true)}
                      className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg brand-bg px-4 py-2 text-xs font-semibold text-white disabled:opacity-60 cursor-pointer"
                    >
                      <Printer className="w-3.5 h-3.5" />
                      <span>{billBusy ? 'Recording...' : 'Record Bill & Print Slip'}</span>
                    </button>
                    <button
                      type="button"
                      disabled={billBusy}
                      onClick={() => void handleSavePurchaseBill(false)}
                      className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-4 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-60 cursor-pointer"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>Record Without Printing</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── Purchase Bill Detail & Void Modal ──────────────────────────────── */}
      {selectedBill && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 p-4 overflow-y-auto"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-2xl rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-2xl my-auto overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
              <div>
                <h3 className="text-base font-bold font-display text-slate-900 dark:text-slate-100">
                  Purchase Bill #{selectedBill.billNumber}
                  {selectedBill.status === 'voided' && (
                    <span className="ml-2 text-xs font-bold uppercase text-red-600 dark:text-red-400">
                      VOIDED
                    </span>
                  )}
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {selectedBill.supplierName} · {selectedBill.dateKey} ·{' '}
                  {formatDateTime(selectedBill.createdAt)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setSelectedBillId(null);
                  setConfirmVoidBillId(null);
                  setVoidError(null);
                }}
                className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 max-h-[75vh] overflow-y-auto">
              {voidError && (
                <div className="rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 px-3 py-2 text-xs text-red-700 dark:text-red-300">
                  {voidError}
                </div>
              )}

              <div className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-lg">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 text-slate-500 dark:text-slate-400">
                      <th className="py-2 px-3">Item</th>
                      <th className="py-2 px-3 text-right">Qty</th>
                      <th className="py-2 px-3 text-right">Unit Cost</th>
                      <th className="py-2 px-3 text-right">Line Total</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {selectedBill.items.map((it, idx) => (
                      <tr key={`${it.name}-${idx}`}>
                        <td className="py-2 px-3">
                          <div className="font-medium text-slate-900 dark:text-slate-100">
                            {it.name}
                          </div>
                          {it.variantName && (
                            <div className="text-[10px] font-medium brand-text">
                              Variant: {it.variantName}
                            </div>
                          )}
                          {it.stockUpdated && (
                            <div className="text-[10px] text-emerald-700 dark:text-emerald-400">
                              Synced with Inventory
                            </div>
                          )}
                        </td>
                        <td className="py-2 px-3 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                          {it.quantity} {it.unit}
                        </td>
                        <td className="py-2 px-3 text-right font-mono tabular-nums text-slate-700 dark:text-slate-300">
                          {formatMoney(it.unitCost, store.currency)}
                        </td>
                        <td className="py-2 px-3 text-right font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                          {formatMoney(it.lineTotal, store.currency)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3.5 space-y-1.5 text-xs">
                <div className="flex justify-between">
                  <span className="text-slate-600 dark:text-slate-400">Subtotal</span>
                  <span className="font-mono tabular-nums">
                    {formatMoney(selectedBill.subtotal, store.currency)}
                  </span>
                </div>
                {selectedBill.discount > 0 && (
                  <div className="flex justify-between text-emerald-700 dark:text-emerald-400">
                    <span>Discount</span>
                    <span className="font-mono tabular-nums">
                      -{formatMoney(selectedBill.discount, store.currency)}
                    </span>
                  </div>
                )}
                {selectedBill.otherCharges > 0 && (
                  <div className="flex justify-between">
                    <span className="text-slate-600 dark:text-slate-400">Freight / Charges</span>
                    <span className="font-mono tabular-nums">
                      +{formatMoney(selectedBill.otherCharges, store.currency)}
                    </span>
                  </div>
                )}
                <div className="flex justify-between border-t border-slate-200 dark:border-slate-800 pt-1.5 font-bold text-sm">
                  <span>Total Bill</span>
                  <span className="font-mono tabular-nums">
                    {formatMoney(selectedBill.total, store.currency)}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-600 dark:text-slate-400">
                    Paid ({formatBillPayLabel(selectedBill)})
                  </span>
                  <span className="font-mono tabular-nums text-emerald-700 dark:text-emerald-400">
                    {formatMoney(selectedBill.paidAmount, store.currency)}
                  </span>
                </div>
                <div className="flex justify-between font-bold">
                  <span className="text-slate-700 dark:text-slate-300">Balance Due</span>
                  <span className="font-mono tabular-nums text-amber-700 dark:text-amber-400">
                    {formatMoney(selectedBill.balanceDue, store.currency)}
                  </span>
                </div>
                {selectedBill.note && (
                  <div className="pt-1.5 border-t border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400">
                    Note: {selectedBill.note}
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                {selectedBill.status === 'recorded' ? (
                  confirmVoidBillId === selectedBill.id ? (
                    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 px-3 py-2 text-xs">
                      <AlertTriangle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" />
                      <span className="text-red-800 dark:text-red-200 font-medium">
                        Void bill, reverse synced stock &amp; supplier payable?
                      </span>
                      <button
                        type="button"
                        disabled={voidingBill}
                        onClick={() => void handleVoidPurchaseBill(selectedBill)}
                        className="rounded-md bg-red-600 hover:bg-red-700 px-2.5 py-1 text-[11px] font-semibold text-white cursor-pointer"
                      >
                        {voidingBill ? 'Voiding...' : 'Confirm Void'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmVoidBillId(null)}
                        className="rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1 text-[11px] text-slate-600 dark:text-slate-300 cursor-pointer"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmVoidBillId(selectedBill.id)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-red-200 dark:border-red-900/60 px-3 py-1.5 text-xs font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 cursor-pointer"
                    >
                      <AlertTriangle className="w-3.5 h-3.5" />
                      <span>Void Purchase Bill</span>
                    </button>
                  )
                ) : (
                  <span className="text-xs text-red-600 dark:text-red-400 font-semibold">
                    This purchase bill has been voided.
                  </span>
                )}

                <button
                  type="button"
                  onClick={() => onPrintJob({ type: 'purchase_bill', bill: selectedBill })}
                  className="inline-flex items-center gap-1.5 rounded-lg brand-bg px-4 py-2 text-xs font-semibold text-white cursor-pointer"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>Print Purchase Slip</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
