import type {
  Customer,
  Expense,
  PaymentSplit,
  Product,
  ProductVariant,
  PurchaseBill,
  ReturnRecord,
  Sale,
  StoreConfig,
  Supplier,
} from '../types';

export interface ThemePreset {
  id: string;
  name: string;
  primaryColor: string;
  accentColor: string;
}

export const THEME_PRESETS: ThemePreset[] = [
  { id: 'slate-teal', name: 'Teal Ledger', primaryColor: '#0F766E', accentColor: '#14B8A6' },
  { id: 'cobalt-pro', name: 'Cobalt Commerce', primaryColor: '#1D4ED8', accentColor: '#3B82F6' },
  { id: 'espresso-gold', name: 'Roastery Amber', primaryColor: '#B45309', accentColor: '#D97706' },
  { id: 'emerald-mart', name: 'Fresh Mart', primaryColor: '#15803D', accentColor: '#22C55E' },
  { id: 'crimson-bistro', name: 'Bistro Crimson', primaryColor: '#B91C1C', accentColor: '#EF4444' },
  { id: 'obsidian-ink', name: 'Graphite Mono', primaryColor: '#1E293B', accentColor: '#475569' },
];

export const CURRENCY_OPTIONS = ['PKR', 'Rs.', 'USD', '$', 'AED', 'SAR', 'GBP', 'EUR', 'INR'];

export function generateSafeId(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 9);
  const ts = Date.now().toString(36);
  return `${prefix}_${ts}_${rand}`.replace(/[^a-zA-Z0-9_\-]/g, '');
}

export function getTodayDateKey(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function formatMoney(amount: number, currency: string): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  const formatted = safe.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  if (['$', '£', '€', '₹'].includes(currency.trim())) {
    return `${currency.trim()}${formatted}`;
  }
  return `${currency.trim()} ${formatted}`;
}

