import {
  doc,
  increment,
  runTransaction,
  serverTimestamp,
  type DocumentReference,
  type Firestore,
} from 'firebase/firestore';
import { db as defaultDb } from '../firebase';
import { BLUEPRINT_LIMITS, type FbrSyncStatus, type Sale, type SaleItem } from '../types';
import { generateSafeId, getSaleCreditAmount, getTodayDateKey } from './posHelpers';

export const VOID_REASON_PRESETS = [
  'Customer Cancelled',
  'Wrong Entry',
  'Kitchen Delay',
  'Duplicate Bill',
] as const;

export type SaleVoidErrorCode =
  | 'OFFLINE'
  | 'INVALID_REASON'
  | 'SALE_NOT_FOUND'
  | 'ALREADY_VOIDED'
  | 'PERMISSION_DENIED';

export class SaleVoidError extends Error {
  readonly code: SaleVoidErrorCode;

  constructor(code: SaleVoidErrorCode, message: string) {
    super(message);
    this.name = 'SaleVoidError';
    this.code = code;
  }
}

export interface VoidTxSnapshotLike<T = Record<string, unknown>> {
  exists(): boolean;
  id: string;
  data(): T | undefined;
}

export interface VoidTxLike {
  get<T = Record<string, unknown>>(ref: DocumentReference<T>): Promise<VoidTxSnapshotLike<T>>;
  set(ref: DocumentReference<unknown>, data: Record<string, unknown>): void;
  update(ref: DocumentReference<unknown>, data: Record<string, unknown>): void;
}

export type VoidTxRunnerFn = <T>(
  firestore: Firestore,
  updateFunction: (tx: VoidTxLike) => Promise<T>
) => Promise<T>;

export type VoidDocRefFactoryFn = (
  firestore: Firestore,
  path: string,
  ...pathSegments: string[]
) => DocumentReference<Record<string, unknown>>;

let customOnlineChecker: (() => boolean) | null = null;
let customTxRunner: VoidTxRunnerFn | null = null;
let customDocRefFactory: VoidDocRefFactoryFn | null = null;
let customIncrementFn: ((n: number) => unknown) | null = null;
let customServerTimestampFn: (() => unknown) | null = null;

function isVoidTxOnline(): boolean {
  if (customOnlineChecker) return customOnlineChecker();
  if (typeof navigator === 'undefined') return true;
  return navigator.onLine !== false;
}

