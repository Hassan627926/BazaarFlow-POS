import {
  doc,
  increment,
  runTransaction,
  serverTimestamp,
  type DocumentReference,
  type Firestore,
} from 'firebase/firestore';
import { db as defaultDb } from '../firebase';
import {
  BLUEPRINT_LIMITS,
  type ExchangeReplacementItem,
  type ExpensePaymentMethod,
  type FbrSyncStatus,
  type ProductVariant,
  type ReturnItem,
  type ReturnMethod,
  type ReturnRecord,
  type Sale,
  type SaleItem,
} from '../types';
import {
  generateSafeId,
  getLineItemKey,
  getTodayDateKey,
  recomputeParentStockFromVariants,
} from './posHelpers';
import { findVariantMatchIndex } from './variantStockTransactions';

export const RETURN_REASON_PRESETS = [
  'Defective / Damaged',
  'Wrong Size / Item',
  'Customer Changed Mind',
  'Quality Issue',
  'Expired / Spoiled',
] as const;

export type ReturnTxErrorCode =
  | 'OFFLINE'
  | 'INVALID_REASON'
  | 'INVALID_ITEMS'
  | 'SALE_NOT_FOUND'
  | 'SALE_VOIDED'
  | 'OVER_RETURN'
  | 'EXCHANGE_PRODUCT_NOT_FOUND'
  | 'EXCHANGE_PRODUCT_INACTIVE'
  | 'INSUFFICIENT_EXCHANGE_STOCK'
  | 'CUSTOMER_NOT_FOUND'
  | 'PERMISSION_DENIED';

export class ReturnTxError extends Error {
  readonly code: ReturnTxErrorCode;

  constructor(code: ReturnTxErrorCode, message: string) {
    super(message);
    this.name = 'ReturnTxError';
    this.code = code;
  }
}

export interface ReturnTxSnapshotLike<T = Record<string, unknown>> {
  exists(): boolean;
  id: string;
  data(): T | undefined;
}

export interface ReturnTxLike {
  get<T = Record<string, unknown>>(ref: DocumentReference<T>): Promise<ReturnTxSnapshotLike<T>>;
  set(ref: DocumentReference<unknown>, data: Record<string, unknown>): void;
  update(ref: DocumentReference<unknown>, data: Record<string, unknown>): void;
}

export type ReturnTxRunnerFn = <T>(
  firestore: Firestore,
  updateFunction: (tx: ReturnTxLike) => Promise<T>
) => Promise<T>;

export type ReturnDocRefFactoryFn = (
  firestore: Firestore,
  path: string,
  ...pathSegments: string[]
) => DocumentReference<Record<string, unknown>>;

let customOnlineChecker: (() => boolean) | null = null;
let customTxRunner: ReturnTxRunnerFn | null = null;
let customDocRefFactory: ReturnDocRefFactoryFn | null = null;
let customIncrementFn: ((n: number) => unknown) | null = null;
let customServerTimestampFn: (() => unknown) | null = null;

function isReturnTxOnline(): boolean {
  if (customOnlineChecker) return customOnlineChecker();
  if (typeof navigator === 'undefined') return true;
  return navigator.onLine !== false;
}

function getTxRunner(): ReturnTxRunnerFn {
  if (customTxRunner) return customTxRunner;
  return (firestore, fn) =>
    runTransaction(firestore, (tx) => fn(tx as unknown as ReturnTxLike));
}

function getDocRef(
  firestore: Firestore,
  path: string,
  ...segments: string[]
): DocumentReference<Record<string, unknown>> {
  if (customDocRefFactory) {
    return customDocRefFactory(firestore, path, ...segments);
  }
  return doc(firestore, path, ...segments) as DocumentReference<Record<string, unknown>>;
}

function getIncrementSentinel(n: number): unknown {
  return customIncrementFn ? customIncrementFn(n) : increment(n);
}

function getServerTimestampSentinel(): unknown {
  return customServerTimestampFn ? customServerTimestampFn() : serverTimestamp();
}

export function generateCreditNoteNumber(storeName: string): string {
  const prefix =
    storeName
      .replace(/[^a-zA-Z0-9]/g, '')
      .toUpperCase()
      .slice(0, 3) || 'POS';
  const now = new Date();
  const ymd = `${String(now.getFullYear()).slice(-2)}${String(now.getMonth() + 1).padStart(
    2,
    '0'
  )}${String(now.getDate()).padStart(2, '0')}`;
  const seq = String(Math.floor(1000 + Math.random() * 9000));
  return `CN-${prefix}-${ymd}-${seq}`.slice(0, BLUEPRINT_LIMITS.CREDIT_NOTE_NUMBER_MAX);
}

export function getRemainingReturnableQty(
  sale: Pick<Sale, 'returnedQtyByKey'>,
  item: Pick<SaleItem, 'productId' | 'variantId' | 'variantName' | 'note' | 'quantity'>
): number {
  const key = getLineItemKey(item);
  const originalQty = Math.max(0, Number(item.quantity) || 0);
  const already = Math.max(0, Number(sale.returnedQtyByKey?.[key] ?? 0) || 0);
  return Math.max(0, Number((originalQty - already).toFixed(2)));
}

export function getSaleRemainingReturnableTotalQty(
  sale: Pick<Sale, 'items' | 'returnedQtyByKey' | 'status'>
): number {
  if (sale.status !== 'completed' || !Array.isArray(sale.items)) return 0;
  return Number(
    sale.items
      .reduce((acc, item) => acc + getRemainingReturnableQty(sale, item), 0)
      .toFixed(2)
  );
}

export function getReturnCashOutflow(r: Pick<
  ReturnRecord,
  'refundMethod' | 'refundTotal' | 'cashRefundedAmount' | 'netExchangeDelta' | 'exchangeNetMethod'
>): number {
  if (r.refundMethod === 'cash') {
    const val = typeof r.cashRefundedAmount === 'number' ? r.cashRefundedAmount : r.refundTotal;
    return Number.isFinite(val) && val > 0 ? Number(val.toFixed(2)) : 0;
  }
  if (r.refundMethod === 'udhaar_adjust') {
    const val = Number(r.cashRefundedAmount ?? 0);
    return Number.isFinite(val) && val > 0 ? Number(val.toFixed(2)) : 0;
  }
  if (r.refundMethod === 'exchange_net') {
    const delta = Number(r.netExchangeDelta ?? 0);
    if (delta < 0 && (r.exchangeNetMethod ?? 'cash') === 'cash') {
      const val =
        typeof r.cashRefundedAmount === 'number' ? r.cashRefundedAmount : Math.abs(delta);
      return Number.isFinite(val) && val > 0 ? Number(val.toFixed(2)) : 0;
    }
    return 0;
  }
  return 0;
}

