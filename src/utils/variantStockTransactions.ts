import {
  doc,
  runTransaction,
  serverTimestamp,
  writeBatch,
  type DocumentReference,
  type Firestore,
} from 'firebase/firestore';
import { db as defaultDb } from '../firebase';
import {
  BLUEPRINT_LIMITS,
  type Product,
  type ProductVariant,
  type SaleItem,
} from '../types';
import {
  generateSafeId,
  hasVariantStockTracking,
  recomputeParentStockFromVariants,
} from './posHelpers';

export type VariantStockErrorCode =
  | 'INSUFFICIENT_VARIANT_STOCK'
  | 'PRODUCT_NOT_FOUND'
  | 'VARIANT_NOT_FOUND';

export class VariantStockError extends Error {
  readonly code: VariantStockErrorCode;

  constructor(code: VariantStockErrorCode, message: string) {
    super(message);
    this.name = 'VariantStockError';
    this.code = code;
  }
}

export interface VariantTxSnapshotLike<T = Record<string, unknown>> {
  exists(): boolean;
  id: string;
  data(): T | undefined;
}

export interface VariantTxLike {
  get<T = Record<string, unknown>>(ref: DocumentReference<T>): Promise<VariantTxSnapshotLike<T>>;
  set(ref: DocumentReference<unknown>, data: Record<string, unknown>): void;
  update(ref: DocumentReference<unknown>, data: Record<string, unknown>): void;
}

export type VariantTxRunnerFn = <T>(
  firestore: Firestore,
  updateFunction: (tx: VariantTxLike) => Promise<T>
) => Promise<T>;

export type VariantDocRefFactoryFn = (
  firestore: Firestore,
  path: string,
  ...pathSegments: string[]
) => DocumentReference<Record<string, unknown>>;

let customOnlineChecker: (() => boolean) | null = null;
let customTxRunner: VariantTxRunnerFn | null = null;
let customDocRefFactory: VariantDocRefFactoryFn | null = null;
let customServerTimestampFn: (() => unknown) | null = null;

function isClientOnline(): boolean {
  if (customOnlineChecker) return customOnlineChecker();
  if (typeof navigator === 'undefined') return true;
  return navigator.onLine !== false;
}

