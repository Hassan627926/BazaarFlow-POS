import { randomUUID } from 'node:crypto';
import {
  FieldValue,
  type DocumentReference,
  type DocumentSnapshot,
  type Firestore,
} from 'firebase-admin/firestore';
import { getAdminDb } from './firebaseAdmin.ts';
import type { SaleCompleteInput } from './schemas.ts';
import type { StoreAccessResult } from './storeAuthGuard.ts';

export class SaleSettlementError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'SaleSettlementError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface PricedSaleItem {
  productId: string;
  name: string;
  variantId?: string;
  variantName?: string;
  note?: string;
  quantity: number;
  unitPrice: number;
  costPrice: number;
  lineTotal: number;
  sku: string;
  barcode: string;
}

export interface SaleSettlementResult {
  ok: true;
  idempotentReplay: boolean;
  sale: Record<string, unknown>;
}

const VALID_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

function roundMoney(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Number(val.toFixed(2));
}

function clampMoney(val: number, min = 0, max = 100_000_000): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return Math.max(min, 0);
  return Math.max(min, Math.min(max, roundMoney(n)));
}

function normalizePhoneDigits(raw: string): string {
  return raw.replace(/\D/g, '').slice(0, 24);
}

function generateId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${randomUUID().replace(/-/g, '').slice(0, 8)}`;
}

function formatDishNameWithVariant(baseName: string, variantName?: string): string {
  const cleanVariant = (variantName || '').trim();
  return cleanVariant ? `${baseName} (${cleanVariant})` : baseName;
}

function getLineItemKey(item: {
  productId: string;
  variantId?: string;
  variantName?: string;
  note?: string;
}): string {
  const variantKey = (item.variantId || item.variantName || '').trim().toLowerCase();
  const noteKey = (item.note || '').trim().toLowerCase();
  return `${item.productId}::${variantKey}::${noteKey}`;
}

function mergeSaleItems(existing: PricedSaleItem[], additions: PricedSaleItem[]): PricedSaleItem[] {
  const map = new Map<string, PricedSaleItem>();
  for (const item of [...existing, ...additions]) {
    const key = getLineItemKey(item);
    const prev = map.get(key);
    if (prev) {
      const nextQty = Number((prev.quantity + item.quantity).toFixed(4));
      map.set(key, {
        ...prev,
        quantity: nextQty,
        lineTotal: roundMoney(prev.unitPrice * nextQty),
      });
    } else {
      map.set(key, { ...item });
    }
  }
  return Array.from(map.values());
}

function serializeTimestampLike(val: unknown): string | null {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'object' && val !== null && 'toDate' in val) {
    const fn = (val as { toDate?: unknown }).toDate;
    if (typeof fn === 'function') {
      try {
        return ((fn as () => Date)()).toISOString();
      } catch {
        return null;
      }
    }
  }
  return null;
}

function serializeSaleDoc(id: string, data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { id };
  for (const [k, v] of Object.entries(data)) {
    if (k === 'createdAt' || k === 'updatedAt') {
      out[k] = serializeTimestampLike(v);
    } else if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

interface RawVariant {
  id?: unknown;
  name?: unknown;
  price?: unknown;
  costPrice?: unknown;
}

function resolveItemFromProduct(
  rawItem: {
    productId: string;
    name?: string;
    variantId?: string;
    variantName?: string;
    note?: string;
    quantity: number;
    unitPrice?: number;
    costPrice?: number;
    sku?: string;
    barcode?: string;
  },
  productData: Record<string, unknown> | undefined,
  isRetail: boolean,
  allowDeletedFallback: boolean
): PricedSaleItem {
  const quantity = Math.max(0.01, Math.min(10000, Number(rawItem.quantity) || 1));

  if (!productData) {
    if (!allowDeletedFallback) {
      throw new SaleSettlementError(
        400,
        'PRODUCT_NOT_FOUND',
        `Product ${rawItem.name || rawItem.productId} no longer exists in catalog.`,
        { productId: rawItem.productId }
      );
    }
    const fallbackPrice = clampMoney(Number(rawItem.unitPrice) || 0);
    const fallbackCost = clampMoney(Number(rawItem.costPrice) || 0);
    const out: PricedSaleItem = {
      productId: rawItem.productId,
      name: (rawItem.name || 'Item').slice(0, 100),
      quantity,
      unitPrice: fallbackPrice,
      costPrice: fallbackCost,
      lineTotal: roundMoney(fallbackPrice * quantity),
      sku: (rawItem.sku || '').slice(0, 40),
      barcode: isRetail ? (rawItem.barcode || '').slice(0, 48) : '',
    };
    if (rawItem.variantId) out.variantId = rawItem.variantId.slice(0, 128);
    if (rawItem.variantName) out.variantName = rawItem.variantName.slice(0, 30);
    if (rawItem.note) out.note = rawItem.note.trim().slice(0, 100);
    return out;
  }

  if (productData.active === false && !allowDeletedFallback) {
    throw new SaleSettlementError(
      409,
      'PRODUCT_INACTIVE',
      `Product "${String(productData.name || rawItem.productId)}" is currently inactive.`,
      { productId: rawItem.productId }
    );
  }

  const baseName = String(productData.name || rawItem.name || 'Item').slice(0, 100);
  let unitPrice = clampMoney(Number(productData.sellingPrice) || 0);
  let costPrice = clampMoney(Number(productData.costPrice) || 0);
  let resolvedVariantId: string | undefined;
  let resolvedVariantName: string | undefined;

  if (rawItem.variantId) {
    const variants = Array.isArray(productData.variants) ? (productData.variants as RawVariant[]) : [];
    const matched = variants.find(
      (v) => v && typeof v.id === 'string' && v.id === rawItem.variantId
    );
    if (!matched) {
      if (!allowDeletedFallback) {
        throw new SaleSettlementError(
          400,
          'VARIANT_NOT_FOUND',
          `Selected size/variant for "${baseName}" is no longer available.`,
          { productId: rawItem.productId, variantId: rawItem.variantId }
        );
      }
      resolvedVariantId = rawItem.variantId.slice(0, 128);
      resolvedVariantName = rawItem.variantName?.slice(0, 30);
      if (typeof rawItem.unitPrice === 'number') {
        unitPrice = clampMoney(rawItem.unitPrice);
      }
      if (typeof rawItem.costPrice === 'number') {
        costPrice = clampMoney(rawItem.costPrice);
      }
    } else {
      resolvedVariantId = String(matched.id).slice(0, 128);
      resolvedVariantName =
        typeof matched.name === 'string'
          ? matched.name.slice(0, 30)
          : rawItem.variantName?.slice(0, 30);
      unitPrice = clampMoney(Number(matched.price) || 0);
      if (typeof matched.costPrice === 'number' && Number.isFinite(matched.costPrice)) {
        costPrice = clampMoney(matched.costPrice);
      }
    }
  }

  const displayName = formatDishNameWithVariant(baseName, resolvedVariantName).slice(0, 100);
  const item: PricedSaleItem = {
    productId: rawItem.productId,
    name: displayName,
    quantity,
    unitPrice,
    costPrice,
    lineTotal: roundMoney(unitPrice * quantity),
    sku: String(productData.sku ?? '').slice(0, 40),
    barcode: isRetail ? String(productData.barcode ?? '').slice(0, 48) : '',
  };
  if (resolvedVariantId) item.variantId = resolvedVariantId;
  if (resolvedVariantName) item.variantName = resolvedVariantName;
  const cleanNote = (rawItem.note || '').trim().slice(0, 100);
  if (cleanNote) item.note = cleanNote;
  return item;
}

function isPermissionDeniedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { code?: unknown; message?: unknown };
  if (rec.code === 7 || rec.code === 'PERMISSION_DENIED' || rec.code === 'permission-denied') {
    return true;
  }
  return typeof rec.message === 'string' && /PERMISSION_DENIED/i.test(rec.message);
}

/**
 * Authoritative server-side POS sale settlement inside an atomic Firestore transaction.
 * Computes item prices, taxes, service charge, delivery fee, profit, stock deductions,
 * atomic daily restaurant token, customer Udhaar credit ledger, and table clearing.
 */
export async function completeSaleTransaction(params: {
  access: StoreAccessResult;
  input: SaleCompleteInput;
  dbOverride?: Firestore;
}): Promise<SaleSettlementResult> {
  const { access, input } = params;
  const { storeId, storeData, role, canManageCustomers } = access;
  const ownerId =
    typeof storeData.ownerId === 'string' && storeData.ownerId.trim()
      ? storeData.ownerId.trim()
      : '';
  if (!ownerId) {
    throw new SaleSettlementError(500, 'INVALID_STORE', 'Store workspace owner is missing.');
  }

  const isRetail = storeData.businessType === 'retail';
  const effectiveOrderType = isRetail
    ? 'retail'
    : input.orderType === 'retail'
    ? 'dine_in'
    : input.orderType;

  // Role guards
  if (role === 'waiter') {
    if (effectiveOrderType !== 'dine_in') {
      throw new SaleSettlementError(
        403,
        'WAITER_ORDER_TYPE_FORBIDDEN',
        'Waiter accounts may only settle Dine-In table bills.'
      );
    }
    if (input.paymentMethod === 'credit') {
      throw new SaleSettlementError(
        403,
        'WAITER_CREDIT_FORBIDDEN',
        'Waiter accounts cannot issue Udhaar / Credit bills.'
      );
    }
  }

  if (input.paymentMethod === 'credit' && !canManageCustomers) {
    throw new SaleSettlementError(
      403,
      'CUSTOMER_CREDIT_FORBIDDEN',
      'Your cashier account does not have permission to create Udhaar / Customer Khata bills.'
    );
  }

  const cleanName = (input.customerName || '').trim().slice(0, 80);
  const cleanPhone = (input.customerPhone || '').trim().slice(0, 32);
  const cleanPhoneDigits = normalizePhoneDigits(cleanPhone);
  const cleanAddress = (
    effectiveOrderType === 'delivery' ? input.customerAddress || '' : ''
  )
    .trim()
    .slice(0, 220);

  if (input.paymentMethod === 'credit') {
    if (!cleanName) {
      throw new SaleSettlementError(
        400,
        'CUSTOMER_NAME_REQUIRED',
        'Customer Name is required for Udhaar / Credit bills.'
      );
    }
    if (cleanPhoneDigits.length < 4) {
      throw new SaleSettlementError(
        400,
        'CUSTOMER_PHONE_REQUIRED',
        'Valid Phone Number (at least 4 digits) is required for Udhaar bills.'
      );
    }
  }

  const shouldSaveCustomer =
    canManageCustomers &&
    (input.paymentMethod === 'credit' || input.saveCustomer || !isRetail) &&
    cleanPhoneDigits.length >= 4 &&
    Boolean(cleanName);

  const resolvedCustomerId = shouldSaveCustomer
    ? input.customerId && VALID_ID_REGEX.test(input.customerId)
      ? input.customerId
      : `cust_${cleanPhoneDigits}`
    : undefined;

  let db: Firestore;
  try {
    db = params.dbOverride ?? getAdminDb();
  } catch (err) {
    console.error('[SaleSettlement] Failed to initialize Admin Firestore:', err);
    throw new SaleSettlementError(
      503,
      'ADMIN_UNAVAILABLE',
      'Server database is temporarily unavailable.'
    );
  }

  const storeRef = db.collection('stores').doc(storeId);
  const saleRef = storeRef.collection('sales').doc(input.clientSaleId);

  try {
    return await db.runTransaction(async (tx) => {
      // ── PHASE 1: ALL TRANSACTION READS FIRST ────────────────────────────────
      const existingSaleSnap = await tx.get(saleRef);
      if (existingSaleSnap.exists) {
        const existingData = (existingSaleSnap.data() ?? {}) as Record<string, unknown>;
        return {
          ok: true,
          idempotentReplay: true,
          sale: serializeSaleDoc(existingSaleSnap.id, existingData),
        };
      }

      let tableRef: DocumentReference | null = null;
      let tableSnap: DocumentSnapshot | null = null;
      if (input.expectedTableId) {
        tableRef = storeRef.collection('tables').doc(input.expectedTableId);
        tableSnap = await tx.get(tableRef);
        if (!tableSnap.exists && !input.skipTableCheck) {
          throw new SaleSettlementError(
            409,
            'TABLE_ALREADY_CLEARED',
            'Table was already settled or cleared on another device.'
          );
        }
      }

      const rawTableItems: Array<{
        productId: string;
        name?: string;
        variantId?: string;
        variantName?: string;
        note?: string;
        quantity: number;
        unitPrice?: number;
        costPrice?: number;
        sku?: string;
        barcode?: string;
      }> = tableSnap?.exists
        ? Array.isArray(tableSnap.data()?.items)
          ? (tableSnap.data()?.items as Array<{
              productId: string;
              name?: string;
              variantId?: string;
              variantName?: string;
              note?: string;
              quantity: number;
              unitPrice?: number;
              costPrice?: number;
              sku?: string;
              barcode?: string;
            }>)
          : []
        : input.expectedTableId && input.skipTableCheck
        ? input.tableFallbackItems ?? []
        : [];

      const uniqueProductIds = Array.from(
        new Set([
          ...input.items.map((i) => i.productId),
          ...rawTableItems.map((i) => i.productId).filter((pid) => typeof pid === 'string' && VALID_ID_REGEX.test(pid)),
        ])
      );

      const productRefEntries = uniqueProductIds.map((pid) => ({
        pid,
        ref: storeRef.collection('products').doc(pid),
      }));
      const productSnaps =
        productRefEntries.length > 0
          ? await Promise.all(productRefEntries.map((entry) => tx.get(entry.ref)))
          : [];

      const productMap = new Map<
        string,
        { ref: DocumentReference; data: Record<string, unknown> }
      >();
      productRefEntries.forEach((entry, idx) => {
        const snap = productSnaps[idx];
        if (snap && snap.exists) {
          productMap.set(entry.pid, {
            ref: entry.ref,
            data: (snap.data() ?? {}) as Record<string, unknown>,
          });
        }
      });

      const counterRef = !isRetail ? storeRef.collection('counters').doc(input.dateKey) : null;
      const counterSnap = counterRef ? await tx.get(counterRef) : null;

      const custRef = resolvedCustomerId
        ? storeRef.collection('customers').doc(resolvedCustomerId)
        : null;
      const custSnap = custRef ? await tx.get(custRef) : null;

      const effectiveTableNumber = !isRetail && effectiveOrderType === 'dine_in'
        ? (
            (tableSnap?.exists ? String(tableSnap.data()?.tableNumber || '') : '') ||
            input.tableNumber ||
            ''
          )
            .trim()
            .slice(0, 20)
        : '';

      const kotDocsToServe: DocumentReference[] = [];
      if (input.expectedTableId && input.markTableKotsServed && effectiveTableNumber && !isRetail) {
        const kotQuery = storeRef
          .collection('kotQueue')
          .where('tableNumber', '==', effectiveTableNumber);
        const kotSnap = await tx.get(kotQuery);
        kotSnap.docs.forEach((d) => {
          const kd = d.data() ?? {};
          if (kd.ticketKind !== 'reprint' && kd.kitchenStatus !== 'served') {
            kotDocsToServe.push(d.ref);
          }
        });
      }

      // ── PHASE 2: PRICE, STOCK & FINANCIAL COMPUTATION ───────────────────────
      const pricedNewItems: PricedSaleItem[] = input.items.map((raw) =>
        resolveItemFromProduct(raw, productMap.get(raw.productId)?.data, isRetail, false)
      );

      const pricedTableItems: PricedSaleItem[] = rawTableItems.map((raw) =>
        resolveItemFromProduct(raw, productMap.get(raw.productId)?.data, isRetail, true)
      );

      const combinedItems = mergeSaleItems(pricedTableItems, pricedNewItems);
      if (combinedItems.length === 0) {
        throw new SaleSettlementError(400, 'EMPTY_CART', 'Add at least one item to complete a bill.');
      }
      if (combinedItems.length > 100) {
        throw new SaleSettlementError(
          400,
          'TOO_MANY_ITEMS',
          'Maximum 100 distinct line items allowed per bill.'
        );
      }

      // Check stock ONLY for newly billed cart items (`input.items`) that track stock
      const trackedDeductions = new Map<string, number>();
      for (const item of pricedNewItems) {
        const prodEntry = productMap.get(item.productId);
        if (!prodEntry) continue;
        if (prodEntry.data.trackStock === false) continue;
        trackedDeductions.set(
          item.productId,
          Number(((trackedDeductions.get(item.productId) ?? 0) + item.quantity).toFixed(4))
        );
      }

      const stockUpdates: Array<{
        productId: string;
        productName: string;
        ref: DocumentReference;
        previousStock: number;
        newStock: number;
        deductedQty: number;
      }> = [];

      for (const [productId, neededQty] of trackedDeductions.entries()) {
        const prodEntry = productMap.get(productId);
        if (!prodEntry) continue;
        const previousStock = clampMoney(Number(prodEntry.data.stock) || 0, 0, 10_000_000);
        if (previousStock + 0.0001 < neededQty) {
          throw new SaleSettlementError(
            409,
            'INSUFFICIENT_STOCK',
            `Insufficient stock for "${String(prodEntry.data.name || productId)}": available ${previousStock}, requested ${neededQty}.`,
            {
              productId,
              productName: String(prodEntry.data.name || productId),
              available: previousStock,
              requested: neededQty,
            }
          );
        }
        const newStock = Math.max(0, clampMoney(previousStock - neededQty, 0, 10_000_000));
        stockUpdates.push({
          productId,
          productName: String(prodEntry.data.name || 'Item').slice(0, 100),
          ref: prodEntry.ref,
          previousStock,
          newStock,
          deductedQty: clampMoney(neededQty, 0, 10_000_000),
        });
      }

      const subtotal = clampMoney(combinedItems.reduce((acc, i) => acc + i.lineTotal, 0));
      const totalCost = clampMoney(
        combinedItems.reduce((acc, i) => acc + i.costPrice * i.quantity, 0)
      );
      const itemCount = Math.max(
        1,
        Math.min(10000, Number(combinedItems.reduce((acc, i) => acc + i.quantity, 0).toFixed(2)))
      );

      const discount = clampMoney(Math.min(subtotal, Math.max(0, input.discount ?? 0)));
      const taxableBase = Math.max(0, roundMoney(subtotal - discount));

      const rawServiceRate =
        !isRetail && effectiveOrderType === 'dine_in'
          ? input.serviceChargeRate ?? Number(storeData.serviceChargeRate ?? 0)
          : 0;
      const serviceChargeRate = Math.max(
        0,
        Math.min(30, Number((Number.isFinite(rawServiceRate) ? rawServiceRate : 0).toFixed(2)))
      );
      const serviceChargeAmount = clampMoney((taxableBase * serviceChargeRate) / 100, 0, 10_000_000);

      const rawDeliveryFee =
        !isRetail && effectiveOrderType === 'delivery' ? input.deliveryFee ?? 0 : 0;
      const deliveryFee = clampMoney(rawDeliveryFee, 0, 1_000_000);

      const rawTaxRate = input.taxRate ?? Number(storeData.taxRate ?? 0);
      const taxRate = Math.max(
        0,
        Math.min(50, Number((Number.isFinite(rawTaxRate) ? rawTaxRate : 0).toFixed(2)))
      );
      const taxAmount = clampMoney((taxableBase * taxRate) / 100);
      const total = clampMoney(taxableBase + serviceChargeAmount + deliveryFee + taxAmount);

      // Required Profit Formula: netProfit = subtotal - discount - totalCost (excludes tax, deliveryFee, serviceCharge)
      const profit = Math.max(
        -100_000_000,
        Math.min(100_000_000, roundMoney(subtotal - discount - totalCost))
      );

      let amountTendered = total;
      let changeDue = 0;
      let paymentSplit: { cash?: number; card?: number; bank_qr?: number } | undefined;
      let creditPaidAmount = 0;
      let creditBalanceAdded = 0;

      if (input.paymentMethod === 'cash') {
        amountTendered =
          input.amountTendered !== undefined ? clampMoney(input.amountTendered) : total;
        if (amountTendered + 0.01 < total) {
          throw new SaleSettlementError(
            400,
            'INSUFFICIENT_TENDER',
            'Cash tendered is less than the grand total.'
          );
        }
        changeDue = Math.max(0, clampMoney(amountTendered - total));
      } else if (input.paymentMethod === 'split') {
        const cashHanded = clampMoney(input.paymentSplit?.cash ?? 0);
        const card = clampMoney(input.paymentSplit?.card ?? 0);
        const bankQr = clampMoney(input.paymentSplit?.bank_qr ?? 0);
        const nonCashTotal = roundMoney(card + bankQr);
        if (nonCashTotal > total + 0.01) {
          throw new SaleSettlementError(
            400,
            'INVALID_SPLIT',
            'Card + Bank/QR total cannot exceed the grand total.'
          );
        }
        const totalTendered = roundMoney(cashHanded + nonCashTotal);
        if (totalTendered + 0.01 < total) {
          throw new SaleSettlementError(
            400,
            'INSUFFICIENT_SPLIT',
            'Split payment tendered is less than the grand total.'
          );
        }
        const cashApplied = Math.max(0, roundMoney(total - nonCashTotal));
        const activeCount = [cashApplied > 0, card > 0, bankQr > 0].filter(Boolean).length;
        if (total > 0 && activeCount < 2) {
          throw new SaleSettlementError(
            400,
            'INVALID_SPLIT',
            'Split payment requires at least 2 active tender methods.'
          );
        }
        paymentSplit = {
          ...(cashApplied > 0 ? { cash: cashApplied } : {}),
          ...(card > 0 ? { card } : {}),
          ...(bankQr > 0 ? { bank_qr: bankQr } : {}),
        };
        amountTendered = clampMoney(totalTendered);
        changeDue = Math.max(0, clampMoney(cashHanded - cashApplied));
      } else if (input.paymentMethod === 'credit') {
        if (total <= 0) {
          throw new SaleSettlementError(
            400,
            'ZERO_CREDIT_BILL',
            'Udhaar / Credit cannot be used on a zero-total bill.'
          );
        }
        creditPaidAmount = clampMoney(input.creditPaidAmount ?? 0);
        if (creditPaidAmount >= total) {
          throw new SaleSettlementError(
            400,
            'CREDIT_COVERED_IN_FULL',
            'Paid Now covers the full bill — select Cash, Card, or Bank/QR instead.'
          );
        }
        creditBalanceAdded = clampMoney(total - creditPaidAmount);
        amountTendered = creditPaidAmount;
        changeDue = 0;
      }

      // Daily Token allocation for restaurant stores
      let assignedToken: number | undefined;
      let nextCounterLastToken: number | undefined;
      if (!isRetail) {
        const existingLastToken =
          counterSnap?.exists && typeof counterSnap.data()?.lastToken === 'number'
            ? Math.max(0, Math.floor(Number(counterSnap.data()?.lastToken)))
            : 0;
        if (input.preferredTokenNumber && input.preferredTokenNumber >= 1) {
          assignedToken = Math.min(99999, input.preferredTokenNumber);
          nextCounterLastToken = Math.min(99999, Math.max(existingLastToken, assignedToken));
        } else {
          assignedToken = Math.min(99999, existingLastToken + 1);
          nextCounterLastToken = assignedToken;
        }
      }

      const fbrEnabled = Boolean(
        (input.fbrEnabled ?? storeData.fbrEnabled) &&
          typeof storeData.fbrPosId === 'string' &&
          storeData.fbrPosId.trim().length > 0
      );
      const fbrEnv =
        (input.fbrEnvironment ?? storeData.fbrEnvironment) === 'production'
          ? 'production'
          : 'sandbox';

      const finalEmpId = (
        input.employeeId ||
        (tableSnap?.exists ? String(tableSnap.data()?.employeeId || '') : '')
      )
        .trim()
        .slice(0, 128);
      const finalEmpName = (
        input.employeeName ||
        (tableSnap?.exists ? String(tableSnap.data()?.employeeName || '') : '')
      )
        .trim()
        .slice(0, 80);

      const saleDoc: Record<string, unknown> = {
        ownerId,
        storeId,
        clientSaleId: input.clientSaleId,
        syncSource: input.syncSource ?? 'server',
        invoiceNumber: input.invoiceNumber.slice(0, 40),
        dateKey: input.dateKey,
        items: combinedItems,
        itemCount,
        subtotal,
        discount,
        ...(serviceChargeRate > 0 || serviceChargeAmount > 0
          ? { serviceChargeRate, serviceChargeAmount }
          : {}),
        ...(deliveryFee > 0 ? { deliveryFee } : {}),
        taxRate,
        taxAmount,
        total,
        totalCost,
        profit,
        ...(assignedToken ? { tokenNumber: assignedToken } : {}),
        paymentMethod: input.paymentMethod,
        ...(paymentSplit ? { paymentSplit } : {}),
        ...(input.paymentMethod === 'credit'
          ? {
              creditPaidAmount,
              creditBalanceAdded,
              ...(creditPaidAmount > 0
                ? { creditInitialMethod: input.creditInitialMethod ?? 'cash' }
                : {}),
            }
          : {}),
        ...(input.digitalProvider ? { digitalProvider: input.digitalProvider } : {}),
        ...(input.digitalTxnRef ? { digitalTxnRef: input.digitalTxnRef.slice(0, 64) } : {}),
        ...(input.digitalPaymentStatus
          ? { digitalPaymentStatus: input.digitalPaymentStatus }
          : {}),
        ...(input.digitalPayerMobile
          ? { digitalPayerMobile: input.digitalPayerMobile.slice(0, 24) }
          : {}),
        ...(input.digitalPaidAt ? { digitalPaidAt: input.digitalPaidAt.slice(0, 64) } : {}),
        amountTendered,
        changeDue,
        orderType: effectiveOrderType,
        tableNumber: effectiveTableNumber,
        ...(resolvedCustomerId ? { customerId: resolvedCustomerId } : {}),
        customerName: cleanName,
        customerPhone: cleanPhone,
        customerAddress: cleanAddress,
        employeeId: finalEmpId,
        employeeName: finalEmpName,
        ...(role === 'waiter' || input.settledBy === 'waiter_mobile'
          ? { settledBy: 'waiter_mobile' as const }
          : input.settledBy === 'counter'
          ? { settledBy: 'counter' as const }
          : {}),
        status: 'completed' as const,
        ...(fbrEnabled
          ? { fbrStatus: 'pending' as const, fbrEnvironment: fbrEnv }
          : {}),
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      };

      // ── PHASE 3: ATOMIC TRANSACTION WRITES ─────────────────────────────────
      tx.set(saleRef, saleDoc);

      for (const upd of stockUpdates) {
        tx.update(upd.ref, {
          stock: upd.newStock,
          updatedAt: FieldValue.serverTimestamp(),
        });
        const logId = generateId('log');
        tx.set(storeRef.collection('stockLogs').doc(logId), {
          ownerId,
          storeId,
          productId: upd.productId,
          productName: upd.productName,
          change: clampMoney(-upd.deductedQty, -10_000_000, 10_000_000),
          previousStock: upd.previousStock,
          newStock: upd.newStock,
          reason: 'sale',
          note: `Invoice ${input.invoiceNumber}${finalEmpName ? ` by ${finalEmpName}` : ''}`.slice(
            0,
            160
          ),
          createdAt: FieldValue.serverTimestamp(),
        });
      }

      if (tableRef && tableSnap?.exists) {
        tx.delete(tableRef);
      }

      for (const kotRef of kotDocsToServe) {
        tx.update(kotRef, {
          kitchenStatus: 'served',
          updatedAt: FieldValue.serverTimestamp(),
        });
      }

      if (
        input.createTakeawayDeliveryKot &&
        !isRetail &&
        (effectiveOrderType === 'takeaway' || effectiveOrderType === 'delivery')
      ) {
        const kotId = generateId('kot');
        const prefix = effectiveOrderType === 'delivery' ? 'DLV' : 'TKW';
        const ticketNumber = `KOT-${prefix}-${String(assignedToken ?? 1).padStart(2, '0')}-${String(
          Date.now()
        ).slice(-3)}`.slice(0, 40);
        tx.set(storeRef.collection('kotQueue').doc(kotId), {
          ownerId,
          storeId,
          ticketNumber,
          ...(assignedToken ? { tokenNumber: assignedToken } : {}),
          tableNumber: '',
          orderType: effectiveOrderType,
          ticketKind: 'new',
          items: combinedItems,
          itemCount,
          customerName: cleanName,
          employeeId: finalEmpId,
          employeeName: finalEmpName,
          source: 'counter',
          status: 'printed',
          kitchenStatus: 'preparing',
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      }

      if (custRef && resolvedCustomerId) {
        const custData = custSnap?.exists ? ((custSnap.data() ?? {}) as Record<string, unknown>) : null;
        const prevOrderCount = custData ? Number(custData.orderCount ?? 0) : 0;
        const prevBalance = custData ? clampMoney(Number(custData.creditBalance ?? 0)) : 0;
        const prevIssued = custData ? clampMoney(Number(custData.totalCreditIssued ?? 0)) : 0;
        const prevPaid = custData ? clampMoney(Number(custData.totalCreditPaid ?? 0)) : 0;
        const nextBalance = clampMoney(prevBalance + creditBalanceAdded);
        const nextIssued = clampMoney(prevIssued + creditBalanceAdded);
        const nextPaid = clampMoney(prevPaid + creditPaidAmount);

        if (custData) {
          tx.update(custRef, {
            name: cleanName,
            phone: cleanPhone,
            address: (cleanAddress || String(custData.address || '')).slice(0, 220),
            orderCount: prevOrderCount + 1,
            ...(input.paymentMethod === 'credit'
              ? {
                  creditBalance: nextBalance,
                  totalCreditIssued: nextIssued,
                  totalCreditPaid: nextPaid,
                }
              : {}),
            updatedAt: FieldValue.serverTimestamp(),
          });
        } else {
          tx.set(custRef, {
            ownerId,
            storeId,
            name: cleanName,
            phone: cleanPhone,
            phoneDigits: cleanPhoneDigits,
            address: cleanAddress,
            orderCount: 1,
            creditBalance: creditBalanceAdded,
            totalCreditIssued: creditBalanceAdded,
            totalCreditPaid: creditPaidAmount,
            createdAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
          });
        }

        if (input.paymentMethod === 'credit' && creditBalanceAdded > 0) {
          const ledgerId = generateId('cl');
          const ledgerNote = (
            creditPaidAmount > 0
              ? `Bill ${input.invoiceNumber} (${creditPaidAmount.toFixed(2)} paid now)`
              : `Credit bill ${input.invoiceNumber}`
          ).slice(0, 160);

          tx.set(storeRef.collection('customerLedger').doc(ledgerId), {
            ownerId,
            storeId,
            customerId: resolvedCustomerId,
            customerName: cleanName,
            customerPhone: cleanPhone,
            dateKey: input.dateKey,
            type: 'credit_sale',
            amount: creditBalanceAdded,
            balanceAfter: nextBalance,
            ...(creditPaidAmount > 0
              ? { paymentMethod: input.creditInitialMethod ?? 'cash' }
              : {}),
            saleId: input.clientSaleId,
            invoiceNumber: input.invoiceNumber.slice(0, 40),
            note: ledgerNote,
            ...(finalEmpId ? { employeeId: finalEmpId } : {}),
            ...(finalEmpName ? { employeeName: finalEmpName } : {}),
            createdAt: FieldValue.serverTimestamp(),
          });
        }
      }

      if (counterRef && nextCounterLastToken !== undefined) {
        tx.set(
          counterRef,
          {
            storeId,
            dateKey: input.dateKey,
            lastToken: nextCounterLastToken,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true }
        );
      }

      const clientSale = serializeSaleDoc(input.clientSaleId, {
        ...saleDoc,
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      return {
        ok: true,
        idempotentReplay: false,
        sale: clientSale,
      };
    });
  } catch (err) {
    if (err instanceof SaleSettlementError) {
      throw err;
    }
    if (isPermissionDeniedError(err)) {
      throw new SaleSettlementError(
        503,
        'ADMIN_IAM_MISSING',
        'Server database write authorization is missing IAM access (roles/datastore.user).'
      );
    }
    throw err;
  }
}