export function formatDateTime(ts: Sale['createdAt'] | Date | null | undefined): string {
  if (!ts) return 'Just now';
  const date = ts instanceof Date ? ts : typeof ts.toDate === 'function' ? ts.toDate() : new Date();
  return date.toLocaleString('en-US', {
    month: 'short',
    day: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function generateInvoiceNumber(storeName: string): string {
  const prefix =
    storeName
      .replace(/[^a-zA-Z0-9]/g, '')
      .toUpperCase()
      .slice(0, 3) || 'POS';
  const now = new Date();
  const ymd = `${String(now.getFullYear()).slice(-2)}${String(now.getMonth() + 1).padStart(2, '0')}${String(
    now.getDate()
  ).padStart(2, '0')}`;
  const seq = String(Math.floor(1000 + Math.random() * 9000));
  return `${prefix}-${ymd}-${seq}`;
}

export function formatDailyToken(tokenNumber?: number): string {
  if (!tokenNumber || !Number.isFinite(tokenNumber) || tokenNumber <= 0) return '';
  return `#${String(Math.floor(tokenNumber)).padStart(2, '0')}`;
}

export function getSaleCreditAmount(
  sale: Pick<Sale, 'paymentMethod' | 'total' | 'creditPaidAmount' | 'creditBalanceAdded'>
): number {
  if (sale.paymentMethod !== 'credit') return 0;
  if (typeof sale.creditBalanceAdded === 'number' && Number.isFinite(sale.creditBalanceAdded)) {
    return Math.max(0, Number(sale.creditBalanceAdded.toFixed(2)));
  }
  const safeTotal = Number.isFinite(sale.total) && sale.total > 0 ? Number(sale.total.toFixed(2)) : 0;
  const paid = Math.max(0, Number(sale.creditPaidAmount ?? 0));
  return Math.max(0, Number((safeTotal - paid).toFixed(2)));
}

/**
 * Computes net product profit for a bill:
 *   netProfit = Number((subtotal - discount - totalCost).toFixed(2))
 * Explicitly excludes pass-through/non-item fees (deliveryFee, serviceChargeAmount, taxAmount).
 */
export function calculateSaleNetProfit(params: {
  subtotal: number;
  discount: number;
  totalCost: number;
}): number {
  const safeSub = Number.isFinite(Number(params.subtotal)) ? Math.max(0, Number(params.subtotal)) : 0;
  const safeDisc = Number.isFinite(Number(params.discount)) ? Math.max(0, Number(params.discount)) : 0;
  const safeCost = Number.isFinite(Number(params.totalCost)) ? Math.max(0, Number(params.totalCost)) : 0;
  const raw = Number((safeSub - safeDisc - safeCost).toFixed(2));
  return Math.max(-100_000_000, Math.min(100_000_000, raw));
}

export interface TopProductAnalyticsRow {
  name: string;
  qty: number;
  revenue: number;
  profit: number;
}

/**
 * Aggregates Top Selling Products while pro-rating each bill's order-level discount
 * proportionally across its line items so revenue and profit stay accurate.
 */
export function computeTopProductsAnalytics(
  completedSales: Sale[],
  limit = 8,
  returns: ReturnRecord[] = []
): TopProductAnalyticsRow[] {
  const map = new Map<string, TopProductAnalyticsRow>();
  for (const sale of completedSales) {
    if (sale.status !== 'completed') continue;
    const subtotal = Number.isFinite(sale.subtotal) ? sale.subtotal : 0;
    const discount = Number.isFinite(sale.discount) ? sale.discount : 0;
    const discountRatio =
      subtotal > 0 ? Math.max(0, subtotal - discount) / subtotal : 1;

    for (const item of sale.items) {
      const cur = map.get(item.productId) ?? {
        name: item.name,
        qty: 0,
        revenue: 0,
        profit: 0,
      };
      const itemNet = item.lineTotal * discountRatio;
      const itemCost = item.costPrice * item.quantity;
      cur.qty += item.quantity;
      cur.revenue += itemNet;
      cur.profit += itemNet - itemCost;
      map.set(item.productId, cur);
    }
  }

  for (const ret of returns) {
    for (const rItem of ret.items ?? []) {
      const cur = map.get(rItem.productId) ?? {
        name: rItem.name,
        qty: 0,
        revenue: 0,
        profit: 0,
      };
      const retNetRev = Math.max(0, (rItem.lineRefundSubtotal || 0) - (rItem.lineRefundDiscount || 0));
      const retCost = (rItem.costPrice || 0) * (rItem.returnQty || 0);
      cur.qty -= rItem.returnQty || 0;
      cur.revenue -= retNetRev;
      cur.profit -= retNetRev - retCost;
      map.set(rItem.productId, cur);
    }

    for (const exItem of ret.exchangeItems ?? []) {
      const cur = map.get(exItem.productId) ?? {
        name: exItem.name,
        qty: 0,
        revenue: 0,
        profit: 0,
      };
      const exNetRev = Number(exItem.lineTotal) || 0;
      const exCost = (Number(exItem.costPrice) || 0) * (Number(exItem.quantity) || 0);
      cur.qty += Number(exItem.quantity) || 0;
      cur.revenue += exNetRev;
      cur.profit += exNetRev - exCost;
      map.set(exItem.productId, cur);
    }
  }

  return Array.from(map.values())
    .map((row) => ({
      name: row.name,
      qty: Math.max(0, Number(row.qty.toFixed(2))),
      revenue: Number(row.revenue.toFixed(2)),
      profit: Number(row.profit.toFixed(2)),
    }))
    .filter((row) => row.qty > 0 || row.revenue > 0)
    .sort((a, b) => b.revenue - a.revenue)
    .slice(0, limit);
}

export function getSaleTenderBreakdown(
  sale: Pick<
    Sale,
    'paymentMethod' | 'paymentSplit' | 'total' | 'creditPaidAmount' | 'creditInitialMethod'
  >
): { cash: number; card: number; bank_qr: number } {
  if (sale.paymentMethod === 'split' && sale.paymentSplit) {
    const cash = Number(sale.paymentSplit.cash ?? 0);
    const card = Number(sale.paymentSplit.card ?? 0);
    const bank_qr = Number(sale.paymentSplit.bank_qr ?? 0);
    return {
      cash: Number.isFinite(cash) && cash > 0 ? Number(cash.toFixed(2)) : 0,
      card: Number.isFinite(card) && card > 0 ? Number(card.toFixed(2)) : 0,
      bank_qr: Number.isFinite(bank_qr) && bank_qr > 0 ? Number(bank_qr.toFixed(2)) : 0,
    };
  }
  const safeTotal = Number.isFinite(sale.total) && sale.total > 0 ? Number(sale.total.toFixed(2)) : 0;
  if (sale.paymentMethod === 'credit') {
    const rawPaid = Number(sale.creditPaidAmount ?? 0);
    const paidNow =
      Number.isFinite(rawPaid) && rawPaid > 0 ? Math.min(safeTotal, Number(rawPaid.toFixed(2))) : 0;
    const initMethod = sale.creditInitialMethod ?? 'cash';
    return {
      cash: initMethod === 'cash' ? paidNow : 0,
      card: initMethod === 'card' ? paidNow : 0,
      bank_qr: initMethod === 'bank_qr' ? paidNow : 0,
    };
  }
  return {
    cash: sale.paymentMethod === 'cash' ? safeTotal : 0,
    card: sale.paymentMethod === 'card' ? safeTotal : 0,
    bank_qr: sale.paymentMethod === 'bank_qr' ? safeTotal : 0,
  };
}

export function formatSalePaymentLabel(
  sale: Pick<
    Sale,
    'paymentMethod' | 'paymentSplit' | 'total' | 'creditPaidAmount' | 'creditBalanceAdded' | 'digitalProvider'
  >,
  currency?: string
): string {
  if (sale.paymentMethod === 'credit') {
    const paid = Number(sale.creditPaidAmount ?? 0);
    const due = getSaleCreditAmount(sale);
    const fmt = (val: number) => (currency ? formatMoney(val, currency) : val.toFixed(2));
    if (paid > 0) {
      return `UDHAAR (${fmt(due)} due · Paid ${fmt(paid)})`;
    }
    return `UDHAAR (${fmt(due)} due)`;
  }
  if (sale.paymentMethod !== 'split') {
    if (sale.paymentMethod === 'bank_qr') {
      if (sale.digitalProvider === 'jazzcash') return 'JAZZCASH';
      if (sale.digitalProvider === 'easypaisa') return 'EASYPAISA';
      return 'BANK/QR';
    }
    return sale.paymentMethod.toUpperCase();
  }
  const split = getSaleTenderBreakdown(sale);
  const fmt = (val: number) => (currency ? formatMoney(val, currency) : val.toFixed(2));
  const parts: string[] = [];
  if (split.cash > 0) parts.push(`Cash ${fmt(split.cash)}`);
  if (split.card > 0) parts.push(`Card ${fmt(split.card)}`);
  if (split.bank_qr > 0) parts.push(`Bank/QR ${fmt(split.bank_qr)}`);
  return parts.length > 0 ? `SPLIT (${parts.join(' + ')})` : 'SPLIT';
}

export function computeSplitPaymentSettlement(params: {
  grandTotal: number;
  cashHandedInput: string;
  cardInput: string;
  bankQrInput: string;
}): {
  cashHanded: number;
  cardAmount: number;
  bankQrAmount: number;
  cashApplied: number;
  nonCashTotal: number;
  tenderedTotal: number;
  remainingToPay: number;
  changeDue: number;
  nonCashExceedsTotal: boolean;
  activeMethodsCount: number;
  paymentSplit: PaymentSplit;
} {
  const safeTotal = Math.max(0, Number(params.grandTotal.toFixed(2)));
  const parsePart = (raw: string) => {
    const n = Number(raw);
    if (!raw.trim() || !Number.isFinite(n) || n <= 0) return 0;
    return Number(n.toFixed(2));
  };

  const cashHanded = parsePart(params.cashHandedInput);
  const cardAmount = parsePart(params.cardInput);
  const bankQrAmount = parsePart(params.bankQrInput);
  const nonCashTotal = Number((cardAmount + bankQrAmount).toFixed(2));
  const nonCashExceedsTotal = nonCashTotal > Number((safeTotal + 0.01).toFixed(2));

  const remainingAfterNonCash = Math.max(0, Number((safeTotal - nonCashTotal).toFixed(2)));
  const cashApplied = Number(Math.min(cashHanded, remainingAfterNonCash).toFixed(2));
  const changeDue =
    !nonCashExceedsTotal && cashHanded > remainingAfterNonCash
      ? Number((cashHanded - remainingAfterNonCash).toFixed(2))
      : 0;
  const tenderedTotal = Number((cashHanded + nonCashTotal).toFixed(2));
  const remainingToPay = Math.max(0, Number((safeTotal - tenderedTotal).toFixed(2)));

  const paymentSplit: PaymentSplit = {
    ...(cashApplied > 0 ? { cash: cashApplied } : {}),
    ...(cardAmount > 0 ? { card: cardAmount } : {}),
    ...(bankQrAmount > 0 ? { bank_qr: bankQrAmount } : {}),
  };

  const activeMethodsCount = [cashApplied > 0, cardAmount > 0, bankQrAmount > 0].filter(Boolean).length;

  return {
    cashHanded,
    cardAmount,
    bankQrAmount,
    cashApplied,
    nonCashTotal,
    tenderedTotal,
    remainingToPay,
    changeDue,
    nonCashExceedsTotal,
    activeMethodsCount,
    paymentSplit,
  };
}

/**
 * Generates a valid 13-digit EAN-13 barcode with checksum (strictly for Retail Shops).
 */
export function generateEAN13Barcode(): string {
  // Prefix 200-299 is reserved by GS1 for in-store / internal retail barcodes
  let digits = '20';
  for (let i = 0; i < 10; i++) {
    digits += Math.floor(Math.random() * 10).toString();
  }
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    const n = Number(digits[i]);
    sum += i % 2 === 0 ? n : n * 3;
  }
  const checksum = (10 - (sum % 10)) % 10;
  return `${digits}${checksum}`;
}

/**
 * Compresses an uploaded brand logo to a clean PNG/WebP data URL under 80KB for Firestore.
 */
export function compressLogoImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Unable to read image file.'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Invalid image file.'));
      img.onload = () => {
        const maxDim = 220;
        let { width, height } = img;
        if (width > maxDim || height > maxDim) {
          const ratio = Math.min(maxDim / width, maxDim / height);
          width = Math.round(width * ratio);
          height = Math.round(height * ratio);
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          reject(new Error('Canvas context unavailable.'));
          return;
        }
        ctx.clearRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);
        let dataUrl = canvas.toDataURL('image/png');
        if (dataUrl.length > 90000) {
          dataUrl = canvas.toDataURL('image/jpeg', 0.82);
        }
        if (dataUrl.length > 115000) {
          reject(new Error('Logo image is too large even after compression. Try a simpler logo.'));
          return;
        }
        resolve(dataUrl);
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