export function getReturnCashInflow(r: Pick<
  ReturnRecord,
  'refundMethod' | 'netExchangeDelta' | 'exchangeNetMethod'
>): number {
  if (r.refundMethod !== 'exchange_net') return 0;
  const delta = Number(r.netExchangeDelta ?? 0);
  if (delta > 0 && (r.exchangeNetMethod ?? 'cash') === 'cash') {
    return Number.isFinite(delta) ? Number(delta.toFixed(2)) : 0;
  }
  return 0;
}

export interface ProportionalReturnBreakdownResult {
  items: ReturnItem[];
  refundSubtotal: number;
  refundDiscount: number;
  refundTax: number;
  refundTotal: number;
  returnCostTotal: number;
  nextReturnedQtyByKey: Record<string, number>;
  nextTotalReturnedAmount: number;
  allOriginalItemsNowReturned: boolean;
}

/**
 * Calculates per-item & aggregate refund breakdown for selected line quantities,
 * proportionally allocating bill-level discount and tax with last-item rounding
 * remainder and enforcing a cumulative cap at `sale.total`.
 */
export function calculateProportionalReturnBreakdown(params: {
  sale: Pick<
    Sale,
    | 'items'
    | 'subtotal'
    | 'discount'
    | 'serviceChargeAmount'
    | 'taxRate'
    | 'taxAmount'
    | 'total'
    | 'returnedQtyByKey'
    | 'totalReturnedAmount'
  >;
  selectedLines: Array<{ lineKey: string; returnQty: number }>;
}): ProportionalReturnBreakdownResult {
  const { sale, selectedLines } = params;
  const existingReturnedMap: Record<string, number> = {
    ...(sale.returnedQtyByKey ?? {}),
  };

  // Deduplicate selected lines by lineKey
  const requestedByKey = new Map<string, number>();
  for (const sel of selectedLines) {
    const qty = Number(Number(sel.returnQty || 0).toFixed(2));
    if (!sel.lineKey || !Number.isFinite(qty) || qty <= 0) continue;
    requestedByKey.set(
      sel.lineKey,
      Number(((requestedByKey.get(sel.lineKey) ?? 0) + qty).toFixed(2))
    );
  }

  if (requestedByKey.size === 0) {
    throw new ReturnTxError('INVALID_ITEMS', 'Select at least one item quantity to return.');
  }

  // Merge duplicate sale items under identical lineKey cleanly by matching first or summing originalQty
  const aggregatedSaleLines = new Map<
    string,
    {
      item: SaleItem;
      originalQty: number;
      lineTotal: number;
    }
  >();
  for (const it of sale.items) {
    const key = getLineItemKey(it);
    const prev = aggregatedSaleLines.get(key);
    const qty = Math.max(0, Number(it.quantity) || 0);
    const lTotal = Math.max(0, Number(it.lineTotal) || 0);
    if (!prev) {
      aggregatedSaleLines.set(key, {
        item: it,
        originalQty: qty,
        lineTotal: lTotal,
      });
    } else {
      aggregatedSaleLines.set(key, {
        item: prev.item,
        originalQty: Number((prev.originalQty + qty).toFixed(2)),
        lineTotal: Number((prev.lineTotal + lTotal).toFixed(2)),
      });
    }
  }

  const nextReturnedQtyByKey: Record<string, number> = { ...existingReturnedMap };
  const resolvedLines: Array<{
    key: string;
    item: SaleItem;
    originalQty: number;
    returnQty: number;
    lineRefundSubtotal: number;
    lineCostTotal: number;
  }> = [];

  for (const [key, returnQty] of requestedByKey.entries()) {
    const found = aggregatedSaleLines.get(key);
    if (!found) {
      throw new ReturnTxError('INVALID_ITEMS', 'One of the selected items is not on this bill.');
    }
    const alreadyReturned = Math.max(0, Number(existingReturnedMap[key] ?? 0));
    const remaining = Math.max(0, Number((found.originalQty - alreadyReturned).toFixed(2)));
    if (returnQty > remaining + 0.0001) {
      throw new ReturnTxError(
        'OVER_RETURN',
        `Cannot return ${returnQty} of ${found.item.name} — only ${remaining} remaining.`
      );
    }

    const effectiveReturnQty = Math.min(remaining, returnQty);
    const isReturningFullLineFromScratch =
      alreadyReturned === 0 && Math.abs(effectiveReturnQty - found.originalQty) < 0.001;
    const isReturningFinalSlice =
      alreadyReturned > 0 && Math.abs(effectiveReturnQty - remaining) < 0.001;

    let lineRefundSubtotal = 0;
    if (isReturningFullLineFromScratch) {
      lineRefundSubtotal = Number(found.lineTotal.toFixed(2));
    } else if (isReturningFinalSlice && found.originalQty > 0) {
      const priorSub = Number(
        ((alreadyReturned / found.originalQty) * found.lineTotal).toFixed(2)
      );
      lineRefundSubtotal = Math.max(0, Number((found.lineTotal - priorSub).toFixed(2)));
    } else if (found.originalQty > 0) {
      lineRefundSubtotal = Number(
        ((effectiveReturnQty / found.originalQty) * found.lineTotal).toFixed(2)
      );
    }

    nextReturnedQtyByKey[key] = Number((alreadyReturned + effectiveReturnQty).toFixed(2));
    resolvedLines.push({
      key,
      item: found.item,
      originalQty: found.originalQty,
      returnQty: effectiveReturnQty,
      lineRefundSubtotal,
      lineCostTotal: Number((effectiveReturnQty * (Number(found.item.costPrice) || 0)).toFixed(2)),
    });
  }

  let allOriginalItemsNowReturned = true;
  aggregatedSaleLines.forEach((entry, key) => {
    const finalRet = Math.max(0, Number(nextReturnedQtyByKey[key] ?? 0));
    if (finalRet + 0.001 < entry.originalQty) {
      allOriginalItemsNowReturned = false;
    }
  });

  const safeSubtotal = Math.max(0, Number(sale.subtotal) || 0);
  const safeDiscount = Math.max(0, Number(sale.discount) || 0);
  const safeTaxAmount = Math.max(0, Number(sale.taxAmount) || 0);
  const safeServiceCharge = Math.max(0, Number(sale.serviceChargeAmount ?? 0) || 0);
  const priorTotalReturned = Math.max(0, Number(sale.totalReturnedAmount ?? 0) || 0);

  const refundSubtotal = Number(
    resolvedLines.reduce((acc, l) => acc + l.lineRefundSubtotal, 0).toFixed(2)
  );
  const returnCostTotal = Number(
    resolvedLines.reduce((acc, l) => acc + l.lineCostTotal, 0).toFixed(2)
  );

  const discountRatio = safeSubtotal > 0 ? Math.min(1, safeDiscount / safeSubtotal) : 0;
  const taxableBase = Math.max(0, safeSubtotal - safeDiscount);
  const effectiveTaxFactor =
    safeTaxAmount <= 0
      ? 0
      : Number(sale.taxRate || 0) > 0
      ? Number(sale.taxRate) / 100
      : taxableBase > 0
      ? Math.min(0.5, safeTaxAmount / taxableBase)
      : 0;

  let batchTargetDiscount: number;
  let batchTargetTax: number;

  if (allOriginalItemsNowReturned && priorTotalReturned === 0) {
    batchTargetDiscount = Number(safeDiscount.toFixed(2));
    batchTargetTax =
      safeServiceCharge === 0
        ? Number(safeTaxAmount.toFixed(2))
        : Number(
            Math.min(
              safeTaxAmount,
              Math.max(0, (refundSubtotal - batchTargetDiscount) * effectiveTaxFactor)
            ).toFixed(2)
          );
  } else {
    batchTargetDiscount = Number((refundSubtotal * discountRatio).toFixed(2));
    batchTargetTax = Number(
      (Math.max(0, refundSubtotal - batchTargetDiscount) * effectiveTaxFactor).toFixed(2)
    );
  }

  // Distribute batch discount and tax across selected lines, giving rounding remainder to last line
  let discAssigned = 0;
  let taxAssigned = 0;

  const draftedItems: ReturnItem[] = resolvedLines.map((line, idx) => {
    const isLast = idx === resolvedLines.length - 1;
    const share = refundSubtotal > 0 ? line.lineRefundSubtotal / refundSubtotal : 0;

    const lineDisc = isLast
      ? Number(Math.max(0, batchTargetDiscount - discAssigned).toFixed(2))
      : Number((batchTargetDiscount * share).toFixed(2));
    discAssigned = Number((discAssigned + lineDisc).toFixed(2));

    const lineTax = isLast
      ? Number(Math.max(0, batchTargetTax - taxAssigned).toFixed(2))
      : Number((batchTargetTax * share).toFixed(2));
    taxAssigned = Number((taxAssigned + lineTax).toFixed(2));

    const lineRefundTotal = Math.max(
      0,
      Number((line.lineRefundSubtotal - lineDisc + lineTax).toFixed(2))
    );

    return {
      lineKey: line.key,
      productId: line.item.productId,
      name: line.item.name,
      ...(line.item.variantId ? { variantId: line.item.variantId } : {}),
      ...(line.item.variantName ? { variantName: line.item.variantName } : {}),
      ...(line.item.note ? { note: line.item.note } : {}),
      originalQty: line.originalQty,
      returnQty: line.returnQty,
      unitPrice: Number((line.lineRefundSubtotal / Math.max(0.01, line.returnQty)).toFixed(2)),
      costPrice: Number(line.item.costPrice) || 0,
      lineRefundSubtotal: line.lineRefundSubtotal,
      lineRefundDiscount: lineDisc,
      lineRefundTax: lineTax,
      lineRefundTotal,
      sku: line.item.sku || '',
      barcode: line.item.barcode || '',
    };
  });

  // Enforce cumulative cap: priorTotalReturned + refundTotal <= sale.total
  const rawBatchTotal = Number((refundSubtotal - batchTargetDiscount + batchTargetTax).toFixed(2));
  const maxAllowedRefund = Math.max(0, Number((Number(sale.total) - priorTotalReturned).toFixed(2)));
  const refundTotal = Math.min(maxAllowedRefund, Math.max(0, rawBatchTotal));

  if (refundTotal < rawBatchTotal && draftedItems.length > 0) {
    const diff = Number((rawBatchTotal - refundTotal).toFixed(2));
    const last = draftedItems[draftedItems.length - 1];
    const taxReduction = Math.min(last.lineRefundTax, diff);
    last.lineRefundTax = Number((last.lineRefundTax - taxReduction).toFixed(2));
    last.lineRefundTotal = Math.max(0, Number((last.lineRefundTotal - diff).toFixed(2)));
    batchTargetTax = Number(
      draftedItems.reduce((acc, it) => acc + it.lineRefundTax, 0).toFixed(2)
    );
  }

  const nextTotalReturnedAmount = Math.min(
    Number(sale.total) || 0,
    Number((priorTotalReturned + refundTotal).toFixed(2))
  );

  return {
    items: draftedItems,
    refundSubtotal,
    refundDiscount: batchTargetDiscount,
    refundTax: batchTargetTax,
    refundTotal,
    returnCostTotal,
    nextReturnedQtyByKey,
    nextTotalReturnedAmount,
    allOriginalItemsNowReturned,
  };
}