function getTxRunner(): VariantTxRunnerFn {
  if (customTxRunner) return customTxRunner;
  return (firestore, fn) =>
    runTransaction(firestore, (tx) => fn(tx as unknown as VariantTxLike));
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

function getServerTimestampSentinel(): unknown {
  return customServerTimestampFn ? customServerTimestampFn() : serverTimestamp();
}

export function findVariantMatchIndex(
  variants: ProductVariant[],
  variantId?: string,
  variantName?: string
): number {
  if (!Array.isArray(variants) || variants.length === 0) return -1;
  const cleanId = (variantId || '').trim();
  if (cleanId) {
    const byId = variants.findIndex((v) => v.id === cleanId);
    if (byId >= 0) return byId;
  }
  const cleanName = (variantName || '').trim().toLowerCase();
  if (cleanName) {
    return variants.findIndex((v) => v.name.trim().toLowerCase() === cleanName);
  }
  return -1;
}

function aggregateVariantQuantities(items: SaleItem[]): Map<
  string,
  Array<{ variantId?: string; variantName?: string; qty: number }>
> {
  const byProduct = new Map<
    string,
    Map<string, { variantId?: string; variantName?: string; qty: number }>
  >();

  for (const item of items) {
    const pid = String(item.productId || '').trim();
    const vid = (item.variantId || '').trim();
    const vname = (item.variantName || '').trim();
    const qty = Math.max(0, Number(item.quantity) || 0);
    if (!pid || (!vid && !vname) || qty <= 0) continue;

    const pMap = byProduct.get(pid) ?? new Map();
    const vKey = `${vid.toLowerCase()}::${vname.toLowerCase()}`;
    const prev = pMap.get(vKey);
    pMap.set(vKey, {
      variantId: vid || prev?.variantId,
      variantName: vname || prev?.variantName,
      qty: Number(((prev?.qty ?? 0) + qty).toFixed(2)),
    });
    byProduct.set(pid, pMap);
  }

  const result = new Map<
    string,
    Array<{ variantId?: string; variantName?: string; qty: number }>
  >();
  byProduct.forEach((vMap, pid) => {
    result.set(pid, Array.from(vMap.values()));
  });
  return result;
}

/**
 * Validates per-variant stock locally against cached catalog products before attempting checkout.
 * Returns null if valid, or a clear user-facing error message if any variant lacks stock.
 */
export function validateLocalRetailVariantStock(
  items: SaleItem[],
  products: Product[]
): string | null {
  const byProduct = aggregateVariantQuantities(items);
  for (const [pid, reqs] of byProduct.entries()) {
    const product = products.find((p) => p.id === pid);
    if (!product || product.trackStock === false) continue;
    const variants = Array.isArray(product.variants) ? product.variants : [];
    if (variants.length === 0) continue;

    const variantTracked = hasVariantStockTracking(product);
    for (const req of reqs) {
      const idx = findVariantMatchIndex(variants, req.variantId, req.variantName);
      if (idx < 0) continue;
      const v = variants[idx];
      const available =
        variantTracked && typeof v.stock === 'number' && Number.isFinite(v.stock)
          ? Math.max(0, Number(v.stock))
          : Math.max(0, Number(product.stock) || 0);
      if (req.qty > available) {
        return available <= 0
          ? `${product.name} (${v.name}) is out of stock.`
          : `Only ${available} ${product.unit} available for ${product.name} (${v.name}).`;
      }
    }
  }
  return null;
}

export interface DeductRetailVariantStockInput {
  storeId: string;
  ownerId: string;
  invoiceNumber: string;
  items: SaleItem[];
  cachedProducts?: Product[];
  db?: Firestore;
}

/**
 * Online pre-checkout guard: reads fresh product documents in a read transaction
 * before creating the sale so out-of-stock variants are rejected cleanly up front.
 */
export async function verifyFreshRetailVariantStock(params: {
  storeId: string;
  items: SaleItem[];
  db?: Firestore;
}): Promise<void> {
  if (!isClientOnline()) return;
  const byProduct = aggregateVariantQuantities(params.items);
  if (byProduct.size === 0) return;

  const firestore = params.db ?? defaultDb;
  const runTx = getTxRunner();
  const pidList = Array.from(byProduct.keys());

  await runTx(firestore, async (tx) => {
    const refs = pidList.map((pid) => ({
      pid,
      ref: getDocRef(firestore, 'stores', params.storeId, 'products', pid),
    }));
    const snaps = await Promise.all(refs.map((r) => tx.get(r.ref)));

    refs.forEach((entry, idx) => {
      const snap = snaps[idx];
      if (!snap || !snap.exists()) return;
      const pData = snap.data() ?? {};
      if (pData.trackStock === false) return;
      const rawVariants = Array.isArray(pData.variants)
        ? (pData.variants as ProductVariant[])
        : [];
      if (rawVariants.length === 0) return;
      const anyVariantHasStock = rawVariants.some(
        (v) => typeof v?.stock === 'number' && Number.isFinite(v.stock)
      );
      if (!anyVariantHasStock) return;

      for (const req of byProduct.get(entry.pid) ?? []) {
        const vIdx = findVariantMatchIndex(rawVariants, req.variantId, req.variantName);
        if (vIdx < 0) continue;
        const targetVar = rawVariants[vIdx];
        const prevStock =
          typeof targetVar.stock === 'number' && Number.isFinite(targetVar.stock)
            ? Math.max(0, Number(targetVar.stock))
            : 0;
        if (req.qty > prevStock) {
          const pName = String(pData.name || 'Item');
          throw new VariantStockError(
            'INSUFFICIENT_VARIANT_STOCK',
            prevStock <= 0
              ? `${pName} (${targetVar.name}) is out of stock.`
              : `Only ${prevStock} ${String(pData.unit || 'pcs')} available for ${pName} (${targetVar.name}).`
          );
        }
      }
    });
  });
}

export interface DeductRetailVariantStockResult {
  updatedProductCount: number;
  stockLogsWritten: number;
  mode: 'transaction' | 'offline_batch' | 'noop';
}

/**
 * Atomically checks and decrements per-variant stock on Firestore (`variants[i].stock`),
 * recomputes parent `product.stock = sum(variants[].stock)`, and appends variant-specific
 * `stockLogs` with `variantId` and `variantName`.
 *
 * Uses Firestore `runTransaction` when online; falls back to an offline-queued `writeBatch`
 * using `cachedProducts` if the POS is currently offline.
 */
export async function deductRetailVariantStockTx(
  input: DeductRetailVariantStockInput
): Promise<DeductRetailVariantStockResult> {
  const byProduct = aggregateVariantQuantities(input.items);
  if (byProduct.size === 0) {
    return { updatedProductCount: 0, stockLogsWritten: 0, mode: 'noop' };
  }

  const firestore = input.db ?? defaultDb;
  const cleanInvoice = String(input.invoiceNumber || '').slice(0, BLUEPRINT_LIMITS.INVOICE_MAX);
  const pidList = Array.from(byProduct.keys());

  if (!isClientOnline()) {
    const batch = writeBatch(firestore);
    let updatedProductCount = 0;
    let stockLogsWritten = 0;

    for (const pid of pidList) {
      const product = input.cachedProducts?.find((p) => p.id === pid);
      if (!product || product.trackStock === false) continue;
      const rawVariants = Array.isArray(product.variants) ? product.variants : [];
      if (rawVariants.length === 0) continue;

      const variantsTracked = hasVariantStockTracking(product);
      if (!variantsTracked) continue;

      const updatedVariants = rawVariants.map((v) => ({ ...v }));
      const pendingLogs: Array<{
        variantId: string;
        variantName: string;
        qty: number;
        prevStock: number;
        nextStock: number;
      }> = [];

      for (const req of byProduct.get(pid) ?? []) {
        const idx = findVariantMatchIndex(updatedVariants, req.variantId, req.variantName);
        if (idx < 0) continue;
        const targetVar = updatedVariants[idx];
        const prevStock =
          typeof targetVar.stock === 'number' && Number.isFinite(targetVar.stock)
            ? Math.max(0, Number(targetVar.stock))
            : 0;
        const nextStock = Math.max(0, Number((prevStock - req.qty).toFixed(2)));
        updatedVariants[idx] = { ...targetVar, stock: nextStock };
        pendingLogs.push({
          variantId: targetVar.id,
          variantName: targetVar.name,
          qty: req.qty,
          prevStock,
          nextStock,
        });
      }

      if (pendingLogs.length === 0) continue;
      const nextParentStock = Math.min(
        10_000_000,
        recomputeParentStockFromVariants(updatedVariants, product.stock)
      );

      batch.update(doc(firestore, 'stores', input.storeId, 'products', pid), {
        stock: nextParentStock,
        variants: updatedVariants,
        updatedAt: getServerTimestampSentinel(),
      });
      updatedProductCount += 1;

      pendingLogs.forEach((logEntry, idx) => {
        const logId = `${generateSafeId('log')}_v${idx}`;
        batch.set(doc(firestore, 'stores', input.storeId, 'stockLogs', logId), {
          ownerId: input.ownerId,
          storeId: input.storeId,
          productId: pid,
          productName: product.name.slice(0, BLUEPRINT_LIMITS.PRODUCT_NAME_MAX),
          variantId: logEntry.variantId.slice(0, 128),
          variantName: logEntry.variantName.slice(0, BLUEPRINT_LIMITS.VARIANT_NAME_MAX),
          change: Number((-logEntry.qty).toFixed(2)),
          previousStock: logEntry.prevStock,
          newStock: logEntry.nextStock,
          reason: 'sale',
          note: `Sale ${cleanInvoice} · ${logEntry.variantName}`.slice(
            0,
            BLUEPRINT_LIMITS.STOCK_NOTE_MAX
          ),
          createdAt: getServerTimestampSentinel(),
        });
        stockLogsWritten += 1;
      });
    }

    if (updatedProductCount === 0) {
      return { updatedProductCount: 0, stockLogsWritten: 0, mode: 'noop' };
    }
    await batch.commit();
    return { updatedProductCount, stockLogsWritten, mode: 'offline_batch' };
  }

  const runTx = getTxRunner();
  return runTx(firestore, async (tx) => {
    // Phase 1: Read all target product docs inside the transaction
    const refs = pidList.map((pid) => ({
      pid,
      ref: getDocRef(firestore, 'stores', input.storeId, 'products', pid),
    }));
    const snaps = await Promise.all(refs.map((r) => tx.get(r.ref)));

    const updates: Array<{
      pid: string;
      ref: DocumentReference<Record<string, unknown>>;
      productName: string;
      nextParentStock: number;
      updatedVariants: ProductVariant[];
      logs: Array<{
        variantId: string;
        variantName: string;
        qty: number;
        prevStock: number;
        nextStock: number;
      }>;
    }> = [];

    // Phase 2: Validate fresh variant stock & compute updated variant array + parent sum
    refs.forEach((entry, idx) => {
      const snap = snaps[idx];
      if (!snap || !snap.exists()) return;

      const pData = snap.data() ?? {};
      if (pData.trackStock === false) return;

      const rawVariants = Array.isArray(pData.variants)
        ? (pData.variants as ProductVariant[])
        : [];
      if (rawVariants.length === 0) return;

      const anyVariantHasStock = rawVariants.some(
        (v) => typeof v?.stock === 'number' && Number.isFinite(v.stock)
      );
      if (!anyVariantHasStock) return;

      const updatedVariants = rawVariants.map((v) => ({ ...v }));
      const logs: Array<{
        variantId: string;
        variantName: string;
        qty: number;
        prevStock: number;
        nextStock: number;
      }> = [];

      for (const req of byProduct.get(entry.pid) ?? []) {
        const vIdx = findVariantMatchIndex(updatedVariants, req.variantId, req.variantName);
        if (vIdx < 0) continue;
        const targetVar = updatedVariants[vIdx];
        const prevStock =
          typeof targetVar.stock === 'number' && Number.isFinite(targetVar.stock)
            ? Math.max(0, Number(targetVar.stock))
            : 0;
        if (req.qty > prevStock) {
          const pName = String(pData.name || 'Item');
          throw new VariantStockError(
            'INSUFFICIENT_VARIANT_STOCK',
            prevStock <= 0
              ? `${pName} (${targetVar.name}) is out of stock.`
              : `Only ${prevStock} ${String(pData.unit || 'pcs')} available for ${pName} (${targetVar.name}).`
          );
        }
        const nextStock = Math.max(0, Number((prevStock - req.qty).toFixed(2)));
        updatedVariants[vIdx] = { ...targetVar, stock: nextStock };
        logs.push({
          variantId: targetVar.id,
          variantName: targetVar.name,
          qty: req.qty,
          prevStock,
          nextStock,
        });
      }

      if (logs.length === 0) return;

      const prevParentStock = Number.isFinite(Number(pData.stock))
        ? Math.max(0, Number(pData.stock))
        : 0;
      const nextParentStock = Math.min(
        10_000_000,
        recomputeParentStockFromVariants(updatedVariants, prevParentStock)
      );

      updates.push({
        pid: entry.pid,
        ref: entry.ref,
        productName: String(pData.name || 'Item').slice(0, BLUEPRINT_LIMITS.PRODUCT_NAME_MAX),
        nextParentStock,
        updatedVariants,
        logs,
      });
    });

    if (updates.length === 0) {
      return { updatedProductCount: 0, stockLogsWritten: 0, mode: 'noop' as const };
    }

    // Phase 3: Atomic writes
    let stockLogsWritten = 0;
    for (const upd of updates) {
      tx.update(upd.ref, {
        stock: upd.nextParentStock,
        variants: upd.updatedVariants,
        updatedAt: getServerTimestampSentinel(),
      });

      upd.logs.forEach((logEntry, idx) => {
        const logId = `${generateSafeId('log')}_v${idx}`;
        const logRef = getDocRef(firestore, 'stores', input.storeId, 'stockLogs', logId);
        tx.set(logRef, {
          ownerId: input.ownerId,
          storeId: input.storeId,
          productId: upd.pid,
          productName: upd.productName,
          variantId: logEntry.variantId.slice(0, 128),
          variantName: logEntry.variantName.slice(0, BLUEPRINT_LIMITS.VARIANT_NAME_MAX),
          change: Number((-logEntry.qty).toFixed(2)),
          previousStock: logEntry.prevStock,
          newStock: logEntry.nextStock,
          reason: 'sale',
          note: `Sale ${cleanInvoice} · ${logEntry.variantName}`.slice(
            0,
            BLUEPRINT_LIMITS.STOCK_NOTE_MAX
          ),
          createdAt: getServerTimestampSentinel(),
        });
        stockLogsWritten += 1;
      });
    }

    return {
      updatedProductCount: updates.length,
      stockLogsWritten,
      mode: 'transaction' as const,
    };
  });
}

export function configureVariantStockTxForTests(opts: {
  onlineChecker?: (() => boolean) | null;
  txRunner?: VariantTxRunnerFn | null;
  docRefFactory?: VariantDocRefFactoryFn | null;
  serverTimestampFn?: (() => unknown) | null;
}) {
  customOnlineChecker = opts.onlineChecker ?? null;
  customTxRunner = opts.txRunner ?? null;
  customDocRefFactory = opts.docRefFactory ?? null;
  customServerTimestampFn = opts.serverTimestampFn ?? null;
}

export function resetVariantStockTxForTests(): void {
  customOnlineChecker = null;
  customTxRunner = null;
  customDocRefFactory = null;
  customServerTimestampFn = null;
}