function getTxRunner(): VoidTxRunnerFn {
  if (customTxRunner) return customTxRunner;
  return (firestore, fn) =>
    runTransaction(firestore, (tx) => fn(tx as unknown as VoidTxLike));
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

export interface ExecuteSaleVoidInput {
  storeId: string;
  ownerId: string;
  saleId: string;
  reason: string;
  actorUid: string;
  actorName: string;
  fbrEnabled: boolean;
  matchedCustomerIdHint?: string;
  db?: Firestore;
}

export interface ExecuteSaleVoidResult {
  saleId: string;
  invoiceNumber: string;
  freshSale: Sale;
  voidReason: string;
  voidedByUid: string;
  voidedByName: string;
  fbrVoidStatus: FbrSyncStatus;
  needsFbrVoid: boolean;
  restoredProductCount: number;
  creditReversed: number;
  unreversedCreditNote: number;
  auditLogId: string;
}

export async function executeSaleVoidTx(
  input: ExecuteSaleVoidInput
): Promise<ExecuteSaleVoidResult> {
  const cleanReason = input.reason.trim().slice(0, BLUEPRINT_LIMITS.VOID_REASON_MAX);
  if (cleanReason.length < 3) {
    throw new SaleVoidError(
      'INVALID_REASON',
      'Please enter a void reason of at least 3 characters.'
    );
  }

  if (!isVoidTxOnline()) {
    throw new SaleVoidError(
      'OFFLINE',
      'Internet connection is required to atomically void this bill, restore stock, and write the audit log.'
    );
  }

  const firestore = input.db ?? defaultDb;
  const runTx = getTxRunner();
  const actorUid = String(input.actorUid || '').trim().slice(0, 128);
  const actorName = (
    input.actorName.trim() || 'Authorized Staff'
  ).slice(0, BLUEPRINT_LIMITS.AUDIT_ACTOR_NAME_MAX);

  if (!actorUid || !BLUEPRINT_LIMITS.ID_REGEX.test(actorUid)) {
    throw new SaleVoidError(
      'PERMISSION_DENIED',
      'Authenticated user session is required before voiding a bill.'
    );
  }

  const auditLogId = generateSafeId('audit');

  return runTx(firestore, async (tx) => {
    // ── PHASE 1: ALL READS FIRST ────────────────────────────────────────────
    const saleRef = getDocRef(firestore, 'stores', input.storeId, 'sales', input.saleId);
    const saleSnap = await tx.get(saleRef);
    if (!saleSnap.exists()) {
      throw new SaleVoidError('SALE_NOT_FOUND', 'This bill no longer exists.');
    }

    const rawSale = saleSnap.data() ?? {};
    if (rawSale.status !== 'completed') {
      throw new SaleVoidError('ALREADY_VOIDED', 'This bill has already been voided.');
    }

    const freshSale: Sale = {
      ...(rawSale as unknown as Sale),
      id: input.saleId,
    };
    const items: SaleItem[] = Array.isArray(rawSale.items)
      ? (rawSale.items as SaleItem[])
      : [];

    // Aggregate quantities per productId so dine-in/multi-line same-product bills restore once cleanly
    const qtyByProduct = new Map<string, number>();
    for (const item of items) {
      const pid = String(item.productId || '').trim();
      const qty = Math.max(0, Number(item.quantity) || 0);
      if (!pid || qty <= 0) continue;
      qtyByProduct.set(pid, Number(((qtyByProduct.get(pid) ?? 0) + qty).toFixed(4)));
    }

    const productRefs = Array.from(qtyByProduct.keys()).map((pid) => ({
      pid,
      ref: getDocRef(firestore, 'stores', input.storeId, 'products', pid),
    }));
    const productSnaps = await Promise.all(productRefs.map((p) => tx.get(p.ref)));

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
      rawSale.paymentMethod === 'credit' && Boolean(candidateCustId);
    const custRef = shouldLookupCustomer
      ? getDocRef(firestore, 'stores', input.storeId, 'customers', candidateCustId)
      : null;
    const custSnap = custRef ? await tx.get(custRef) : null;

    // ── PHASE 2: VALIDATION & COMPUTATION ───────────────────────────────────
    const invoiceNumber = String(rawSale.invoiceNumber || input.saleId).slice(
      0,
      BLUEPRINT_LIMITS.INVOICE_MAX
    );

    const stockRestorations: Array<{
      pid: string;
      ref: DocumentReference<Record<string, unknown>>;
      productName: string;
      qtyRestore: number;
      previousStock: number;
      newStock: number;
    }> = [];

    productRefs.forEach((entry, idx) => {
      const qtyRestore = Number((qtyByProduct.get(entry.pid) ?? 0).toFixed(2));
      if (qtyRestore <= 0) return;

      const pSnap = productSnaps[idx];
      if (!pSnap || !pSnap.exists()) return;

      const pData = pSnap.data() ?? {};
      // Never touch stock or stockLogs for non-tracked dishes (trackStock === false)
      if (pData.trackStock === false) return;

      const prevStock = Number.isFinite(Number(pData.stock))
        ? Math.max(0, Number(pData.stock))
        : 0;
      const newStock = Math.min(
        10_000_000,
        Number((prevStock + qtyRestore).toFixed(2))
      );

      stockRestorations.push({
        pid: entry.pid,
        ref: entry.ref,
        productName: String(pData.name || 'Item').slice(0, BLUEPRINT_LIMITS.PRODUCT_NAME_MAX),
        qtyRestore,
        previousStock: prevStock,
        newStock,
      });
    });

    const creditAdded =
      rawSale.paymentMethod === 'credit' ? getSaleCreditAmount(freshSale) : 0;
    let creditReversed = 0;
    let unreversedCreditNote = 0;
    let customerPrevBal = 0;
    let customerNextBal = 0;
    let customerNextIssued = 0;
    let custData: Record<string, unknown> | undefined;

    if (rawSale.paymentMethod === 'credit' && creditAdded > 0 && custSnap && custSnap.exists()) {
      custData = custSnap.data() ?? {};
      customerPrevBal = Number(
        (Number.isFinite(Number(custData.creditBalance))
          ? Number(custData.creditBalance)
          : 0
        ).toFixed(2)
      );
      creditReversed = Number(Math.min(customerPrevBal, creditAdded).toFixed(2));
      unreversedCreditNote = Number(Math.max(0, creditAdded - creditReversed).toFixed(2));
      customerNextBal = Math.max(0, Number((customerPrevBal - creditReversed).toFixed(2)));
      const prevIssued = Number.isFinite(Number(custData.totalCreditIssued))
        ? Number(custData.totalCreditIssued)
        : 0;
      customerNextIssued = Math.max(0, Number((prevIssued - creditAdded).toFixed(2)));
    }

    // EXTRA RULE: FBR Credit Note is only attempted for FBR-verified bills
    const needsFbrVoid = Boolean(
      input.fbrEnabled &&
        rawSale.fbrStatus === 'verified' &&
        typeof rawSale.fbrInvoiceNumber === 'string' &&
        rawSale.fbrInvoiceNumber.trim().length > 0
    );
    const initialFbrVoidStatus: FbrSyncStatus = needsFbrVoid ? 'pending' : 'not_required';

    const noteParts: string[] = [];
    if (unreversedCreditNote > 0) {
      noteParts.push(
        `Customer had prior cash/partial payment: Udhaar credit note balance capped at 0 (${unreversedCreditNote.toFixed(
          2
        )} already paid before void).`
      );
    }
    if (stockRestorations.length > 0) {
      noteParts.push(`Restored stock for ${stockRestorations.length} product(s).`);
    }
    const auditNote = noteParts.join(' ').slice(0, BLUEPRINT_LIMITS.AUDIT_NOTE_MAX);

    // ── PHASE 3: ATOMIC WRITES ──────────────────────────────────────────────
    tx.update(saleRef, {
      status: 'voided',
      voidReason: cleanReason,
      voidedByUid: actorUid,
      voidedByName: actorName,
      voidedAt: getServerTimestampSentinel(),
      fbrVoidStatus: initialFbrVoidStatus,
      fbrVoidError: '',
      updatedAt: getServerTimestampSentinel(),
    });

    stockRestorations.forEach((r, idx) => {
      tx.update(r.ref, {
        stock: getIncrementSentinel(r.qtyRestore),
        updatedAt: getServerTimestampSentinel(),
      });
      const stockLogId = `${generateSafeId('log')}_${idx}`;
      const stockLogRef = getDocRef(firestore, 'stores', input.storeId, 'stockLogs', stockLogId);
      tx.set(stockLogRef, {
        ownerId: input.ownerId,
        storeId: input.storeId,
        productId: r.pid,
        productName: r.productName,
        change: r.qtyRestore,
        previousStock: r.previousStock,
        newStock: r.newStock,
        reason: 'void_restore',
        note: `Voided ${invoiceNumber} (${cleanReason})`.slice(0, BLUEPRINT_LIMITS.STOCK_NOTE_MAX),
        createdAt: getServerTimestampSentinel(),
      });
    });

    if (custRef && custData && creditAdded > 0) {
      tx.update(custRef, {
        creditBalance: customerNextBal,
        totalCreditIssued: customerNextIssued,
        updatedAt: getServerTimestampSentinel(),
      });

      if (creditReversed > 0) {
        const ledgerId = generateSafeId('cl');
        const ledgerRef = getDocRef(firestore, 'stores', input.storeId, 'customerLedger', ledgerId);
        tx.set(ledgerRef, {
          ownerId: input.ownerId,
          storeId: input.storeId,
          customerId: custRef.id,
          customerName: String(
            custData.name || rawSale.customerName || 'Customer'
          ).slice(0, BLUEPRINT_LIMITS.CUSTOMER_NAME_MAX),
          customerPhone: String(
            custData.phone || rawSale.customerPhone || custData.phoneDigits || '0000'
          ).slice(0, BLUEPRINT_LIMITS.PHONE_MAX),
          dateKey: getTodayDateKey(),
          type: 'adjustment',
          amount: creditReversed,
          balanceAfter: customerNextBal,
          saleId: input.saleId,
          invoiceNumber,
          note: `Voided credit bill ${invoiceNumber}: ${cleanReason}`.slice(
            0,
            BLUEPRINT_LIMITS.LEDGER_NOTE_MAX
          ),
          ...(rawSale.employeeId ? { employeeId: String(rawSale.employeeId).slice(0, 128) } : {}),
          ...(rawSale.employeeName
            ? { employeeName: String(rawSale.employeeName).slice(0, BLUEPRINT_LIMITS.EMPLOYEE_NAME_MAX) }
            : {}),
          createdAt: getServerTimestampSentinel(),
        });
      }
    }

    const auditRef = getDocRef(firestore, 'stores', input.storeId, 'auditLogs', auditLogId);
    tx.set(auditRef, {
      ownerId: input.ownerId,
      storeId: input.storeId,
      action: 'sale_void',
      targetCollection: 'sales',
      targetId: input.saleId,
      invoiceNumber,
      reason: cleanReason,
      actorUid,
      actorName,
      before: {
        status: 'completed',
        total: Number(rawSale.total ?? 0),
        paymentMethod: String(rawSale.paymentMethod || 'cash'),
        ...(custData ? { creditBalance: customerPrevBal } : {}),
      },
      after: {
        status: 'voided',
        fbrVoidStatus: initialFbrVoidStatus,
        restoredProductCount: stockRestorations.length,
        creditReversed,
        ...(unreversedCreditNote > 0 ? { unreversedCreditNote } : {}),
        ...(custData ? { creditBalance: customerNextBal } : {}),
      },
      ...(auditNote ? { note: auditNote } : {}),
      createdAt: getServerTimestampSentinel(),
    });

    return {
      saleId: input.saleId,
      invoiceNumber,
      freshSale: {
        ...freshSale,
        status: 'voided',
        voidReason: cleanReason,
        voidedByUid: actorUid,
        voidedByName: actorName,
        fbrVoidStatus: initialFbrVoidStatus,
        fbrVoidError: '',
      },
      voidReason: cleanReason,
      voidedByUid: actorUid,
      voidedByName: actorName,
      fbrVoidStatus: initialFbrVoidStatus,
      needsFbrVoid,
      restoredProductCount: stockRestorations.length,
      creditReversed,
      unreversedCreditNote,
      auditLogId,
    };
  });
}

export function configureSaleVoidForTests(opts: {
  onlineChecker?: (() => boolean) | null;
  txRunner?: VoidTxRunnerFn | null;
  docRefFactory?: VoidDocRefFactoryFn | null;
  incrementFn?: ((n: number) => unknown) | null;
  serverTimestampFn?: (() => unknown) | null;
}) {
  customOnlineChecker = opts.onlineChecker ?? null;
  customTxRunner = opts.txRunner ?? null;
  customDocRefFactory = opts.docRefFactory ?? null;
  customIncrementFn = opts.incrementFn ?? null;
  customServerTimestampFn = opts.serverTimestampFn ?? null;
}

export function resetSaleVoidForTests(): void {
  customOnlineChecker = null;
  customTxRunner = null;
  customDocRefFactory = null;
  customIncrementFn = null;
  customServerTimestampFn = null;
}