export function computeUdhaarRefundSplit(params: {
  customerCreditBalance: number;
  refundTotal: number;
  overflowMethod?: 'cash' | 'credit_note';
}): {
  creditReversed: number;
  cashRefundedAmount: number;
  creditNoteAmount: number;
  nextCreditBalance: number;
} {
  const safeBal = Math.max(0, Number(params.customerCreditBalance) || 0);
  const safeRefund = Math.max(0, Number(params.refundTotal) || 0);
  const overflowMethod = params.overflowMethod === 'credit_note' ? 'credit_note' : 'cash';

  const creditReversed = Number(Math.min(safeBal, safeRefund).toFixed(2));
  const overflow = Math.max(0, Number((safeRefund - creditReversed).toFixed(2)));
  const cashRefundedAmount = overflowMethod === 'cash' ? overflow : 0;
  const creditNoteAmount = overflowMethod === 'credit_note' ? overflow : 0;
  const nextCreditBalance = Math.max(0, Number((safeBal - creditReversed).toFixed(2)));

  return {
    creditReversed,
    cashRefundedAmount,
    creditNoteAmount,
    nextCreditBalance,
  };
}

export interface ExecutePartialReturnInput {
  storeId: string;
  storeName: string;
  ownerId: string;
  saleId: string;
  selectedLines: Array<{ lineKey: string; returnQty: number }>;
  exchangeItems?: ExchangeReplacementItem[];
  refundMethod: ReturnMethod;
  udhaarOverflowMethod?: 'cash' | 'credit_note';
  exchangeNetMethod?: ExpensePaymentMethod;
  reason: string;
  actorUid: string;
  actorName: string;
  employeeId?: string;
  employeeName?: string;
  fbrEnabled: boolean;
  fbrEnvironment?: 'sandbox' | 'production';
  matchedCustomerIdHint?: string;
  db?: Firestore;
}