function escapeCsvCell(value: string | number): string {
  const str = String(value ?? '');
  if (str.includes(',') || str.includes('"') || str.includes('\n')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function triggerCsvDownload(filename: string, rows: (string | number)[][]): void {
  const csvContent = rows.map((row) => row.map(escapeCsvCell).join(',')).join('\r\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export function exportDailySummaryCSV(
  store: StoreConfig,
  dateKey: string,
  sales: Sale[],
  expenses: Expense[] = [],
  returns: ReturnRecord[] = []
): void {
  const daySales = sales.filter((s) => s.dateKey === dateKey);
  const dayExpenses = expenses.filter((e) => e.dateKey === dateKey);
  const dayReturns = returns.filter((r) => r.dateKey === dateKey);
  const completed = daySales.filter((s) => s.status === 'completed');
  const voided = daySales.filter((s) => s.status === 'voided');

  const returnRevenueDelta = dayReturns.reduce(
    (acc, r) => acc + ((r.exchangeNewTotal ?? 0) - r.refundTotal),
    0
  );
  const returnCostDelta = dayReturns.reduce(
    (acc, r) => acc + ((r.exchangeNewCostTotal ?? 0) - r.returnCostTotal),
    0
  );
  const returnProfitDelta = dayReturns.reduce((acc, r) => {
    const exProfit = (r.exchangeNewSubtotal ?? 0) - (r.exchangeNewCostTotal ?? 0);
    const retProfitLost = r.refundSubtotal - r.refundDiscount - r.returnCostTotal;
    return acc + (exProfit - retProfitLost);
  }, 0);
  const returnTaxDelta = dayReturns.reduce(
    (acc, r) => acc + ((r.exchangeNewTax ?? 0) - r.refundTax),
    0
  );
  const totalRefundsIssued = dayReturns.reduce((acc, r) => acc + r.refundTotal, 0);

  const totalRevenue = Math.max(0, completed.reduce((acc, s) => acc + s.total, 0) + returnRevenueDelta);
  const totalCost = Math.max(0, completed.reduce((acc, s) => acc + s.totalCost, 0) + returnCostDelta);
  const grossProfit = completed.reduce((acc, s) => acc + s.profit, 0) + returnProfitDelta;
  const totalExpenses = dayExpenses.reduce((acc, e) => acc + e.amount, 0);
  const netProfitAfterExpenses = grossProfit - totalExpenses;
  const totalTax = Math.max(0, completed.reduce((acc, s) => acc + s.taxAmount, 0) + returnTaxDelta);
  const totalDiscount = completed.reduce((acc, s) => acc + s.discount, 0);
  const totalServiceCharge = completed.reduce((acc, s) => acc + (s.serviceChargeAmount ?? 0), 0);
  const totalDeliveryFee = completed.reduce((acc, s) => acc + (s.deliveryFee ?? 0), 0);
  const rawTenders = completed.reduce(
    (acc, s) => {
      const breakdown = getSaleTenderBreakdown(s);
      return {
        cashTotal: acc.cashTotal + breakdown.cash,
        cardTotal: acc.cardTotal + breakdown.card,
        qrTotal: acc.qrTotal + breakdown.bank_qr,
      };
    },
    { cashTotal: 0, cardTotal: 0, qrTotal: 0 }
  );

  let cashTotal = rawTenders.cashTotal;
  let cardTotal = rawTenders.cardTotal;
  let qrTotal = rawTenders.qrTotal;
  for (const r of dayReturns) {
    if (r.refundMethod === 'cash') {
      cashTotal -= r.cashRefundedAmount ?? r.refundTotal;
    } else if (r.refundMethod === 'udhaar_adjust') {
      cashTotal -= r.cashRefundedAmount ?? 0;
    } else if (r.refundMethod === 'exchange_net') {
      const delta = r.netExchangeDelta ?? 0;
      const method = r.exchangeNetMethod ?? 'cash';
      if (delta < 0) {
        if (method === 'cash') cashTotal -= r.cashRefundedAmount ?? Math.abs(delta);
        else if (method === 'card') cardTotal -= Math.abs(delta);
        else if (method === 'bank_qr') qrTotal -= Math.abs(delta);
      } else if (delta > 0) {
        if (method === 'cash') cashTotal += delta;
        else if (method === 'card') cardTotal += delta;
        else if (method === 'bank_qr') qrTotal += delta;
      }
    }
  }

  const creditIssued = Math.max(
    0,
    completed.reduce((acc, s) => acc + getSaleCreditAmount(s), 0) -
      dayReturns.reduce((acc, r) => acc + (r.creditReversed ?? 0), 0)
  );

  const rows: (string | number)[][] = [
    ['DAILY OWNER SUMMARY REPORT'],
    ['Brand / Store', store.name],
    ['Business Type', store.businessType === 'retail' ? 'Retail / Shop' : 'Restaurant / Cafe'],
    ['Report Date', dateKey],
    ['Currency', store.currency],
    [],
    ['METRIC', 'VALUE'],
    ['Completed Orders', completed.length],
    ['Voided Orders', voided.length],
    ['Returns / Exchanges Count', dayReturns.length],
    ['Total Returns Value', totalRefundsIssued.toFixed(2)],
    ['Net Revenue (After Returns)', totalRevenue.toFixed(2)],
    ['Total Cost of Goods (COGS)', totalCost.toFixed(2)],
    ['Gross Profit', grossProfit.toFixed(2)],
    ['Daily Expenses', totalExpenses.toFixed(2)],
    ['Net Profit (After Expenses)', netProfitAfterExpenses.toFixed(2)],
    ['Tax Collected', totalTax.toFixed(2)],
    ['Service Charges Collected', totalServiceCharge.toFixed(2)],
    ['Delivery Fees Collected', totalDeliveryFee.toFixed(2)],
    ['Discounts Granted', totalDiscount.toFixed(2)],
    ['Net Cash Sales', cashTotal.toFixed(2)],
    ['Net Card Sales', cardTotal.toFixed(2)],
    ['Net Bank / QR Sales', qrTotal.toFixed(2)],
    ['Net Udhaar / Credit Issued', creditIssued.toFixed(2)],
    [],
    ['INVOICE BREAKDOWN'],
    [
      'Invoice #',
      'Token #',
      'Status',
      'Order Type',
      'Table / Customer',
      'Handled By (Staff)',
      'Items',
      'Payment',
      'Subtotal',
      'Discount',
      'Service Charge',
      'Delivery Fee',
      'Tax',
      'Total',
      'Profit',
      'Wallet Provider',
      'Digital Txn Ref',
      'FBR Invoice #',
    ],
    ...daySales.map((s) => [
      s.invoiceNumber,
      formatDailyToken(s.tokenNumber) || '-',
      s.status,
      s.orderType,
      s.tableNumber || s.customerName || '-',
      s.employeeName || '-',
      s.itemCount,
      formatSalePaymentLabel(s),
      s.subtotal.toFixed(2),
      s.discount.toFixed(2),
      (s.serviceChargeAmount ?? 0).toFixed(2),
      (s.deliveryFee ?? 0).toFixed(2),
      s.taxAmount.toFixed(2),
      s.total.toFixed(2),
      s.profit.toFixed(2),
      s.digitalProvider === 'jazzcash'
        ? 'JazzCash'
        : s.digitalProvider === 'easypaisa'
        ? 'Easypaisa'
        : s.paymentMethod === 'bank_qr'
        ? 'Bank/QR'
        : '-',
      s.digitalTxnRef || '-',
      s.fbrInvoiceNumber || '-',
    ]),
  ];

  const slug = store.name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  triggerCsvDownload(`${slug}-daily-summary-${dateKey}.csv`, rows);
}

export function exportSalesLedgerCSV(
  store: StoreConfig,
  sales: Sale[],
  options?: { hideProfit?: boolean }
): void {
  const hideProfit = Boolean(options?.hideProfit);
  const headers = [
    'Date',
    'Invoice #',
    'Token #',
    'Status',
    'Order Type',
    'Table / Customer',
    'Handled By (Staff)',
    'Items Count',
    'Payment Method',
    'Subtotal',
    'Discount',
    'Service Charge',
    'Delivery Fee',
    'Tax',
    'Total',
    ...(hideProfit ? [] : ['Cost', 'Profit']),
    'Wallet Provider',
    'Digital Txn Ref',
    'FBR Invoice #',
  ];
  const rows: (string | number)[][] = [
    headers,
    ...sales.map((s) => [
      s.dateKey,
      s.invoiceNumber,
      formatDailyToken(s.tokenNumber) || '-',
      s.status,
      s.orderType,
      s.tableNumber || s.customerName || '-',
      s.employeeName || '-',
      s.itemCount,
      formatSalePaymentLabel(s),
      s.subtotal.toFixed(2),
      s.discount.toFixed(2),
      (s.serviceChargeAmount ?? 0).toFixed(2),
      (s.deliveryFee ?? 0).toFixed(2),
      s.taxAmount.toFixed(2),
      s.total.toFixed(2),
      ...(hideProfit ? [] : [s.totalCost.toFixed(2), s.profit.toFixed(2)]),
      s.digitalProvider === 'jazzcash'
        ? 'JazzCash'
        : s.digitalProvider === 'easypaisa'
        ? 'Easypaisa'
        : s.paymentMethod === 'bank_qr'
        ? 'Bank/QR'
        : '-',
      s.digitalTxnRef || '-',
      s.fbrInvoiceNumber || '-',
    ]),
  ];
  const slug = store.name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  triggerCsvDownload(`${slug}-sales-ledger-${getTodayDateKey()}.csv`, rows);
}

export const KITCHEN_QUICK_NOTES = [
  'Less Spicy',
  'Extra Spicy',
  'No Onion',
  'No Garlic',
  'No Ice',
  'Extra Cheese',
  'Well Done',
  'Separate Gravy',
] as const;

export function getLineItemKey(item: {
  productId: string;
  variantId?: string;
  variantName?: string;
  note?: string;
}): string {
  const variantKey = (item.variantId || item.variantName || '').trim().toLowerCase();
  const noteKey = (item.note || '').trim().toLowerCase();
  return `${item.productId}::${variantKey}::${noteKey}`;
}

export function formatDishNameWithVariant(baseName: string, variantName?: string): string {
  const cleanVariant = (variantName || '').trim();
  return cleanVariant ? `${baseName} (${cleanVariant})` : baseName;
}

export function isProductStockTracked(product: Pick<Product, 'trackStock'>): boolean {
  return product.trackStock !== false;
}

export function hasVariantStockTracking(
  product: Pick<Product, 'variants'>
): boolean {
  return (
    Array.isArray(product.variants) &&
    product.variants.length > 0 &&
    product.variants.some((v) => typeof v?.stock === 'number' && Number.isFinite(v.stock))
  );
}

export function getVariantEffectiveStock(
  product: Pick<Product, 'stock' | 'variants'>,
  variant?: Pick<ProductVariant, 'stock'> | null
): number {
  if (variant && typeof variant.stock === 'number' && Number.isFinite(variant.stock)) {
    return Math.max(0, Number(variant.stock));
  }
  return Number.isFinite(Number(product.stock)) ? Math.max(0, Number(product.stock)) : 0;
}

export function recomputeParentStockFromVariants(
  variants: ProductVariant[] | undefined,
  fallbackStock = 0
): number {
  if (!Array.isArray(variants) || variants.length === 0) {
    return Number.isFinite(Number(fallbackStock)) ? Math.max(0, Number(fallbackStock)) : 0;
  }
  const hasTrackedVar = variants.some(
    (v) => typeof v?.stock === 'number' && Number.isFinite(v.stock)
  );
  if (!hasTrackedVar) {
    return Number.isFinite(Number(fallbackStock)) ? Math.max(0, Number(fallbackStock)) : 0;
  }
  const sum = variants.reduce(
    (acc, v) =>
      acc + (typeof v?.stock === 'number' && Number.isFinite(v.stock) ? Math.max(0, v.stock) : 0),
    0
  );
  return Number(sum.toFixed(2));
}

export function recomputeParentMinStockFromVariants(
  variants: ProductVariant[] | undefined,
  fallbackMinStock = 0
): number {
  if (!Array.isArray(variants) || variants.length === 0) {
    return Number.isFinite(Number(fallbackMinStock)) ? Math.max(0, Number(fallbackMinStock)) : 0;
  }
  const hasMin = variants.some(
    (v) => typeof v?.minStock === 'number' && Number.isFinite(v.minStock)
  );
  if (!hasMin) {
    return Number.isFinite(Number(fallbackMinStock)) ? Math.max(0, Number(fallbackMinStock)) : 0;
  }
  const sum = variants.reduce(
    (acc, v) =>
      acc +
      (typeof v?.minStock === 'number' && Number.isFinite(v.minStock)
        ? Math.max(0, v.minStock)
        : 0),
    0
  );
  return Number(sum.toFixed(2));
}

/**
 * Checks store-wide duplicate barcodes across all parent `product.barcode`
 * values AND all `product.variants[].barcode` values.
 * Returns Map<normalizedLowercaseBarcode, ownerLabels[]>.
 */
export function findDuplicateBarcodesInStore(
  products: Product[]
): Map<string, string[]> {
  const occurrences = new Map<string, string[]>();
  const add = (rawCode: string | undefined, label: string) => {
    const clean = (rawCode || '').trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    const list = occurrences.get(key) ?? [];
    list.push(label);
    occurrences.set(key, list);
  };

  for (const p of products) {
    add(p.barcode, p.name);
    if (Array.isArray(p.variants)) {
      for (const v of p.variants) {
        add(v.barcode, `${p.name} (${v.name})`);
      }
    }
  }

  const duplicates = new Map<string, string[]>();
  occurrences.forEach((owners, codeKey) => {
    if (owners.length > 1) {
      duplicates.set(codeKey, owners);
    }
  });
  return duplicates;
}

/**
 * Matches a scanned barcode or SKU across variants first (`v.barcode` / `v.sku`),
 * then across parent products (`p.barcode` / `p.sku`), returning the exact variant if matched.
 */
export function findProductOrVariantByBarcode(
  products: Product[],
  rawCode: string
): { product: Product; variant?: ProductVariant } | null {
  const needle = rawCode.trim().toLowerCase();
  if (!needle) return null;

  for (const p of products) {
    if (!Array.isArray(p.variants) || p.variants.length === 0) continue;
    const matchedVar = p.variants.find(
      (v) =>
        (v.barcode || '').trim().toLowerCase() === needle ||
        (v.sku || '').trim().toLowerCase() === needle
    );
    if (matchedVar) {
      return { product: p, variant: matchedVar };
    }
  }

  for (const p of products) {
    if (
      (p.barcode || '').trim().toLowerCase() === needle ||
      (p.sku || '').trim().toLowerCase() === needle
    ) {
      return { product: p };
    }
  }

  return null;
}

export function exportInventoryCSV(store: StoreConfig, products: Product[]): void {
  const isRetail = store.businessType === 'retail';
  const headers = isRetail
    ? ['Name', 'SKU', 'Barcode', 'Category', 'Unit', 'Cost Price', 'Selling Price', 'Stock', 'Min Stock', 'Stock Cost Value', 'Retail Value']
    : ['Name', 'SKU', 'Category', 'Unit', 'Cost Price', 'Selling Price', 'Stock', 'Min Stock', 'Stock Cost Value', 'Menu Value'];

  const rows: (string | number)[][] = [
    headers,
    ...products.map((p) => {
      const tracked = isProductStockTracked(p);
      const base = isRetail
        ? [p.name, p.sku, p.barcode, p.category, p.unit]
        : [p.name, p.sku, p.category, p.unit];
      return [
        ...base,
        p.costPrice.toFixed(2),
        p.sellingPrice.toFixed(2),
        tracked ? p.stock : 'Unlimited',
        tracked ? p.minStock : '—',
        tracked ? (p.costPrice * p.stock).toFixed(2) : '0.00',
        tracked ? (p.sellingPrice * p.stock).toFixed(2) : '0.00',
      ];
    }),
  ];

  const slug = store.name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  triggerCsvDownload(`${slug}-inventory-${getTodayDateKey()}.csv`, rows);
}

export interface StarterProductTemplate {
  name: string;
  sku: string;
  barcode: string;
  category: string;
  costPrice: number;
  sellingPrice: number;
  stock: number;
  minStock: number;
  unit: string;
  trackStock?: boolean;
}

export const RETAIL_STARTER_PRODUCTS: StarterProductTemplate[] = [
  { name: 'Basmati Rice 5kg', sku: 'GRC-001', barcode: '2010000100015', category: 'Groceries', costPrice: 1450, sellingPrice: 1750, stock: 42, minStock: 10, unit: 'bag' },
  { name: 'Cooking Oil 1L Pouch', sku: 'GRC-002', barcode: '2010000100022', category: 'Groceries', costPrice: 480, sellingPrice: 560, stock: 65, minStock: 15, unit: 'pack' },
  { name: 'Premium Black Tea 450g', sku: 'BEV-001', barcode: '2010000100039', category: 'Beverages', costPrice: 720, sellingPrice: 890, stock: 28, minStock: 8, unit: 'box' },
  { name: 'Mineral Water 1.5L', sku: 'BEV-002', barcode: '2010000100046', category: 'Beverages', costPrice: 65, sellingPrice: 100, stock: 96, minStock: 24, unit: 'bottle' },
  { name: 'Cotton Polo Shirt (L)', sku: 'APP-001', barcode: '2010000100053', category: 'Apparel', costPrice: 1100, sellingPrice: 1850, stock: 18, minStock: 6, unit: 'pcs' },
  { name: 'USB-C Fast Charger 30W', sku: 'ELC-001', barcode: '2010000100060', category: 'Electronics', costPrice: 950, sellingPrice: 1600, stock: 14, minStock: 5, unit: 'pcs' },
  { name: 'Herbal Shampoo 350ml', sku: 'PER-001', barcode: '2010000100077', category: 'Personal Care', costPrice: 410, sellingPrice: 590, stock: 7, minStock: 10, unit: 'bottle' },
  { name: 'Roasted Almonds 250g', sku: 'SNK-001', barcode: '2010000100084', category: 'Snacks', costPrice: 520, sellingPrice: 750, stock: 22, minStock: 8, unit: 'pack' },
];

export const RESTAURANT_STARTER_PRODUCTS: StarterProductTemplate[] = [
  { name: 'Chicken Karahi (Half)', sku: 'MN-001', barcode: '', category: 'Main Course', costPrice: 680, sellingPrice: 1350, stock: 0, minStock: 0, unit: 'dish', trackStock: false },
  { name: 'Mutton Biryani Special', sku: 'MN-002', barcode: '', category: 'Main Course', costPrice: 420, sellingPrice: 850, stock: 0, minStock: 0, unit: 'plate', trackStock: false },
  { name: 'Smoky Beef Smash Burger', sku: 'FF-001', barcode: '', category: 'Burgers & Grill', costPrice: 340, sellingPrice: 720, stock: 0, minStock: 0, unit: 'serving', trackStock: false },
  { name: 'Chicken Malai Boti', sku: 'BBQ-001', barcode: '', category: 'BBQ & Grill', costPrice: 390, sellingPrice: 780, stock: 0, minStock: 0, unit: 'skewer', trackStock: false },
  { name: 'Garlic Butter Naan', sku: 'BRD-001', barcode: '', category: 'Breads', costPrice: 35, sellingPrice: 110, stock: 0, minStock: 0, unit: 'pcs', trackStock: false },
  { name: 'Loaded Cheese Fries', sku: 'STR-001', barcode: '', category: 'Starters', costPrice: 180, sellingPrice: 420, stock: 0, minStock: 0, unit: 'bowl', trackStock: false },
  { name: 'Fresh Mint Margarita', sku: 'DRK-001', barcode: '', category: 'Drinks', costPrice: 80, sellingPrice: 260, stock: 0, minStock: 0, unit: 'glass', trackStock: false },
  { name: 'Karak Doodh Patti Chai', sku: 'DRK-002', barcode: '', category: 'Drinks', costPrice: 45, sellingPrice: 160, stock: 0, minStock: 0, unit: 'cup', trackStock: false },
];

export const EXPENSE_CATEGORIES = [
  'Supplies / Raw Material',
  'Rent & Utilities',
  'Staff Meals / Tea',
  'Staff Salary / Advance',
  'Gas / Fuel / Generator',
  'Packaging & Disposables',
  'Maintenance & Repair',
  'Delivery / Rider Expense',
  'Marketing & Ads',
  'Other Expense',
] as const;

export function exportExpensesCSV(store: StoreConfig, expenses: Expense[]): void {
  const rows: (string | number)[][] = [
    ['Date', 'Category', 'Title / Description', 'Amount', 'Payment Method', 'Paid To', 'Staff', 'Note'],
    ...expenses.map((e) => [
      e.dateKey,
      e.category,
      e.title,
      e.amount.toFixed(2),
      e.paymentMethod === 'bank_qr' ? 'Bank/QR' : e.paymentMethod.toUpperCase(),
      e.paidTo || '-',
      e.employeeName || '-',
      e.note || '-',
    ]),
  ];
  const slug = store.name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  triggerCsvDownload(`${slug}-expenses-${getTodayDateKey()}.csv`, rows);
}

export function exportUdhaarCSV(store: StoreConfig, customers: Customer[]): void {
  const rows: (string | number)[][] = [
    [
      'Customer Name',
      'Phone',
      'Address',
      'Orders Count',
      'Total Udhaar Issued',
      'Total Paid (Wasooli)',
      'Remaining Udhaar Balance',
      'Credit Limit',
      'Notes',
    ],
    ...customers.map((c) => [
      c.name,
      c.phone,
      c.address || '-',
      c.orderCount ?? 0,
      (c.totalCreditIssued ?? 0).toFixed(2),
      (c.totalCreditPaid ?? 0).toFixed(2),
      (c.creditBalance ?? 0).toFixed(2),
      (c.creditLimit ?? 0) > 0 ? (c.creditLimit ?? 0).toFixed(2) : 'No Limit',
      c.notes || '-',
    ]),
  ];
  const slug = store.name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  triggerCsvDownload(`${slug}-customer-udhaar-${getTodayDateKey()}.csv`, rows);
}

export function generatePurchaseBillNumber(storeName: string): string {
  const prefix =
    storeName
      .replace(/[^a-zA-Z0-9]/g, '')
      .toUpperCase()
      .slice(0, 3) || 'POS';
  const now = new Date();
  const ymd = `${String(now.getFullYear()).slice(-2)}${String(now.getMonth() + 1).padStart(2, '0')}${String(
    now.getDate()
  ).padStart(2, '0')}`;
  const seq = String(Math.floor(1000 + Math.random() * 9000));
  return `PUR-${prefix}-${ymd}-${seq}`;
}

export function exportSuppliersCSV(store: StoreConfig, suppliers: Supplier[]): void {
  const rows: (string | number)[][] = [
    [
      'Supplier Name',
      'Contact Person',
      'Phone',
      'Address',
      'Bills Count',
      'Total Purchased',
      'Total Paid',
      'Remaining Payable',
      'Status',
      'Notes',
    ],
    ...suppliers.map((s) => [
      s.name,
      s.contactPerson || '-',
      s.phone || '-',
      s.address || '-',
      s.billCount ?? 0,
      (s.totalPurchased ?? 0).toFixed(2),
      (s.totalPaid ?? 0).toFixed(2),
      (s.payableBalance ?? 0).toFixed(2),
      s.active ? 'Active' : 'Inactive',
      s.notes || '-',
    ]),
  ];
  const slug = store.name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  triggerCsvDownload(`${slug}-suppliers-${getTodayDateKey()}.csv`, rows);
}

export function exportPurchaseBillsCSV(store: StoreConfig, bills: PurchaseBill[]): void {
  const rows: (string | number)[][] = [
    [
      'Date',
      'Bill #',
      'Supplier',
      'Status',
      'Items Count',
      'Subtotal',
      'Discount',
      'Other Charges',
      'Total Bill',
      'Paid Amount',
      'Balance Due',
      'Payment Method',
      'Note',
    ],
    ...bills.map((b) => [
      b.dateKey,
      b.billNumber,
      b.supplierName,
      b.status,
      b.itemCount,
      b.subtotal.toFixed(2),
      b.discount.toFixed(2),
      b.otherCharges.toFixed(2),
      b.total.toFixed(2),
      b.paidAmount.toFixed(2),
      b.balanceDue.toFixed(2),
      b.paymentMethod === 'credit'
        ? b.paidAmount > 0
          ? `PARTIAL (${(b.initialPaymentMethod ?? 'cash').toUpperCase()} + CREDIT)`
          : 'CREDIT / PAYABLE'
        : b.paymentMethod === 'bank_qr'
        ? 'Bank/QR'
        : b.paymentMethod.toUpperCase(),
      b.note || '-',
    ]),
  ];
  const slug = store.name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  triggerCsvDownload(`${slug}-purchase-bills-${getTodayDateKey()}.csv`, rows);
}

export function refreshApp(): void {
  if (typeof window === 'undefined') return;
  const hasSw =
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    Boolean(navigator.serviceWorker.controller);
  if (typeof navigator !== 'undefined' && !navigator.onLine && !hasSw) {
    return;
  }
  window.location.reload();
}