export interface ExecutePartialReturnResult {
  returnRecord: ReturnRecord;
  updatedSalePatch: Pick<Sale, 'returnedQtyByKey' | 'totalReturnedAmount'>;
  needsFbrCreditNote: boolean;
  restoredProductCount: number;
  exchangedProductCount: number;
  auditLogId: string;
}

export async function executePartialReturnOrExchangeTx(
  input: ExecutePartialReturnInput
): Promise<ExecutePartialReturnResult> {
  const cleanReason = input.reason.trim().slice(0, BLUEPRINT_LIMITS.RETURN_REASON_MAX);
  if (cleanReason.length < 3) {
    throw new ReturnTxError(
      'INVALID_REASON',
      'Please enter a return/exchange reason of at least 3 characters.'
    );
  }

  if (!isReturnTxOnline()) {
    throw new ReturnTxError(
      'OFFLINE',
      'Internet connection is required to atomically record this return/exchange and update stock.'
    );
  }

  const actorUid = String(input.actorUid || '').trim().slice(0, 128);
  const actorName = (
    input.actorName.trim() || 'Authorized Staff'
  ).slice(0, BLUEPRINT_LIMITS.AUDIT_ACTOR_NAME_MAX);

  if (!actorUid || !BLUEPRINT_LIMITS.ID_REGEX.test(actorUid)) {
    throw new ReturnTxError(
      'PERMISSION_DENIED',
      'Authenticated user session is required before processing returns.'
    );
  }

  const exchangeItems: ExchangeReplacementItem[] = Array.isArray(input.exchangeItems)
    ? input.exchangeItems.filter((it) => it && it.productId && Number(it.quantity) > 0)
    : [];

  if (exchangeItems.length > BLUEPRINT_LIMITS.SALE_ITEMS_MAX) {
    throw new ReturnTxError(
      'INVALID_ITEMS',
      `Exchange items cannot exceed ${BLUEPRINT_LIMITS.SALE_ITEMS_MAX} lines.`
    );
  }

  const isExchangeMode = exchangeItems.length > 0;
  const effectiveRefundMethod: ReturnMethod = isExchangeMode
    ? 'exchange_net'
    : input.refundMethod;

  const firestore = input.db ?? defaultDb;
  const runTx = getTxRunner();
  const returnId = generateSafeId('ret');
  const auditLogId = generateSafeId('audit');
  const creditNoteNumber = generateCreditNoteNumber(input.storeName);
  const dateKey = getTodayDateKey();

  return runTx(firestore, async (tx) => {
    // ── PHASE 1: ALL READS FIRST ────────────────────────────────────────────
    const saleRef = getDocRef(firestore, 'stores', input.storeId, 'sales', input.saleId);
    const saleSnap = await tx.get(saleRef);
    if (!saleSnap.exists()) {
      throw new ReturnTxError('SALE_NOT_FOUND', 'This bill no longer exists.');
    }

    const rawSale = saleSnap.data() ?? {};
    if (rawSale.status !== 'completed') {
      throw new ReturnTxError(
        'SALE_VOIDED',
        'Voided bills cannot be partially returned or exchanged.'
      );
    }

    const freshSale: Sale = {
      ...(rawSale as unknown as Sale),
      id: input.saleId,
    };

    const breakdown = calculateProportionalReturnBreakdown({
      sale: freshSale,
      selectedLines: input.selectedLines,
    });

    // Gather all unique product IDs across returned items AND replacement exchange items
    const exchangeProductIdSet = new Set<string>(
      exchangeItems.map((it) => String(it.productId || '').trim()).filter(Boolean)
    );
    const allProductIdSet = new Set<string>();
    for (const rItem of breakdown.items) {
      if (rItem.productId) allProductIdSet.add(rItem.productId);
    }
    exchangeProductIdSet.forEach((pid) => allProductIdSet.add(pid));

    const sortedProductIds = Array.from(allProductIdSet).sort();
    const productRefs = sortedProductIds.map((pid) => ({
      pid,
      ref: getDocRef(firestore, 'stores', input.storeId, 'products', pid),
    }));
    const productSnaps = await Promise.all(productRefs.map((p) => tx.get(p.ref)));
    const productSnapMap = new Map<string, ReturnTxSnapshotLike<Record<string, unknown>>>();
    productRefs.forEach((entry, idx) => {
      productSnapMap.set(entry.pid, productSnaps[idx]);
    });

    // Optional customer read for Udhaar adjust
    const cleanDigits = String(rawSale.customerPhone ?? '')
      .replace(/\D/g, '')
      .slice(0, 24);
    const candidateCustId =
      typeof rawSale.customerId === 'string' && rawSale.customerId.trim()
        ? rawSale.customerId.trim()
        : input.matchedCustomerIdHint && input.matchedCustomerIdHint.trim()
        ? input.matchedCustomerIdHint.trim()
        : cleanDigits.length >= 4
        ? `cust_${cleanDigits}`
        : '';

    const shouldLookupCustomer =
      effectiveRefundMethod === 'udhaar_adjust' && Boolean(candidateCustId);
    const custRef = shouldLookupCustomer
      ? getDocRef(firestore, 'stores', input.storeId, 'customers', candidateCustId)
      : null;
    const custSnap = custRef ? await tx.get(custRef) : null;

    // ── PHASE 2: VALIDATION, STOCK MUTATION PLAN & FINANCIAL MATH ───────────
    // 2A. Group returned quantities per product
    const returnReqsByProduct = new Map<
      string,
      Array<{ variantId?: string; variantName?: string; qty: number }>
    >();
    for (const rItem of breakdown.items) {
      const list = returnReqsByProduct.get(rItem.productId) ?? [];
      list.push({
        variantId: rItem.variantId,
        variantName: rItem.variantName,
        qty: rItem.returnQty,
      });
      returnReqsByProduct.set(rItem.productId, list);
    }

    // 2B. Group exchange replacement deductions per product
    const exchangeReqsByProduct = new Map<
      string,
      Array<{ variantId?: string; variantName?: string; name: string; qty: number }>
    >();
    for (const eItem of exchangeItems) {
      const pid = String(eItem.productId || '').trim();
      const qty = Math.max(0, Number(eItem.quantity) || 0);
      if (!pid || qty <= 0) continue;
      const list = exchangeReqsByProduct.get(pid) ?? [];
      list.push({
        variantId: eItem.variantId,
        variantName: eItem.variantName,
        name: eItem.name,
        qty,
      });
      exchangeReqsByProduct.set(pid, list);
    }

    const originalInvoiceNumber = String(rawSale.invoiceNumber || input.saleId).slice(
      0,
      BLUEPRINT_LIMITS.INVOICE_MAX
    );

    interface PlannedStockLog {
      variantId?: string;
      variantName?: string;
      change: number;
      previousStock: number;
      newStock: number;
      reason: 'return_restore' | 'sale';
      note: string;
    }

    interface PlannedProductMutation {
      pid: string;
      ref: DocumentReference<Record<string, unknown>>;
      productName: string;
      hasVariantsUpdate: boolean;
      updatedVariants?: ProductVariant[];
      nextParentStock: number;
      netParentDelta: number;
      logs: PlannedStockLog[];
    }

    const productMutations: PlannedProductMutation[] = [];
    let restoredProductCount = 0;
    let exchangedProductCount = 0;

    for (const entry of productRefs) {
      const pSnap = productSnapMap.get(entry.pid);
      const isExchangeTarget = exchangeProductIdSet.has(entry.pid);
      if (!pSnap || !pSnap.exists()) {
        if (isExchangeTarget) {
          throw new ReturnTxError(
            'EXCHANGE_PRODUCT_NOT_FOUND',
            'One of the selected exchange replacement items was deleted or does not exist.'
          );
        }
        continue;
      }

      const pData = pSnap.data() ?? {};
      if (isExchangeTarget && pData.active === false) {
        throw new ReturnTxError(
          'EXCHANGE_PRODUCT_INACTIVE',
          `${String(pData.name || 'Item')} is inactive and cannot be added to an exchange.`
        );
      }

      if (pData.trackStock === false) {
        continue;
      }

      const productName = String(pData.name || 'Item').slice(0, BLUEPRINT_LIMITS.PRODUCT_NAME_MAX);
      const unit = String(pData.unit || 'pcs');
      const initialParentStock = Number.isFinite(Number(pData.stock))
        ? Math.max(0, Number(pData.stock))
        : 0;
      const rawVariants = Array.isArray(pData.variants)
        ? (pData.variants as ProductVariant[])
        : [];
      const hasVarStock =
        rawVariants.length > 0 &&
        rawVariants.some((v) => typeof v?.stock === 'number' && Number.isFinite(v.stock));

      const retReqs = returnReqsByProduct.get(entry.pid) ?? [];
      const excReqs = exchangeReqsByProduct.get(entry.pid) ?? [];
      if (retReqs.length === 0 && excReqs.length === 0) continue;

      if (retReqs.length > 0) restoredProductCount += 1;
      if (excReqs.length > 0) exchangedProductCount += 1;

      const logs: PlannedStockLog[] = [];

      if (hasVarStock) {
        const updatedVariants = rawVariants.map((v) => ({ ...v }));
        let unmatchedReturnQty = 0;

        // Aggregate returns per matched variant index first
        const retAggByIdx = new Map<number, number>();
        for (const req of retReqs) {
          const vIdx = findVariantMatchIndex(updatedVariants, req.variantId, req.variantName);
          if (vIdx >= 0) {
            retAggByIdx.set(
              vIdx,
              Number(((retAggByIdx.get(vIdx) ?? 0) + req.qty).toFixed(2))
            );
          } else {
            unmatchedReturnQty = Number((unmatchedReturnQty + req.qty).toFixed(2));
          }
        }

        retAggByIdx.forEach((qty, vIdx) => {
          const targetVar = updatedVariants[vIdx];
          const prevVar =
            typeof targetVar.stock === 'number' && Number.isFinite(targetVar.stock)
              ? Math.max(0, Number(targetVar.stock))
              : 0;
          const nextVar = Math.min(10_000_000, Number((prevVar + qty).toFixed(2)));
          updatedVariants[vIdx] = { ...targetVar, stock: nextVar };
          logs.push({
            variantId: targetVar.id,
            variantName: targetVar.name,
            change: qty,
            previousStock: prevVar,
            newStock: nextVar,
            reason: 'return_restore',
            note: `Return ${creditNoteNumber} (${originalInvoiceNumber}) · ${targetVar.name}`.slice(
              0,
              BLUEPRINT_LIMITS.STOCK_NOTE_MAX
            ),
          });
        });

        // Aggregate exchange deductions per matched variant index
        const excAggByIdx = new Map<number, number>();
        let unmatchedExchangeQty = 0;
        for (const req of excReqs) {
          const vIdx = findVariantMatchIndex(updatedVariants, req.variantId, req.variantName);
          if (vIdx >= 0) {
            excAggByIdx.set(
              vIdx,
              Number(((excAggByIdx.get(vIdx) ?? 0) + req.qty).toFixed(2))
            );
          } else if (req.variantId || req.variantName) {
            throw new ReturnTxError(
              'EXCHANGE_PRODUCT_NOT_FOUND',
              `Selected variant for ${req.name} no longer exists.`
            );
          } else {
            unmatchedExchangeQty = Number((unmatchedExchangeQty + req.qty).toFixed(2));
          }
        }

        excAggByIdx.forEach((qty, vIdx) => {
          const targetVar = updatedVariants[vIdx];
          const prevVar =
            typeof targetVar.stock === 'number' && Number.isFinite(targetVar.stock)
              ? Math.max(0, Number(targetVar.stock))
              : 0;
          if (qty > prevVar) {
            throw new ReturnTxError(
              'INSUFFICIENT_EXCHANGE_STOCK',
              prevVar <= 0
                ? `${productName} (${targetVar.name}) is out of stock.`
                : `Only ${prevVar} ${unit} available for ${productName} (${targetVar.name}).`
            );
          }
          const nextVar = Math.max(0, Number((prevVar - qty).toFixed(2)));
          updatedVariants[vIdx] = { ...targetVar, stock: nextVar };
          logs.push({
            variantId: targetVar.id,
            variantName: targetVar.name,
            change: Number((-qty).toFixed(2)),
            previousStock: prevVar,
            newStock: nextVar,
            reason: 'sale',
            note: `Exchange ${creditNoteNumber} (${originalInvoiceNumber}) · ${targetVar.name}`.slice(
              0,
              BLUEPRINT_LIMITS.STOCK_NOTE_MAX
            ),
          });
        });

        let nextParent = recomputeParentStockFromVariants(updatedVariants, initialParentStock);
        if (unmatchedReturnQty > 0) {
          const prevP = nextParent;
          nextParent = Math.min(10_000_000, Number((prevP + unmatchedReturnQty).toFixed(2)));
          logs.push({
            change: unmatchedReturnQty,
            previousStock: prevP,
            newStock: nextParent,
            reason: 'return_restore',
            note: `Return ${creditNoteNumber} (${originalInvoiceNumber})`.slice(
              0,
              BLUEPRINT_LIMITS.STOCK_NOTE_MAX
            ),
          });
        }
        if (unmatchedExchangeQty > 0) {
          if (unmatchedExchangeQty > nextParent) {
            throw new ReturnTxError(
              'INSUFFICIENT_EXCHANGE_STOCK',
              `Only ${nextParent} ${unit} available for ${productName}.`
            );
          }
          const prevP = nextParent;
          nextParent = Math.max(0, Number((prevP - unmatchedExchangeQty).toFixed(2)));
          logs.push({
            change: Number((-unmatchedExchangeQty).toFixed(2)),
            previousStock: prevP,
            newStock: nextParent,
            reason: 'sale',
            note: `Exchange ${creditNoteNumber} (${originalInvoiceNumber})`.slice(
              0,
              BLUEPRINT_LIMITS.STOCK_NOTE_MAX
            ),
          });
        }

        productMutations.push({
          pid: entry.pid,
          ref: entry.ref,
          productName,
          hasVariantsUpdate: true,
          updatedVariants,
          nextParentStock: Math.min(10_000_000, nextParent),
          netParentDelta: Number((nextParent - initialParentStock).toFixed(2)),
          logs,
        });
      } else {
        const retQtySum = Number(retReqs.reduce((acc, r) => acc + r.qty, 0).toFixed(2));
        const excQtySum = Number(excReqs.reduce((acc, r) => acc + r.qty, 0).toFixed(2));

        let runningStock = initialParentStock;
        if (retQtySum > 0) {
          const prev = runningStock;
          runningStock = Math.min(10_000_000, Number((prev + retQtySum).toFixed(2)));
          logs.push({
            change: retQtySum,
            previousStock: prev,
            newStock: runningStock,
            reason: 'return_restore',
            note: `Return ${creditNoteNumber} (${originalInvoiceNumber})`.slice(
              0,
              BLUEPRINT_LIMITS.STOCK_NOTE_MAX
            ),
          });
        }

        if (excQtySum > 0) {
          if (excQtySum > runningStock) {
            throw new ReturnTxError(
              'INSUFFICIENT_EXCHANGE_STOCK',
              runningStock <= 0
                ? `${productName} is out of stock.`
                : `Only ${runningStock} ${unit} available for ${productName}.`
            );
          }
          const prev = runningStock;
          runningStock = Math.max(0, Number((prev - excQtySum).toFixed(2)));
          logs.push({
            change: Number((-excQtySum).toFixed(2)),
            previousStock: prev,
            newStock: runningStock,
            reason: 'sale',
            note: `Exchange ${creditNoteNumber} (${originalInvoiceNumber})`.slice(
              0,
              BLUEPRINT_LIMITS.STOCK_NOTE_MAX
            ),
          });
        }

        productMutations.push({
          pid: entry.pid,
          ref: entry.ref,
          productName,
          hasVariantsUpdate: false,
          nextParentStock: runningStock,
          netParentDelta: Number((runningStock - initialParentStock).toFixed(2)),
          logs,
        });
      }
    }

    // 2C. Exchange totals + Settlement split
    let exchangeNewSubtotal = 0;
    let exchangeNewTax = 0;
    let exchangeNewTotal = 0;
    let exchangeNewCostTotal = 0;
    let netExchangeDelta = 0;
    let cashRefundedAmount = 0;
    let creditNoteAmount = 0;
    let creditReversed = 0;
    let customerPrevBal = 0;
    let customerNextBal = 0;
    let customerNextIssued = 0;
    let custData: Record<string, unknown> | undefined;

    if (isExchangeMode) {
      exchangeNewSubtotal = Number(
        exchangeItems.reduce((acc, it) => acc + (Number(it.lineTotal) || 0), 0).toFixed(2)
      );
      exchangeNewCostTotal = Number(
        exchangeItems
          .reduce(
            (acc, it) => acc + (Number(it.costPrice) || 0) * (Number(it.quantity) || 0),
            0
          )
          .toFixed(2)
      );
      const effectiveTaxRate = Number(rawSale.taxAmount ?? 0) > 0 ? Number(rawSale.taxRate ?? 0) : 0;
      exchangeNewTax =
        effectiveTaxRate > 0
          ? Number(((exchangeNewSubtotal * effectiveTaxRate) / 100).toFixed(2))
          : 0;
      exchangeNewTotal = Number((exchangeNewSubtotal + exchangeNewTax).toFixed(2));
      netExchangeDelta = Number((exchangeNewTotal - breakdown.refundTotal).toFixed(2));

      if (netExchangeDelta < 0) {
        const refundBal = Math.abs(netExchangeDelta);
        if (input.udhaarOverflowMethod === 'credit_note') {
          creditNoteAmount = refundBal;
        } else {
          cashRefundedAmount = refundBal;
        }
      }
    } else if (effectiveRefundMethod === 'cash') {
      cashRefundedAmount = breakdown.refundTotal;
    } else if (effectiveRefundMethod === 'credit_note') {
      creditNoteAmount = breakdown.refundTotal;
    } else if (effectiveRefundMethod === 'udhaar_adjust') {
      if (custSnap && custSnap.exists()) {
        custData = custSnap.data() ?? {};
        customerPrevBal = Number(
          (Number.isFinite(Number(custData.creditBalance))
            ? Number(custData.creditBalance)
            : 0
          ).toFixed(2)
        );
        const split = computeUdhaarRefundSplit({
          customerCreditBalance: customerPrevBal,
          refundTotal: breakdown.refundTotal,
          overflowMethod: input.udhaarOverflowMethod ?? 'cash',
        });
        creditReversed = split.creditReversed;
        cashRefundedAmount = split.cashRefundedAmount;
        creditNoteAmount = split.creditNoteAmount;
        customerNextBal = split.nextCreditBalance;
        const prevIssued = Number.isFinite(Number(custData.totalCreditIssued))
          ? Number(custData.totalCreditIssued)
          : 0;
        customerNextIssued = Math.max(0, Number((prevIssued - creditReversed).toFixed(2)));
      } else {
        // Fallback safely if customer doc wasn't found so refund doesn't silently vanish
        if (input.udhaarOverflowMethod === 'credit_note') {
          creditNoteAmount = breakdown.refundTotal;
        } else {
          cashRefundedAmount = breakdown.refundTotal;
        }
      }
    }

    const needsFbrCreditNote = Boolean(
      input.fbrEnabled &&
        rawSale.fbrStatus === 'verified' &&
        typeof rawSale.fbrInvoiceNumber === 'string' &&
        rawSale.fbrInvoiceNumber.trim().length > 0
    );
    const initialFbrStatus: FbrSyncStatus = needsFbrCreditNote ? 'pending' : 'not_required';
    const fbrEnvironment =
      input.fbrEnvironment === 'production' || rawSale.fbrEnvironment === 'production'
        ? 'production'
        : 'sandbox';

    const resolvedCustomerName = String(
      custData?.name || rawSale.customerName || 'Walk-in Customer'
    ).slice(0, BLUEPRINT_LIMITS.CUSTOMER_NAME_MAX);
    const resolvedCustomerPhone = String(
      custData?.phone || rawSale.customerPhone || ''
    ).slice(0, BLUEPRINT_LIMITS.PHONE_MAX);

    const exchangeNetMethod: ExpensePaymentMethod | undefined = isExchangeMode
      ? input.exchangeNetMethod ?? 'cash'
      : undefined;

    const returnDocPayload: Record<string, unknown> = {
      ownerId: input.ownerId,
      storeId: input.storeId,
      creditNoteNumber,
      originalSaleId: input.saleId,
      originalInvoiceNumber,
      dateKey,
      items: breakdown.items,
      ...(isExchangeMode ? { exchangeItems } : {}),
      refundSubtotal: breakdown.refundSubtotal,
      refundDiscount: breakdown.refundDiscount,
      refundTax: breakdown.refundTax,
      refundTotal: breakdown.refundTotal,
      returnCostTotal: breakdown.returnCostTotal,
      ...(isExchangeMode
        ? {
            exchangeNewSubtotal,
            exchangeNewTax,
            exchangeNewTotal,
            exchangeNewCostTotal,
            netExchangeDelta,
            exchangeNetMethod,
          }
        : {}),
      refundMethod: effectiveRefundMethod,
      ...(creditReversed > 0 ? { creditReversed } : {}),
      ...(cashRefundedAmount > 0 ? { cashRefundedAmount } : {}),
      ...(creditNoteAmount > 0 ? { creditNoteAmount } : {}),
      ...(candidateCustId ? { customerId: candidateCustId.slice(0, 128) } : {}),
      ...(resolvedCustomerName ? { customerName: resolvedCustomerName } : {}),
      ...(resolvedCustomerPhone ? { customerPhone: resolvedCustomerPhone } : {}),
      reason: cleanReason,
      ...(input.employeeId ? { employeeId: input.employeeId.slice(0, 128) } : {}),
      ...(input.employeeName
        ? { employeeName: input.employeeName.slice(0, BLUEPRINT_LIMITS.EMPLOYEE_NAME_MAX) }
        : {}),
      actorUid,
      fbrStatus: initialFbrStatus,
      fbrEnvironment,
      createdAt: getServerTimestampSentinel(),
      updatedAt: getServerTimestampSentinel(),
    };

    // ── PHASE 3: ATOMIC WRITES ──────────────────────────────────────────────
    tx.update(saleRef, {
      returnedQtyByKey: breakdown.nextReturnedQtyByKey,
      totalReturnedAmount: breakdown.nextTotalReturnedAmount,
      updatedAt: getServerTimestampSentinel(),
    });

    productMutations.forEach((m, mIdx) => {
      if (m.hasVariantsUpdate && m.updatedVariants) {
        tx.update(m.ref, {
          stock: m.nextParentStock,
          variants: m.updatedVariants,
          updatedAt: getServerTimestampSentinel(),
        });
      } else if (m.netParentDelta !== 0) {
        tx.update(m.ref, {
          stock: getIncrementSentinel(m.netParentDelta),
          updatedAt: getServerTimestampSentinel(),
        });
      }

      m.logs.forEach((logEntry, lIdx) => {
        const logId = `${generateSafeId('log')}_${mIdx}_${lIdx}`;
        const logRef = getDocRef(firestore, 'stores', input.storeId, 'stockLogs', logId);
        tx.set(logRef, {
          ownerId: input.ownerId,
          storeId: input.storeId,
          productId: m.pid,
          productName: m.productName,
          ...(logEntry.variantId ? { variantId: logEntry.variantId.slice(0, 128) } : {}),
          ...(logEntry.variantName
            ? { variantName: logEntry.variantName.slice(0, BLUEPRINT_LIMITS.VARIANT_NAME_MAX) }
            : {}),
          change: logEntry.change,
          previousStock: logEntry.previousStock,
          newStock: logEntry.newStock,
          reason: logEntry.reason,
          note: logEntry.note,
          createdAt: getServerTimestampSentinel(),
        });
      });
    });

    if (custRef && custData && creditReversed > 0) {
      tx.update(custRef, {
        creditBalance: customerNextBal,
        totalCreditIssued: customerNextIssued,
        updatedAt: getServerTimestampSentinel(),
      });

      const ledgerId = generateSafeId('cl');
      const ledgerRef = getDocRef(firestore, 'stores', input.storeId, 'customerLedger', ledgerId);
      tx.set(ledgerRef, {
        ownerId: input.ownerId,
        storeId: input.storeId,
        customerId: custRef.id,
        customerName: resolvedCustomerName,
        customerPhone: resolvedCustomerPhone || '0000',
        dateKey,
        type: 'adjustment',
        amount: creditReversed,
        balanceAfter: customerNextBal,
        saleId: input.saleId,
        invoiceNumber: originalInvoiceNumber,
        note: `Partial return ${creditNoteNumber} (${originalInvoiceNumber}): ${cleanReason}`.slice(
          0,
          BLUEPRINT_LIMITS.LEDGER_NOTE_MAX
        ),
        ...(input.employeeId ? { employeeId: input.employeeId.slice(0, 128) } : {}),
        ...(input.employeeName
          ? { employeeName: input.employeeName.slice(0, BLUEPRINT_LIMITS.EMPLOYEE_NAME_MAX) }
          : {}),
        createdAt: getServerTimestampSentinel(),
      });
    }

    const returnRef = getDocRef(firestore, 'stores', input.storeId, 'returns', returnId);
    tx.set(returnRef, returnDocPayload);

    const auditRef = getDocRef(firestore, 'stores', input.storeId, 'auditLogs', auditLogId);
    tx.set(auditRef, {
      ownerId: input.ownerId,
      storeId: input.storeId,
      action: 'sale_return',
      targetCollection: 'returns',
      targetId: returnId,
      invoiceNumber: originalInvoiceNumber,
      reason: cleanReason,
      actorUid,
      actorName,
      before: {
        originalSaleId: input.saleId,
        priorTotalReturned: Number(rawSale.totalReturnedAmount ?? 0),
        ...(custData ? { creditBalance: customerPrevBal } : {}),
      },
      after: {
        creditNoteNumber,
        refundTotal: breakdown.refundTotal,
        refundMethod: effectiveRefundMethod,
        ...(isExchangeMode ? { exchangeNewTotal, netExchangeDelta } : {}),
        nextTotalReturnedAmount: breakdown.nextTotalReturnedAmount,
        ...(creditReversed > 0 ? { creditReversed, creditBalance: customerNextBal } : {}),
      },
      note: `${isExchangeMode ? 'Exchange' : 'Return'} ${creditNoteNumber} on ${originalInvoiceNumber} (${breakdown.items.length} line(s))`.slice(
        0,
        BLUEPRINT_LIMITS.AUDIT_NOTE_MAX
      ),
      createdAt: getServerTimestampSentinel(),
    });

    const returnRecord: ReturnRecord = {
      id: returnId,
      storeId: input.storeId,
      ownerId: input.ownerId,
      creditNoteNumber,
      originalSaleId: input.saleId,
      originalInvoiceNumber,
      dateKey,
      items: breakdown.items,
      ...(isExchangeMode ? { exchangeItems } : {}),
      refundSubtotal: breakdown.refundSubtotal,
      refundDiscount: breakdown.refundDiscount,
      refundTax: breakdown.refundTax,
      refundTotal: breakdown.refundTotal,
      returnCostTotal: breakdown.returnCostTotal,
      ...(isExchangeMode
        ? {
            exchangeNewSubtotal,
            exchangeNewTax,
            exchangeNewTotal,
            exchangeNewCostTotal,
            netExchangeDelta,
            exchangeNetMethod,
          }
        : {}),
      refundMethod: effectiveRefundMethod,
      ...(creditReversed > 0 ? { creditReversed } : {}),
      ...(cashRefundedAmount > 0 ? { cashRefundedAmount } : {}),
      ...(creditNoteAmount > 0 ? { creditNoteAmount } : {}),
      ...(candidateCustId ? { customerId: candidateCustId.slice(0, 128) } : {}),
      ...(resolvedCustomerName ? { customerName: resolvedCustomerName } : {}),
      ...(resolvedCustomerPhone ? { customerPhone: resolvedCustomerPhone } : {}),
      reason: cleanReason,
      ...(input.employeeId ? { employeeId: input.employeeId.slice(0, 128) } : {}),
      ...(input.employeeName
        ? { employeeName: input.employeeName.slice(0, BLUEPRINT_LIMITS.EMPLOYEE_NAME_MAX) }
        : {}),
      actorUid,
      fbrStatus: initialFbrStatus,
      fbrEnvironment,
    };

    return {
      returnRecord,
      updatedSalePatch: {
        returnedQtyByKey: breakdown.nextReturnedQtyByKey,
        totalReturnedAmount: breakdown.nextTotalReturnedAmount,
      },
      needsFbrCreditNote,
      restoredProductCount,
      exchangedProductCount,
      auditLogId,
    };
  });
}

export function configureReturnTxForTests(opts: {
  onlineChecker?: (() => boolean) | null;
  txRunner?: ReturnTxRunnerFn | null;
  docRefFactory?: ReturnDocRefFactoryFn | null;
  incrementFn?: ((n: number) => unknown) | null;
  serverTimestampFn?: (() => unknown) | null;
}) {
  customOnlineChecker = opts.onlineChecker ?? null;
  customTxRunner = opts.txRunner ?? null;
  customDocRefFactory = opts.docRefFactory ?? null;
  customIncrementFn = opts.incrementFn ?? null;
  customServerTimestampFn = opts.serverTimestampFn ?? null;
}

export function resetReturnTxForTests(): void {
  customOnlineChecker = null;
  customTxRunner = null;
  customDocRefFactory = null;
  customIncrementFn = null;
  customServerTimestampFn = null;
}
