import {
  doc,
  increment,
  runTransaction,
  serverTimestamp,
  type DocumentReference,
  type Firestore,
} from 'firebase/firestore';
import { db as defaultDb } from '../firebase';
import { BLUEPRINT_LIMITS, type OrderType, type SaleItem } from '../types';
import { generateSafeId, getLineItemKey, getTodayDateKey } from './posHelpers';

const TABLE_OUTBOX_DB_NAME = 'bazaarflow_table_outbox_v1';
const TABLE_OUTBOX_DB_VERSION = 1;
const TABLE_OUTBOX_STORE_NAME = 'pendingTableOps';
const REPLAY_INTERVAL_MS = 20_000;

export type TableTxErrorCode =
  | 'OFFLINE'
  | 'TABLE_ALREADY_SETTLED'
  | 'TABLE_ALREADY_BOOKED'
  | 'SOURCE_TABLE_MISSING'
  | 'TARGET_TABLE_SETTLED'
  | 'TARGET_TABLE_OCCUPIED'
  | 'INSUFFICIENT_STOCK'
  | 'PRODUCT_NOT_FOUND'
  | 'TOO_MANY_ITEMS'
  | 'TOKEN_LIMIT_REACHED'
  | 'INVALID_DATE_KEY'
  | 'INVALID_INPUT';

export class TableTransactionError extends Error {
  readonly code: TableTxErrorCode;

  constructor(code: TableTxErrorCode, message: string) {
    super(message);
    this.name = 'TableTransactionError';
    this.code = code;
  }
}

export interface TableLineDiff {
  lineKey: string;
  productId: string;
  name: string;
  delta: number;
  origQty: number;
  draftQty: number;
}

export interface OfflineTableQueueEntry {
  id: string;
  kind: 'book_or_addon' | 'edit_table' | 'transfer_merge' | 'takeaway_kot';
  storeId: string;
  userId: string;
  payload: unknown;
  status: 'queued' | 'syncing' | 'conflict';
  conflictReason?: string;
  retryCount: number;
  createdAtMs: number;
  lastAttemptAtMs?: number;
}

export interface TxSnapshotLike<T = Record<string, unknown>> {
  exists(): boolean;
  id: string;
  data(): T | undefined;
}

export interface TxLike {
  get<T = Record<string, unknown>>(ref: DocumentReference<T>): Promise<TxSnapshotLike<T>>;
  set(ref: DocumentReference<unknown>, data: Record<string, unknown>): void;
  update(ref: DocumentReference<unknown>, data: Record<string, unknown>): void;
  delete(ref: DocumentReference<unknown>): void;
}

export type TxRunnerFn = <T>(
  firestore: Firestore,
  updateFunction: (tx: TxLike) => Promise<T>
) => Promise<T>;

export type DocRefFactoryFn = (
  firestore: Firestore,
  path: string,
  ...pathSegments: string[]
) => DocumentReference<Record<string, unknown>>;

let customOnlineChecker: (() => boolean) | null = null;
let customUserIdProvider: (() => string | null) | null = null;
let customTxRunner: TxRunnerFn | null = null;
let customDocRefFactory: DocRefFactoryFn | null = null;
let customIncrementFn: ((n: number) => unknown) | null = null;
let customServerTimestampFn: (() => unknown) | null = null;
let disableIndexedDbForTests = false;

const memoryTableOutbox = new Map<string, OfflineTableQueueEntry>();
const tableOutboxListeners = new Set<(entries: OfflineTableQueueEntry[]) => void>();
let inFlightTableFlush: Promise<void> | null = null;
let tableDbPromise: Promise<IDBDatabase> | null = null;
let activeSyncInitCount = 0;
let cleanupBrowserSyncFns: (() => void) | null = null;

function isTableTxOnline(): boolean {
  if (customOnlineChecker) return customOnlineChecker();
  if (typeof navigator === 'undefined') return true;
  return navigator.onLine !== false;
}

function getCurrentUserId(): string {
  if (customUserIdProvider) return customUserIdProvider() || 'anonymous';
  return 'pos_client';
}

function getTxRunner(): TxRunnerFn {
  if (customTxRunner) return customTxRunner;
  return (firestore, fn) =>
    runTransaction(firestore, (tx) => fn(tx as unknown as TxLike));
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

function isNetworkUnavailableError(err: unknown): boolean {
  if (!isTableTxOnline()) return true;
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code ?? '').toLowerCase()
      : '';
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err ?? '').toLowerCase();
  return (
    code === 'unavailable' ||
    code.endsWith('/unavailable') ||
    msg.includes('client is offline') ||
    msg.includes('network error') ||
    msg.includes('failed to get document because the client is offline')
  );
}

function clampToken(raw: number | undefined): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(BLUEPRINT_LIMITS.TOKEN_NUMBER_MAX, Math.floor(n));
}

function normalizeDateKey(raw?: string): string {
  const candidate = (raw || getTodayDateKey()).trim();
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(candidate)) {
    throw new TableTransactionError('INVALID_DATE_KEY', `Invalid dateKey "${candidate}".`);
  }
  return candidate;
}

// ── Shared Pure Item & Diff Helpers ──────────────────────────────────────────

export function buildTableDocId(tableNumber: string): string {
  return `table_${tableNumber.replace(/[^a-zA-Z0-9_\-]/g, '')}`;
}

export function buildCleanSaleItem(params: {
  productId: string;
  name: string;
  variantId?: string;
  variantName?: string;
  note?: string;
  quantity: number;
  unitPrice: number;
  costPrice: number;
  sku: string;
  barcode: string;
}): SaleItem {
  const qty = Math.max(1, Math.min(10000, Number(params.quantity) || 1));
  const unitPrice = Math.max(0, Math.min(100_000_000, Number(params.unitPrice) || 0));
  const costPrice = Math.max(0, Math.min(100_000_000, Number(params.costPrice) || 0));
  const item: SaleItem = {
    productId: String(params.productId),
    name: String(params.name || 'Item').slice(0, BLUEPRINT_LIMITS.PRODUCT_NAME_MAX),
    quantity: qty,
    unitPrice,
    costPrice,
    lineTotal: Number((unitPrice * qty).toFixed(2)),
    sku: String(params.sku ?? '').slice(0, BLUEPRINT_LIMITS.SKU_MAX),
    barcode: String(params.barcode ?? '').slice(0, BLUEPRINT_LIMITS.BARCODE_MAX),
  };
  if (params.variantId) {
    item.variantId = String(params.variantId).slice(0, 128);
  }
  if (params.variantName) {
    item.variantName = String(params.variantName).slice(0, BLUEPRINT_LIMITS.VARIANT_NAME_MAX);
  }
  const cleanNote = (params.note || '').trim().slice(0, BLUEPRINT_LIMITS.KITCHEN_NOTE_MAX);
  if (cleanNote) item.note = cleanNote;
  return item;
}

export function sanitizeTableSaleItems(items: SaleItem[], preserveBarcode = false): SaleItem[] {
  return items.map((item) =>
    buildCleanSaleItem({
      productId: String(item.productId),
      name: String(item.name || 'Item'),
      variantId: item.variantId,
      variantName: item.variantName,
      note: item.note,
      quantity: Math.max(1, Number(item.quantity) || 1),
      unitPrice: Math.max(0, Number(item.unitPrice) || 0),
      costPrice: Math.max(0, Number(item.costPrice) || 0),
      sku: String(item.sku ?? ''),
      barcode: preserveBarcode ? String(item.barcode ?? '') : '',
    })
  );
}

export function mergeSaleItems(existing: SaleItem[], additions: SaleItem[]): SaleItem[] {
  const map = new Map<string, SaleItem>();
  for (const item of existing) {
    const key = getLineItemKey(item);
    const prev = map.get(key);
    if (prev) {
      const nextQty = prev.quantity + item.quantity;
      map.set(key, {
        ...prev,
        quantity: nextQty,
        lineTotal: Number((prev.unitPrice * nextQty).toFixed(2)),
      });
    } else {
      map.set(key, { ...item });
    }
  }
  for (const add of additions) {
    const key = getLineItemKey(add);
    const prev = map.get(key);
    if (prev) {
      const nextQty = prev.quantity + add.quantity;
      map.set(key, {
        ...prev,
        quantity: nextQty,
        lineTotal: Number((prev.unitPrice * nextQty).toFixed(2)),
      });
    } else {
      map.set(key, { ...add });
    }
  }
  return Array.from(map.values());
}

export function computeTableLineDiff(
  origItems: SaleItem[],
  draftItems: SaleItem[]
): TableLineDiff[] {
  const origMap = new Map<string, SaleItem>();
  origItems.forEach((i) => {
    const k = getLineItemKey(i);
    const prev = origMap.get(k);
    origMap.set(k, prev ? { ...prev, quantity: prev.quantity + i.quantity } : i);
  });

  const draftMap = new Map<string, SaleItem>();
  draftItems.forEach((i) => {
    const k = getLineItemKey(i);
    const prev = draftMap.get(k);
    draftMap.set(k, prev ? { ...prev, quantity: prev.quantity + i.quantity } : i);
  });

  const allKeys = new Set<string>([...origMap.keys(), ...draftMap.keys()]);
  const diffs: TableLineDiff[] = [];

  allKeys.forEach((key) => {
    const orig = origMap.get(key);
    const draft = draftMap.get(key);
    const origQty = orig?.quantity ?? 0;
    const draftQty = draft?.quantity ?? 0;
    const delta = draftQty - origQty;
    if (delta !== 0) {
      const baseName = draft?.name || orig?.name || 'Item';
      const noteText = draft?.note || orig?.note;
      const noteSuffix = noteText ? ` [${noteText}]` : '';
      diffs.push({
        lineKey: key,
        productId: draft?.productId || orig?.productId || '',
        name: `${baseName}${noteSuffix}`,
        delta,
        origQty,
        draftQty,
      });
    }
  });

  return diffs;
}

export function formatDiffChangeNotes(diffs: TableLineDiff[]): string[] {
  return diffs.map((d) =>
    d.delta > 0
      ? `+${d.delta}x ${d.name}`
      : d.draftQty === 0
      ? `CANCELLED ${Math.abs(d.delta)}x ${d.name}`
      : `${d.delta}x ${d.name} (now ${d.draftQty}x)`
  );
}

// ── IndexedDB Offline Queue for Table / KOT Operations ───────────────────────

function hasIndexedDb(): boolean {
  if (disableIndexedDbForTests) return false;
  return typeof indexedDB !== 'undefined' && indexedDB !== null;
}

function openTableOutboxDb(): Promise<IDBDatabase> {
  if (!hasIndexedDb()) {
    return Promise.reject(new Error('IndexedDB is unavailable.'));
  }
  if (tableDbPromise) return tableDbPromise;

  tableDbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    try {
      const req = indexedDB.open(TABLE_OUTBOX_DB_NAME, TABLE_OUTBOX_DB_VERSION);
      req.onupgradeneeded = () => {
        const database = req.result;
        if (!database.objectStoreNames.contains(TABLE_OUTBOX_STORE_NAME)) {
          const objStore = database.createObjectStore(TABLE_OUTBOX_STORE_NAME, { keyPath: 'id' });
          objStore.createIndex('storeId', 'storeId', { unique: false });
          objStore.createIndex('status', 'status', { unique: false });
          objStore.createIndex('createdAtMs', 'createdAtMs', { unique: false });
        }
      };
      req.onsuccess = () => {
        const database = req.result;
        database.onclose = () => {
          tableDbPromise = null;
        };
        resolve(database);
      };
      req.onerror = () => {
        tableDbPromise = null;
        reject(req.error ?? new Error('Failed to open table outbox IndexedDB.'));
      };
      req.onblocked = () => {
        tableDbPromise = null;
        reject(new Error('Table outbox IndexedDB upgrade blocked.'));
      };
    } catch (err) {
      tableDbPromise = null;
      reject(err);
    }
  });

  return tableDbPromise;
}

async function tableIdbGetAll(): Promise<OfflineTableQueueEntry[]> {
  if (!hasIndexedDb()) {
    return Array.from(memoryTableOutbox.values()).sort((a, b) => a.createdAtMs - b.createdAtMs);
  }
  try {
    const database = await openTableOutboxDb();
    return await new Promise<OfflineTableQueueEntry[]>((resolve, reject) => {
      const tx = database.transaction(TABLE_OUTBOX_STORE_NAME, 'readonly');
      const objStore = tx.objectStore(TABLE_OUTBOX_STORE_NAME);
      const req = objStore.getAll();
      req.onsuccess = () => {
        const rows = Array.isArray(req.result) ? (req.result as OfflineTableQueueEntry[]) : [];
        rows.sort((a, b) => a.createdAtMs - b.createdAtMs);
        resolve(rows);
      };
      req.onerror = () => reject(req.error ?? new Error('Failed to read table outbox.'));
    });
  } catch {
    return Array.from(memoryTableOutbox.values()).sort((a, b) => a.createdAtMs - b.createdAtMs);
  }
}

async function tableIdbPut(entry: OfflineTableQueueEntry): Promise<void> {
  memoryTableOutbox.set(entry.id, entry);
  if (!hasIndexedDb()) return;
  try {
    const database = await openTableOutboxDb();
    await new Promise<void>((resolve, reject) => {
      const tx = database.transaction(TABLE_OUTBOX_STORE_NAME, 'readwrite');
      const objStore = tx.objectStore(TABLE_OUTBOX_STORE_NAME);
      const req = objStore.put(entry);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error ?? new Error('Failed to write table outbox item.'));
    });
  } catch {
    // Safety net kept in memoryTableOutbox
  }
}

async function tableIdbDelete(id: string): Promise<void> {
  memoryTableOutbox.delete(id);
  if (!hasIndexedDb()) return;
  try {
    const database = await openTableOutboxDb();
    await new Promise<void>((resolve, reject) => {
      const tx = database.transaction(TABLE_OUTBOX_STORE_NAME, 'readwrite');
      const objStore = tx.objectStore(TABLE_OUTBOX_STORE_NAME);
      const req = objStore.delete(id);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error ?? new Error('Failed to delete table outbox item.'));
    });
  } catch {
    // Ignore IDB errors after memory cleanup
  }
}

async function emitTableOutboxUpdate(): Promise<OfflineTableQueueEntry[]> {
  const all = await tableIdbGetAll();
  tableOutboxListeners.forEach((listener) => {
    try {
      listener(all);
    } catch {
      // Ignore subscriber errors
    }
  });
  return all;
}

async function enqueueOfflineTableOp(
  kind: OfflineTableQueueEntry['kind'],
  storeId: string,
  payload: unknown
): Promise<OfflineTableQueueEntry> {
  const entry: OfflineTableQueueEntry = {
    id: generateSafeId('tblop'),
    kind,
    storeId,
    userId: getCurrentUserId(),
    payload,
    status: 'queued',
    retryCount: 0,
    createdAtMs: Date.now(),
  };
  await tableIdbPut(entry);
  await emitTableOutboxUpdate();
  return entry;
}

export async function getOfflineTableQueue(storeId?: string): Promise<OfflineTableQueueEntry[]> {
  const all = await tableIdbGetAll();
  return storeId ? all.filter((e) => e.storeId === storeId) : all;
}

export function subscribeOfflineTableQueue(
  listener: (entries: OfflineTableQueueEntry[]) => void
): () => void {
  tableOutboxListeners.add(listener);
  void tableIdbGetAll().then((entries) => {
    if (tableOutboxListeners.has(listener)) {
      try {
        listener(entries);
      } catch {
        // Ignore subscriber errors
      }
    }
  });
  return () => {
    tableOutboxListeners.delete(listener);
  };
}

export async function discardOfflineTableQueueItem(id: string): Promise<void> {
  await tableIdbDelete(id);
  await emitTableOutboxUpdate();
}

// ── 1. Atomic Daily Token # Counter ──────────────────────────────────────────

export interface AllocateDailyTokenInput {
  storeId: string;
  dateKey?: string;
  fallbackLocalToken?: number;
  db?: Firestore;
}

export interface AllocateDailyTokenResult {
  tokenNumber: number;
  queuedOffline: boolean;
  warning?: string;
}

function allocateTokenInsideTx(
  tx: TxLike,
  counterRef: DocumentReference<Record<string, unknown>>,
  counterSnap: TxSnapshotLike<Record<string, unknown>> | null,
  storeId: string,
  dateKey: string
): number {
  const existingLast =
    counterSnap && counterSnap.exists() && typeof counterSnap.data()?.lastToken === 'number'
      ? Math.max(0, Math.floor(Number(counterSnap.data()?.lastToken)))
      : 0;

  if (existingLast >= BLUEPRINT_LIMITS.TOKEN_NUMBER_MAX) {
    throw new TableTransactionError(
      'TOKEN_LIMIT_REACHED',
      `Daily token limit (${BLUEPRINT_LIMITS.TOKEN_NUMBER_MAX}) reached for ${dateKey}.`
    );
  }

  const nextToken = existingLast + 1;
  if (!counterSnap || !counterSnap.exists()) {
    tx.set(counterRef, {
      storeId,
      dateKey,
      lastToken: 1,
      updatedAt: getServerTimestampSentinel(),
    });
    return 1;
  }

  tx.update(counterRef, {
    lastToken: nextToken,
    updatedAt: getServerTimestampSentinel(),
  });
  return nextToken;
}

export async function allocateDailyTokenTx(
  input: AllocateDailyTokenInput
): Promise<AllocateDailyTokenResult> {
  const firestore = input.db ?? defaultDb;
  const dateKey = normalizeDateKey(input.dateKey);

  if (!isTableTxOnline()) {
    return {
      tokenNumber: clampToken(input.fallbackLocalToken ?? 1),
      queuedOffline: true,
      warning: 'Offline mode: assigned local Token # — will sync counter when internet returns.',
    };
  }

  const runTx = getTxRunner();
  try {
    const tokenNumber = await runTx(firestore, async (tx) => {
      const counterRef = getDocRef(firestore, 'stores', input.storeId, 'counters', dateKey);
      const counterSnap = await tx.get(counterRef);
      return allocateTokenInsideTx(tx, counterRef, counterSnap, input.storeId, dateKey);
    });
    return { tokenNumber, queuedOffline: false };
  } catch (err) {
    if (isNetworkUnavailableError(err)) {
      return {
        tokenNumber: clampToken(input.fallbackLocalToken ?? 1),
        queuedOffline: true,
        warning: 'Connection unavailable: assigned local Token # — will sync when online.',
      };
    }
    throw err;
  }
}

// ── 1b. Takeaway / Delivery KOT with Atomic Daily Token ──────────────────────

export interface SendTakeawayDeliveryKotInput {
  storeId: string;
  ownerId: string;
  orderType: Extract<OrderType, 'takeaway' | 'delivery'>;
  items: SaleItem[];
  customerName: string;
  employeeId: string;
  employeeName: string;
  preferredTokenNumber?: number;
  isAddOn?: boolean;
  kotId?: string;
  fallbackLocalToken?: number;
  dateKey?: string;
  db?: Firestore;
}

export interface SendTakeawayDeliveryKotResult {
  kotId: string;
  ticketNumber: string;
  tokenNumber: number;
  queuedOffline: boolean;
  warning?: string;
}

async function runTakeawayDeliveryKotOnline(
  input: SendTakeawayDeliveryKotInput
): Promise<SendTakeawayDeliveryKotResult> {
  const firestore = input.db ?? defaultDb;
  const dateKey = normalizeDateKey(input.dateKey);
  const kotId = input.kotId || generateSafeId('kot');
  const cleanItems = sanitizeTableSaleItems(input.items, false);
  const itemCount = cleanItems.reduce((a, i) => a + i.quantity, 0);
  const cleanGuest = input.customerName.trim().slice(0, BLUEPRINT_LIMITS.CUSTOMER_NAME_MAX);
  const finalEmpId = input.employeeId.slice(0, 128);
  const finalEmpName = input.employeeName.slice(0, BLUEPRINT_LIMITS.EMPLOYEE_NAME_MAX);

  const runTx = getTxRunner();
  const allocatedToken = await runTx(firestore, async (tx) => {
    const needsNewToken =
      typeof input.preferredTokenNumber !== 'number' || input.preferredTokenNumber < 1;
    const counterRef = getDocRef(firestore, 'stores', input.storeId, 'counters', dateKey);
    const counterSnap = needsNewToken ? await tx.get(counterRef) : null;

    const finalToken = needsNewToken
      ? allocateTokenInsideTx(tx, counterRef, counterSnap, input.storeId, dateKey)
      : clampToken(input.preferredTokenNumber);

    const prefix = input.orderType === 'delivery' ? 'DLV' : 'TKW';
    const ticketNumber = `KOT-${prefix}-${String(finalToken).padStart(2, '0')}-${String(
      Date.now()
    ).slice(-3)}`;

    const kotRef = getDocRef(firestore, 'stores', input.storeId, 'kotQueue', kotId);
    tx.set(kotRef, {
      ownerId: input.ownerId,
      storeId: input.storeId,
      ticketNumber,
      tokenNumber: finalToken,
      tableNumber: '',
      orderType: input.orderType,
      ticketKind: input.isAddOn ? 'addon' : 'new',
      items: cleanItems,
      itemCount,
      customerName: cleanGuest,
      employeeId: finalEmpId,
      employeeName: finalEmpName,
      source: 'counter',
      status: 'printed',
      kitchenStatus: 'preparing',
      createdAt: getServerTimestampSentinel(),
      updatedAt: getServerTimestampSentinel(),
    });

    return finalToken;
  });

  const prefix = input.orderType === 'delivery' ? 'DLV' : 'TKW';
  return {
    kotId,
    ticketNumber: `KOT-${prefix}-${String(allocatedToken).padStart(2, '0')}-${String(
      Date.now()
    ).slice(-3)}`,
    tokenNumber: allocatedToken,
    queuedOffline: false,
  };
}

export async function sendTakeawayDeliveryKotTx(
  input: SendTakeawayDeliveryKotInput
): Promise<SendTakeawayDeliveryKotResult> {
  const kotId = input.kotId || generateSafeId('kot');
  const dateKey = normalizeDateKey(input.dateKey);
  const localToken = clampToken(input.preferredTokenNumber ?? input.fallbackLocalToken ?? 1);
  const prefix = input.orderType === 'delivery' ? 'DLV' : 'TKW';
  const fallbackTicket = `KOT-${prefix}-${String(localToken).padStart(2, '0')}-${String(
    Date.now()
  ).slice(-3)}`;

  if (!isTableTxOnline()) {
    const { db: _omitDb, ...serializable } = input;
    await enqueueOfflineTableOp('takeaway_kot', input.storeId, {
      ...serializable,
      kotId,
      dateKey,
    });
    return {
      kotId,
      ticketNumber: fallbackTicket,
      tokenNumber: localToken,
      queuedOffline: true,
      warning: 'Offline mode: KOT saved in local queue — will sync automatically when online.',
    };
  }

  try {
    return await runTakeawayDeliveryKotOnline({ ...input, kotId, dateKey });
  } catch (err) {
    if (isNetworkUnavailableError(err)) {
      const { db: _omitDb, ...serializable } = input;
      await enqueueOfflineTableOp('takeaway_kot', input.storeId, {
        ...serializable,
        kotId,
        dateKey,
      });
      return {
        kotId,
        ticketNumber: fallbackTicket,
        tokenNumber: localToken,
        queuedOffline: true,
        warning: 'Connection unavailable: KOT saved in local queue — will sync when online.',
      };
    }
    throw err;
  }
}

// ── 2. Transactional Table Book / Add-On + Atomic Stock decrement ────────────

export interface BookOrAddOnTableInput {
  storeId: string;
  ownerId: string;
  tableNumber: string;
  items: SaleItem[];
  customerName: string;
  employeeId: string;
  employeeName: string;
  source: 'counter' | 'waiter_mobile';
  expectExisting: boolean;
  preserveExistingEmployee?: boolean;
  legacyTokenHint?: number;
  fallbackLocalToken?: number;
  kotId?: string;
  dateKey?: string;
  db?: Firestore;
}

export interface BookOrAddOnTableResult {
  tableId: string;
  tableNumber: string;
  isAddOn: boolean;
  tokenNumber: number;
  kotId: string;
  ticketNumber: string;
  mergedItems: SaleItem[];
  addedItems: SaleItem[];
  queuedOffline: boolean;
  warning?: string;
}

async function runBookOrAddOnTableOnline(
  input: BookOrAddOnTableInput
): Promise<BookOrAddOnTableResult> {
  const firestore = input.db ?? defaultDb;
  const dateKey = normalizeDateKey(input.dateKey);
  const tableNumber = input.tableNumber.trim().slice(0, BLUEPRINT_LIMITS.TABLE_MAX);
  if (!tableNumber) {
    throw new TableTransactionError('INVALID_INPUT', 'Table number is required.');
  }

  const cleanAdditions = sanitizeTableSaleItems(input.items, false);
  if (cleanAdditions.length === 0) {
    throw new TableTransactionError('INVALID_INPUT', 'At least one item is required.');
  }

  const tableId = buildTableDocId(tableNumber);
  const kotId = input.kotId || generateSafeId('kot');
  const ticketNumber = `KOT-T${tableNumber}-${String(Date.now()).slice(-4)}`;
  const cleanGuest = input.customerName.trim().slice(0, BLUEPRINT_LIMITS.CUSTOMER_NAME_MAX);
  const inputEmpId = input.employeeId.slice(0, 128);
  const inputEmpName = input.employeeName.slice(0, BLUEPRINT_LIMITS.EMPLOYEE_NAME_MAX);
  const distinctProductIds = Array.from(new Set(cleanAdditions.map((i) => i.productId)));

  const requestedQtyByProduct = new Map<string, number>();
  cleanAdditions.forEach((item) => {
    requestedQtyByProduct.set(
      item.productId,
      Number(((requestedQtyByProduct.get(item.productId) ?? 0) + item.quantity).toFixed(4))
    );
  });

  const runTx = getTxRunner();
  return runTx(firestore, async (tx) => {
    // ── PHASE 1: ALL READS FIRST ────────────────────────────────────────────
    const tableRef = getDocRef(firestore, 'stores', input.storeId, 'tables', tableId);
    const tableSnap = await tx.get(tableRef);
    const existsOnServer = tableSnap.exists();

    if (input.expectExisting && !existsOnServer) {
      throw new TableTransactionError(
        'TABLE_ALREADY_SETTLED',
        `Table ${tableNumber} was already settled/closed on another terminal.`
      );
    }

    if (!input.expectExisting && existsOnServer) {
      throw new TableTransactionError(
        'TABLE_ALREADY_BOOKED',
        `Table ${tableNumber} was just booked on another terminal. Re-open the table to send add-on items.`
      );
    }

    const productRefs = distinctProductIds.map((pid) => ({
      pid,
      ref: getDocRef(firestore, 'stores', input.storeId, 'products', pid),
    }));
    const productSnaps = await Promise.all(productRefs.map((entry) => tx.get(entry.ref)));

    const tableData = existsOnServer ? tableSnap.data() ?? {} : {};
    const existingToken =
      existsOnServer &&
      typeof tableData.tokenNumber === 'number' &&
      Number.isFinite(tableData.tokenNumber) &&
      tableData.tokenNumber >= 1
        ? clampToken(tableData.tokenNumber)
        : undefined;

    const validLegacyHint =
      typeof input.legacyTokenHint === 'number' &&
      Number.isFinite(input.legacyTokenHint) &&
      input.legacyTokenHint >= 1
        ? clampToken(input.legacyTokenHint)
        : undefined;

    const needsCounterAllocation =
      !existsOnServer || (!existingToken && !validLegacyHint);

    const counterRef = getDocRef(firestore, 'stores', input.storeId, 'counters', dateKey);
    const counterSnap = needsCounterAllocation ? await tx.get(counterRef) : null;

    // ── PHASE 2: VALIDATION & COMPUTATION ───────────────────────────────────
    const existingItems = existsOnServer && Array.isArray(tableData.items)
      ? sanitizeTableSaleItems(tableData.items as SaleItem[], false)
      : [];

    const mergedItems = existsOnServer
      ? mergeSaleItems(existingItems, cleanAdditions)
      : cleanAdditions;

    if (mergedItems.length > BLUEPRINT_LIMITS.SALE_ITEMS_MAX) {
      throw new TableTransactionError(
        'TOO_MANY_ITEMS',
        `Maximum ${BLUEPRINT_LIMITS.SALE_ITEMS_MAX} distinct items per table.`
      );
    }

    const stockDeductions: Array<{
      pid: string;
      ref: DocumentReference<Record<string, unknown>>;
      productName: string;
      qtyNeeded: number;
      previousStock: number;
      newStock: number;
    }> = [];

    productRefs.forEach((entry, idx) => {
      const qtyNeeded = requestedQtyByProduct.get(entry.pid) ?? 0;
      if (qtyNeeded <= 0) return;

      const pSnap = productSnaps[idx];
      if (!pSnap || !pSnap.exists()) {
        const label =
          cleanAdditions.find((i) => i.productId === entry.pid)?.name || entry.pid;
        throw new TableTransactionError(
          'PRODUCT_NOT_FOUND',
          `Item "${label}" was not found in inventory.`
        );
      }

      const pData = pSnap.data() ?? {};
      // EXTRA RULE: Never check or deduct stock for non-tracked dishes (trackStock === false)
      if (pData.trackStock === false) return;

      const prodName = String(pData.name || 'Item').slice(0, BLUEPRINT_LIMITS.PRODUCT_NAME_MAX);
      const unit = String(pData.unit || 'pcs');
      const freshStock = Number.isFinite(Number(pData.stock)) ? Number(pData.stock) : 0;

      if (freshStock + 0.0001 < qtyNeeded) {
        throw new TableTransactionError(
          'INSUFFICIENT_STOCK',
          freshStock <= 0
            ? `${prodName} is out of stock.`
            : `Only ${freshStock} ${unit} available for ${prodName}.`
        );
      }

      const newStock = Math.max(0, Number((freshStock - qtyNeeded).toFixed(2)));
      stockDeductions.push({
        pid: entry.pid,
        ref: entry.ref,
        productName: prodName,
        qtyNeeded: Number(qtyNeeded.toFixed(2)),
        previousStock: freshStock,
        newStock,
      });
    });

    const tokenNumber = existingToken
      ? existingToken
      : validLegacyHint
      ? validLegacyHint
      : allocateTokenInsideTx(tx, counterRef, counterSnap, input.storeId, dateKey);

    const existingEmpId = String(tableData.employeeId ?? '').slice(0, 128);
    const existingEmpName = String(tableData.employeeName ?? '').slice(
      0,
      BLUEPRINT_LIMITS.EMPLOYEE_NAME_MAX
    );

    const finalEmpId = input.preserveExistingEmployee
      ? existingEmpId || inputEmpId
      : inputEmpId || existingEmpId;
    const finalEmpName = input.preserveExistingEmployee
      ? existingEmpName || inputEmpName
      : inputEmpName || existingEmpName;

    const finalCustomerName = (
      cleanGuest || String(tableData.customerName ?? '')
    ).slice(0, BLUEPRINT_LIMITS.CUSTOMER_NAME_MAX);

    const mergedCount = mergedItems.reduce((acc, i) => acc + i.quantity, 0);
    const mergedSubtotal = Number(mergedItems.reduce((acc, i) => acc + i.lineTotal, 0).toFixed(2));
    const mergedCost = Number(
      mergedItems.reduce((acc, i) => acc + i.costPrice * i.quantity, 0).toFixed(2)
    );

    const nextVersion = existsOnServer
      ? (typeof tableData.version === 'number' && Number.isFinite(tableData.version)
          ? Math.floor(tableData.version)
          : 1) + 1
      : 1;

    // ── PHASE 3: ATOMIC WRITES ──────────────────────────────────────────────
    if (existsOnServer) {
      const tableUpdate: Record<string, unknown> = {
        items: mergedItems,
        itemCount: mergedCount,
        subtotal: mergedSubtotal,
        totalCost: mergedCost,
        customerName: finalCustomerName,
        employeeId: finalEmpId,
        employeeName: finalEmpName,
        version: nextVersion,
        updatedAt: getServerTimestampSentinel(),
      };
      if (typeof tableData.tokenNumber !== 'number') {
        tableUpdate.tokenNumber = tokenNumber;
      }
      tx.update(tableRef, tableUpdate);
    } else {
      tx.set(tableRef, {
        ownerId: input.ownerId,
        storeId: input.storeId,
        tableNumber,
        status: 'occupied',
        items: mergedItems,
        itemCount: mergedCount,
        subtotal: mergedSubtotal,
        totalCost: mergedCost,
        customerName: finalCustomerName,
        employeeId: finalEmpId,
        employeeName: finalEmpName,
        tokenNumber,
        version: 1,
        createdAt: getServerTimestampSentinel(),
        updatedAt: getServerTimestampSentinel(),
      });
    }

    stockDeductions.forEach((d, idx) => {
      tx.update(d.ref, {
        stock: getIncrementSentinel(-d.qtyNeeded),
        updatedAt: getServerTimestampSentinel(),
      });
      const logId = `${generateSafeId('log')}_${idx}`;
      const logRef = getDocRef(firestore, 'stores', input.storeId, 'stockLogs', logId);
      const actorPrefix = input.source === 'waiter_mobile' ? 'Waiter ' : '';
      tx.set(logRef, {
        ownerId: input.ownerId,
        storeId: input.storeId,
        productId: d.pid,
        productName: d.productName,
        change: -d.qtyNeeded,
        previousStock: d.previousStock,
        newStock: d.newStock,
        reason: 'sale',
        note: `${actorPrefix}${existsOnServer ? 'Add-on' : 'Booked'} Table ${tableNumber}${
          finalEmpName ? ` by ${finalEmpName}` : ''
        }`.slice(0, BLUEPRINT_LIMITS.STOCK_NOTE_MAX),
        createdAt: getServerTimestampSentinel(),
      });
    });

    const kotItemCount = cleanAdditions.reduce((a, i) => a + i.quantity, 0);
    const kotRef = getDocRef(firestore, 'stores', input.storeId, 'kotQueue', kotId);
    tx.set(kotRef, {
      ownerId: input.ownerId,
      storeId: input.storeId,
      ticketNumber,
      tokenNumber,
      tableNumber,
      orderType: 'dine_in',
      ticketKind: existsOnServer ? 'addon' : 'new',
      items: cleanAdditions,
      itemCount: kotItemCount,
      customerName: finalCustomerName,
      employeeId: finalEmpId,
      employeeName: finalEmpName,
      source: input.source,
      status: input.source === 'waiter_mobile' ? 'pending' : 'printed',
      kitchenStatus: 'preparing',
      createdAt: getServerTimestampSentinel(),
      updatedAt: getServerTimestampSentinel(),
    });

    return {
      tableId,
      tableNumber,
      isAddOn: existsOnServer,
      tokenNumber,
      kotId,
      ticketNumber,
      mergedItems,
      addedItems: cleanAdditions,
      queuedOffline: false,
    };
  });
}

export async function bookOrAddOnTableTx(
  input: BookOrAddOnTableInput
): Promise<BookOrAddOnTableResult> {
  const dateKey = normalizeDateKey(input.dateKey);
  const kotId = input.kotId || generateSafeId('kot');
  const tableNumber = input.tableNumber.trim().slice(0, BLUEPRINT_LIMITS.TABLE_MAX);
  const tableId = buildTableDocId(tableNumber);
  const cleanAdditions = sanitizeTableSaleItems(input.items, false);

  if (!isTableTxOnline()) {
    const { db: _omitDb, ...serializable } = input;
    await enqueueOfflineTableOp('book_or_addon', input.storeId, {
      ...serializable,
      kotId,
      dateKey,
    });
    const fallbackToken = clampToken(input.legacyTokenHint ?? input.fallbackLocalToken ?? 1);
    return {
      tableId,
      tableNumber,
      isAddOn: input.expectExisting,
      tokenNumber: fallbackToken,
      kotId,
      ticketNumber: `KOT-T${tableNumber}-${String(Date.now()).slice(-4)}`,
      mergedItems: cleanAdditions,
      addedItems: cleanAdditions,
      queuedOffline: true,
      warning:
        'Offline mode: order saved in local queue and will sync automatically when internet returns.',
    };
  }

  try {
    return await runBookOrAddOnTableOnline({ ...input, kotId, dateKey });
  } catch (err) {
    if (isNetworkUnavailableError(err)) {
      const { db: _omitDb, ...serializable } = input;
      await enqueueOfflineTableOp('book_or_addon', input.storeId, {
        ...serializable,
        kotId,
        dateKey,
      });
      const fallbackToken = clampToken(input.legacyTokenHint ?? input.fallbackLocalToken ?? 1);
      return {
        tableId,
        tableNumber,
        isAddOn: input.expectExisting,
        tokenNumber: fallbackToken,
        kotId,
        ticketNumber: `KOT-T${tableNumber}-${String(Date.now()).slice(-4)}`,
        mergedItems: cleanAdditions,
        addedItems: cleanAdditions,
        queuedOffline: true,
        warning:
          'Connection unavailable: order saved in local queue and will sync when internet returns.',
      };
    }
    throw err;
  }
}

// ── 3. Transactional Table Edit & Cancel + Net Stock Reconciliation ──────────

export interface EditTableOrderInput {
  storeId: string;
  ownerId: string;
  tableId: string;
  tableNumber: string;
  nextItems: SaleItem[];
  customerName: string;
  employeeId: string;
  employeeName: string;
  source: 'counter' | 'waiter_mobile';
  printRevisedKot: boolean;
  activeKotIds?: string[];
  legacyTokenHint?: number;
  revKotId?: string;
  db?: Firestore;
}

export interface EditTableOrderResult {
  tableId: string;
  tableNumber: string;
  isCancelled: boolean;
  hasItemChanges: boolean;
  tokenNumber?: number;
  revKotId: string;
  revTicketNumber: string;
  changeNotes: string[];
  finalItems: SaleItem[];
  queuedOffline: boolean;
  warning?: string;
}

async function runEditTableOrderOnline(
  input: EditTableOrderInput
): Promise<EditTableOrderResult> {
  const firestore = input.db ?? defaultDb;
  const tableNumber = input.tableNumber.trim().slice(0, BLUEPRINT_LIMITS.TABLE_MAX);
  const sanitizedNextItems = sanitizeTableSaleItems(input.nextItems, false);
  if (sanitizedNextItems.length > BLUEPRINT_LIMITS.SALE_ITEMS_MAX) {
    throw new TableTransactionError(
      'TOO_MANY_ITEMS',
      `Maximum ${BLUEPRINT_LIMITS.SALE_ITEMS_MAX} distinct items per table.`
    );
  }

  const isCancelling = sanitizedNextItems.length === 0;
  const cleanGuest = input.customerName.trim().slice(0, BLUEPRINT_LIMITS.CUSTOMER_NAME_MAX);
  const finalEmpId = input.employeeId.slice(0, 128);
  const finalEmpName = input.employeeName.slice(0, BLUEPRINT_LIMITS.EMPLOYEE_NAME_MAX);
  const revKotId = input.revKotId || generateSafeId('kot');
  const revTicketNumber = `KOT-REV-T${tableNumber}-${String(Date.now()).slice(-4)}`;
  const candidateKotIds = isCancelling ? Array.from(new Set(input.activeKotIds ?? [])) : [];

  const runTx = getTxRunner();
  return runTx(firestore, async (tx) => {
    // ── PHASE 1: ALL READS FIRST ────────────────────────────────────────────
    const tableRef = getDocRef(firestore, 'stores', input.storeId, 'tables', input.tableId);
    const tableSnap = await tx.get(tableRef);
    if (!tableSnap.exists()) {
      throw new TableTransactionError(
        'TABLE_ALREADY_SETTLED',
        `Table ${tableNumber} was already settled/closed on another terminal.`
      );
    }

    const tableData = tableSnap.data() ?? {};
    const freshServerItems = Array.isArray(tableData.items)
      ? sanitizeTableSaleItems(tableData.items as SaleItem[], false)
      : [];

    const allProductIds = Array.from(
      new Set([
        ...freshServerItems.map((i) => i.productId),
        ...sanitizedNextItems.map((i) => i.productId),
      ])
    );

    const productRefs = allProductIds.map((pid) => ({
      pid,
      ref: getDocRef(firestore, 'stores', input.storeId, 'products', pid),
    }));
    const productSnaps = await Promise.all(productRefs.map((entry) => tx.get(entry.ref)));

    const kotRefs = candidateKotIds.map((kid) => ({
      kid,
      ref: getDocRef(firestore, 'stores', input.storeId, 'kotQueue', kid),
    }));
    const kotSnaps = await Promise.all(kotRefs.map((entry) => tx.get(entry.ref)));

    // ── PHASE 2: COMPUTE FRESH DIFF & RECONCILE STOCK ───────────────────────
    const freshDiff = computeTableLineDiff(freshServerItems, sanitizedNextItems);
    const hasItemChanges = freshDiff.length > 0;
    const baseChangeNotes = formatDiffChangeNotes(freshDiff);
    const changeNotes = (
      isCancelling ? [`CANCELLED: Table ${tableNumber}`, ...baseChangeNotes] : baseChangeNotes
    ).slice(0, 50);

    const stockDeltaByProduct = new Map<string, number>();
    freshDiff.forEach((d) => {
      stockDeltaByProduct.set(
        d.productId,
        Number(((stockDeltaByProduct.get(d.productId) ?? 0) + d.delta).toFixed(4))
      );
    });

    const prodSnapMap = new Map<
      string,
      { ref: DocumentReference<Record<string, unknown>>; snap: TxSnapshotLike<Record<string, unknown>> }
    >();
    productRefs.forEach((entry, idx) => {
      prodSnapMap.set(entry.pid, { ref: entry.ref, snap: productSnaps[idx] });
    });

    const stockAdjustments: Array<{
      pid: string;
      ref: DocumentReference<Record<string, unknown>>;
      productName: string;
      netDelta: number;
      previousStock: number;
      newStock: number;
    }> = [];

    for (const [pid, netDelta] of stockDeltaByProduct.entries()) {
      if (Math.abs(netDelta) < 0.0001) continue;
      const entry = prodSnapMap.get(pid);
      if (!entry || !entry.snap || !entry.snap.exists()) {
        if (netDelta > 0) {
          throw new TableTransactionError(
            'PRODUCT_NOT_FOUND',
            `Item "${pid}" was not found in inventory.`
          );
        }
        continue;
      }

      const pData = entry.snap.data() ?? {};
      // EXTRA RULE: Do not check or modify stock when trackStock === false
      if (pData.trackStock === false) continue;

      const prodName = String(pData.name || 'Item').slice(0, BLUEPRINT_LIMITS.PRODUCT_NAME_MAX);
      const unit = String(pData.unit || 'pcs');
      const freshStock = Number.isFinite(Number(pData.stock)) ? Number(pData.stock) : 0;

      if (netDelta > 0 && freshStock + 0.0001 < netDelta) {
        throw new TableTransactionError(
          'INSUFFICIENT_STOCK',
          `Only ${freshStock} extra ${unit} available in stock for ${prodName}.`
        );
      }

      const nextStock = Math.max(
        0,
        Math.min(10_000_000, Number((freshStock - netDelta).toFixed(2)))
      );
      stockAdjustments.push({
        pid,
        ref: entry.ref,
        productName: prodName,
        netDelta: Number(netDelta.toFixed(2)),
        previousStock: freshStock,
        newStock: nextStock,
      });
    }

    const preservedToken =
      typeof tableData.tokenNumber === 'number' &&
      Number.isFinite(tableData.tokenNumber) &&
      tableData.tokenNumber >= 1
        ? clampToken(tableData.tokenNumber)
        : typeof input.legacyTokenHint === 'number' &&
          Number.isFinite(input.legacyTokenHint) &&
          input.legacyTokenHint >= 1
        ? clampToken(input.legacyTokenHint)
        : undefined;

    const nextVersion =
      (typeof tableData.version === 'number' && Number.isFinite(tableData.version)
        ? Math.floor(tableData.version)
        : 1) + 1;

    // ── PHASE 3: ATOMIC WRITES ──────────────────────────────────────────────
    stockAdjustments.forEach((adj, idx) => {
      tx.update(adj.ref, {
        stock: getIncrementSentinel(-adj.netDelta),
        updatedAt: getServerTimestampSentinel(),
      });
      const logId = `${generateSafeId('log')}_${idx}`;
      const logRef = getDocRef(firestore, 'stores', input.storeId, 'stockLogs', logId);
      const actorPrefix = input.source === 'waiter_mobile' ? 'Waiter ' : '';
      tx.set(logRef, {
        ownerId: input.ownerId,
        storeId: input.storeId,
        productId: adj.pid,
        productName: adj.productName,
        change: Number((-adj.netDelta).toFixed(2)),
        previousStock: adj.previousStock,
        newStock: adj.newStock,
        reason: adj.netDelta > 0 ? 'sale' : 'adjustment',
        note: (isCancelling
          ? `${actorPrefix}Cancelled Table ${tableNumber}${finalEmpName ? ` by ${finalEmpName}` : ''}`
          : `${actorPrefix}Table ${tableNumber} edit (${
              adj.netDelta > 0 ? `+${adj.netDelta}` : adj.netDelta
            })${finalEmpName ? ` by ${finalEmpName}` : ''}`
        ).slice(0, BLUEPRINT_LIMITS.STOCK_NOTE_MAX),
        createdAt: getServerTimestampSentinel(),
      });
    });

    if (isCancelling) {
      tx.delete(tableRef);
      kotRefs.forEach((entry, idx) => {
        const kSnap = kotSnaps[idx];
        if (!kSnap || !kSnap.exists()) return;
        const kData = kSnap.data() ?? {};
        if (
          kData.tableNumber === tableNumber &&
          kData.ticketKind !== 'reprint' &&
          kData.kitchenStatus !== 'served'
        ) {
          tx.update(entry.ref, {
            kitchenStatus: 'served',
            updatedAt: getServerTimestampSentinel(),
          });
        }
      });

      // Ensure kitchen sees the cancellation on KDS if table had active items
      if (freshServerItems.length > 0) {
        const cancelItems = freshServerItems.slice(0, BLUEPRINT_LIMITS.SALE_ITEMS_MAX);
        const cancelCount = cancelItems.reduce((acc, i) => acc + i.quantity, 0);
        const revKotRef = getDocRef(firestore, 'stores', input.storeId, 'kotQueue', revKotId);
        tx.set(revKotRef, {
          ownerId: input.ownerId,
          storeId: input.storeId,
          ticketNumber: revTicketNumber,
          ...(preservedToken ? { tokenNumber: preservedToken } : {}),
          tableNumber,
          orderType: 'dine_in',
          ticketKind: 'revised',
          items: cancelItems,
          itemCount: cancelCount,
          changeNotes,
          customerName: cleanGuest,
          employeeId: finalEmpId,
          employeeName: finalEmpName,
          source: input.source,
          status: input.source === 'waiter_mobile' ? 'pending' : 'printed',
          kitchenStatus: 'preparing',
          createdAt: getServerTimestampSentinel(),
          updatedAt: getServerTimestampSentinel(),
        });
      }
    } else {
      const sanitizedCount = sanitizedNextItems.reduce((acc, i) => acc + i.quantity, 0);
      const nextSubtotal = Number(
        sanitizedNextItems.reduce((acc, i) => acc + i.lineTotal, 0).toFixed(2)
      );
      const nextCost = Number(
        sanitizedNextItems.reduce((acc, i) => acc + i.costPrice * i.quantity, 0).toFixed(2)
      );

      const tableUpdate: Record<string, unknown> = {
        items: sanitizedNextItems,
        itemCount: sanitizedCount,
        subtotal: nextSubtotal,
        totalCost: nextCost,
        customerName: cleanGuest,
        employeeId: finalEmpId,
        employeeName: finalEmpName,
        version: nextVersion,
        updatedAt: getServerTimestampSentinel(),
      };
      if (typeof tableData.tokenNumber !== 'number' && preservedToken) {
        tableUpdate.tokenNumber = preservedToken;
      }
      tx.update(tableRef, tableUpdate);

      // Requirement: Regardless of printRevisedKot true/false, create kotQueue revision entry for kitchen visibility whenever items changed
      if (hasItemChanges) {
        const revKotRef = getDocRef(firestore, 'stores', input.storeId, 'kotQueue', revKotId);
        tx.set(revKotRef, {
          ownerId: input.ownerId,
          storeId: input.storeId,
          ticketNumber: revTicketNumber,
          ...(preservedToken ? { tokenNumber: preservedToken } : {}),
          tableNumber,
          orderType: 'dine_in',
          ticketKind: 'revised',
          items: sanitizedNextItems,
          itemCount: sanitizedCount,
          changeNotes,
          customerName: cleanGuest,
          employeeId: finalEmpId,
          employeeName: finalEmpName,
          source: input.source,
          // Counter edits avoid unwanted auto-print when printRevisedKot=false, while remaining visible in KDS (kitchenStatus='preparing')
          status: input.source === 'waiter_mobile' ? 'pending' : 'printed',
          kitchenStatus: 'preparing',
          createdAt: getServerTimestampSentinel(),
          updatedAt: getServerTimestampSentinel(),
        });
      }
    }

    return {
      tableId: input.tableId,
      tableNumber,
      isCancelled: isCancelling,
      hasItemChanges,
      tokenNumber: preservedToken,
      revKotId: hasItemChanges ? revKotId : '',
      revTicketNumber: hasItemChanges ? revTicketNumber : '',
      changeNotes,
      finalItems: sanitizedNextItems,
      queuedOffline: false,
    };
  });
}

export async function editTableOrderTx(
  input: EditTableOrderInput
): Promise<EditTableOrderResult> {
  const revKotId = input.revKotId || generateSafeId('kot');
  const sanitizedNextItems = sanitizeTableSaleItems(input.nextItems, false);
  const tableNumber = input.tableNumber.trim().slice(0, BLUEPRINT_LIMITS.TABLE_MAX);

  if (!isTableTxOnline()) {
    const { db: _omitDb, ...serializable } = input;
    await enqueueOfflineTableOp('edit_table', input.storeId, {
      ...serializable,
      revKotId,
    });
    return {
      tableId: input.tableId,
      tableNumber,
      isCancelled: sanitizedNextItems.length === 0,
      hasItemChanges: true,
      tokenNumber: input.legacyTokenHint,
      revKotId,
      revTicketNumber: `KOT-REV-T${tableNumber}-${String(Date.now()).slice(-4)}`,
      changeNotes: [],
      finalItems: sanitizedNextItems,
      queuedOffline: true,
      warning:
        'Offline mode: table edit saved in local queue and will sync automatically when internet returns.',
    };
  }

  try {
    return await runEditTableOrderOnline({ ...input, revKotId });
  } catch (err) {
    if (isNetworkUnavailableError(err)) {
      const { db: _omitDb, ...serializable } = input;
      await enqueueOfflineTableOp('edit_table', input.storeId, {
        ...serializable,
        revKotId,
      });
      return {
        tableId: input.tableId,
        tableNumber,
        isCancelled: sanitizedNextItems.length === 0,
        hasItemChanges: true,
        tokenNumber: input.legacyTokenHint,
        revKotId,
        revTicketNumber: `KOT-REV-T${tableNumber}-${String(Date.now()).slice(-4)}`,
        changeNotes: [],
        finalItems: sanitizedNextItems,
        queuedOffline: true,
        warning:
          'Connection unavailable: table edit saved in local queue and will sync when internet returns.',
      };
    }
    throw err;
  }
}

// ── 4. Transactional Table Transfer / Merge ──────────────────────────────────

export interface TransferOrMergeTableInput {
  storeId: string;
  ownerId: string;
  sourceTableId: string;
  sourceTableNumber: string;
  targetTableNumber: string;
  expectMerge: boolean;
  fallbackEmployeeId: string;
  fallbackEmployeeName: string;
  source: 'counter' | 'waiter_mobile';
  notifyKot: boolean;
  activeSourceKotIds: string[];
  legacyTokenHint?: number;
  shiftKotId?: string;
  db?: Firestore;
}

export interface TransferOrMergeTableResult {
  sourceTableNumber: string;
  targetTableNumber: string;
  targetTableId: string;
  isMerge: boolean;
  tokenNumber?: number;
  finalItems: SaleItem[];
  finalItemCount: number;
  finalSubtotal: number;
  combinedCustomerName: string;
  finalEmployeeId: string;
  finalEmployeeName: string;
  shiftKotId: string;
  shiftTicketNumber: string;
  shiftChangeNotes: string[];
  queuedOffline: boolean;
  warning?: string;
}

async function runTransferOrMergeTableOnline(
  input: TransferOrMergeTableInput
): Promise<TransferOrMergeTableResult> {
  const firestore = input.db ?? defaultDb;
  const sourceTableNumber = input.sourceTableNumber.trim().slice(0, BLUEPRINT_LIMITS.TABLE_MAX);
  const targetTableNumber = input.targetTableNumber.trim().slice(0, BLUEPRINT_LIMITS.TABLE_MAX);

  if (!targetTableNumber || targetTableNumber === sourceTableNumber) {
    throw new TableTransactionError('INVALID_INPUT', 'Please select a different target table.');
  }

  const targetTableId = buildTableDocId(targetTableNumber);
  const shiftKotId = input.shiftKotId || (input.notifyKot ? generateSafeId('kot') : '');
  const candidateKotIds = Array.from(new Set(input.activeSourceKotIds));

  const runTx = getTxRunner();
  return runTx(firestore, async (tx) => {
    // ── PHASE 1: ALL READS FIRST ────────────────────────────────────────────
    const sourceRef = getDocRef(firestore, 'stores', input.storeId, 'tables', input.sourceTableId);
    const targetRef = getDocRef(firestore, 'stores', input.storeId, 'tables', targetTableId);

    const [sourceSnap, targetSnap, ...kotSnaps] = await Promise.all([
      tx.get(sourceRef),
      tx.get(targetRef),
      ...candidateKotIds.map((kid) =>
        tx.get(getDocRef(firestore, 'stores', input.storeId, 'kotQueue', kid))
      ),
    ]);

    // ── PHASE 2: VALIDATION & COMPUTATION ───────────────────────────────────
    if (!sourceSnap.exists()) {
      throw new TableTransactionError(
        'SOURCE_TABLE_MISSING',
        `Table ${sourceTableNumber} is no longer occupied (already shifted or settled).`
      );
    }

    const targetExists = targetSnap.exists();
    if (input.expectMerge && !targetExists) {
      throw new TableTransactionError(
        'TARGET_TABLE_SETTLED',
        `Target Table ${targetTableNumber} was already settled/closed. Re-open Shift / Merge to shift to Table ${targetTableNumber} instead.`
      );
    }
    if (!input.expectMerge && targetExists) {
      throw new TableTransactionError(
        'TARGET_TABLE_OCCUPIED',
        `Target Table ${targetTableNumber} was just booked on another terminal. Re-open Shift / Merge to merge bills.`
      );
    }

    const sourceData = sourceSnap.data() ?? {};
    const targetData = targetExists ? targetSnap.data() ?? {} : {};

    const freshSourceItems = Array.isArray(sourceData.items)
      ? sanitizeTableSaleItems(sourceData.items as SaleItem[], false)
      : [];
    const freshTargetItems =
      targetExists && Array.isArray(targetData.items)
        ? sanitizeTableSaleItems(targetData.items as SaleItem[], false)
        : [];

    const finalItems = targetExists
      ? mergeSaleItems(freshTargetItems, freshSourceItems)
      : freshSourceItems;

    if (finalItems.length > BLUEPRINT_LIMITS.SALE_ITEMS_MAX) {
      throw new TableTransactionError(
        'TOO_MANY_ITEMS',
        `Merged bill exceeds maximum ${BLUEPRINT_LIMITS.SALE_ITEMS_MAX} distinct line items.`
      );
    }

    const finalCount = finalItems.reduce((acc, i) => acc + i.quantity, 0);
    const finalSubtotal = Number(finalItems.reduce((acc, i) => acc + i.lineTotal, 0).toFixed(2));
    const finalCost = Number(
      finalItems.reduce((acc, i) => acc + i.costPrice * i.quantity, 0).toFixed(2)
    );

    const guestParts = [
      typeof targetData.customerName === 'string' ? targetData.customerName.trim() : '',
      typeof sourceData.customerName === 'string' ? sourceData.customerName.trim() : '',
    ].filter((v): v is string => !!v);

    const combinedCustomerName = Array.from(new Set(guestParts))
      .join(' & ')
      .slice(0, BLUEPRINT_LIMITS.CUSTOMER_NAME_MAX);

    const finalEmpId = String(
      targetData.employeeId || sourceData.employeeId || input.fallbackEmployeeId || ''
    ).slice(0, 128);
    const finalEmpName = String(
      targetData.employeeName || sourceData.employeeName || input.fallbackEmployeeName || ''
    ).slice(0, BLUEPRINT_LIMITS.EMPLOYEE_NAME_MAX);

    const targetToken =
      targetExists && typeof targetData.tokenNumber === 'number' && targetData.tokenNumber >= 1
        ? clampToken(targetData.tokenNumber)
        : undefined;
    const sourceToken =
      typeof sourceData.tokenNumber === 'number' && sourceData.tokenNumber >= 1
        ? clampToken(sourceData.tokenNumber)
        : undefined;
    const legacyHint =
      typeof input.legacyTokenHint === 'number' && input.legacyTokenHint >= 1
        ? clampToken(input.legacyTokenHint)
        : undefined;
    const preservedToken = targetToken ?? sourceToken ?? legacyHint;

    const nextVersion = targetExists
      ? (typeof targetData.version === 'number' && Number.isFinite(targetData.version)
          ? Math.floor(targetData.version)
          : 1) + 1
      : (typeof sourceData.version === 'number' && Number.isFinite(sourceData.version)
          ? Math.floor(sourceData.version)
          : 1) + 1;

    const shiftChangeNotes = [
      targetExists
        ? `MERGED: Table ${sourceTableNumber} + Table ${targetTableNumber} → Table ${targetTableNumber}`
        : `SHIFTED: Table ${sourceTableNumber} → Table ${targetTableNumber}`,
    ];
    const shiftTicketNumber = `${targetExists ? 'KOT-MRG' : 'KOT-SHF'}-T${targetTableNumber}-${String(
      Date.now()
    ).slice(-4)}`;

    // ── PHASE 3: ATOMIC WRITES ──────────────────────────────────────────────
    if (targetExists) {
      const targetUpdate: Record<string, unknown> = {
        items: finalItems,
        itemCount: finalCount,
        subtotal: finalSubtotal,
        totalCost: finalCost,
        customerName: combinedCustomerName,
        employeeId: finalEmpId,
        employeeName: finalEmpName,
        version: nextVersion,
        updatedAt: getServerTimestampSentinel(),
      };
      if (typeof targetData.tokenNumber !== 'number' && preservedToken) {
        targetUpdate.tokenNumber = preservedToken;
      }
      tx.update(targetRef, targetUpdate);
    } else {
      tx.set(targetRef, {
        ownerId: input.ownerId,
        storeId: input.storeId,
        tableNumber: targetTableNumber,
        status: 'occupied',
        items: finalItems,
        itemCount: finalCount,
        subtotal: finalSubtotal,
        totalCost: finalCost,
        customerName: combinedCustomerName,
        employeeId: finalEmpId,
        employeeName: finalEmpName,
        ...(preservedToken ? { tokenNumber: preservedToken } : {}),
        version: nextVersion,
        createdAt: getServerTimestampSentinel(),
        updatedAt: getServerTimestampSentinel(),
      });
    }

    tx.delete(sourceRef);

    candidateKotIds.forEach((kid, idx) => {
      const kSnap = kotSnaps[idx];
      if (!kSnap || !kSnap.exists()) return;
      const kData = kSnap.data() ?? {};
      if (
        kData.tableNumber === sourceTableNumber &&
        kData.ticketKind !== 'reprint' &&
        kData.kitchenStatus !== 'served'
      ) {
        tx.update(getDocRef(firestore, 'stores', input.storeId, 'kotQueue', kid), {
          tableNumber: targetTableNumber,
          updatedAt: getServerTimestampSentinel(),
        });
      }
    });

    if (input.notifyKot && shiftKotId) {
      tx.set(getDocRef(firestore, 'stores', input.storeId, 'kotQueue', shiftKotId), {
        ownerId: input.ownerId,
        storeId: input.storeId,
        ticketNumber: shiftTicketNumber,
        ...(preservedToken ? { tokenNumber: preservedToken } : {}),
        tableNumber: targetTableNumber,
        orderType: 'dine_in',
        ticketKind: 'revised',
        items: finalItems,
        itemCount: finalCount,
        changeNotes: shiftChangeNotes,
        customerName: combinedCustomerName,
        employeeId: finalEmpId,
        employeeName: finalEmpName,
        source: input.source,
        status: input.source === 'waiter_mobile' ? 'pending' : 'printed',
        kitchenStatus: 'preparing',
        createdAt: getServerTimestampSentinel(),
        updatedAt: getServerTimestampSentinel(),
      });
    }

    return {
      sourceTableNumber,
      targetTableNumber,
      targetTableId,
      isMerge: targetExists,
      tokenNumber: preservedToken,
      finalItems,
      finalItemCount: finalCount,
      finalSubtotal,
      combinedCustomerName,
      finalEmployeeId: finalEmpId,
      finalEmployeeName: finalEmpName,
      shiftKotId: input.notifyKot ? shiftKotId : '',
      shiftTicketNumber,
      shiftChangeNotes,
      queuedOffline: false,
    };
  });
}

export async function transferOrMergeTableTx(
  input: TransferOrMergeTableInput
): Promise<TransferOrMergeTableResult> {
  const shiftKotId = input.shiftKotId || (input.notifyKot ? generateSafeId('kot') : '');
  const targetTableNumber = input.targetTableNumber.trim().slice(0, BLUEPRINT_LIMITS.TABLE_MAX);
  const targetTableId = buildTableDocId(targetTableNumber);

  if (!isTableTxOnline()) {
    const { db: _omitDb, ...serializable } = input;
    await enqueueOfflineTableOp('transfer_merge', input.storeId, {
      ...serializable,
      shiftKotId,
    });
    return {
      sourceTableNumber: input.sourceTableNumber,
      targetTableNumber,
      targetTableId,
      isMerge: input.expectMerge,
      tokenNumber: input.legacyTokenHint,
      finalItems: [],
      finalItemCount: 0,
      finalSubtotal: 0,
      combinedCustomerName: '',
      finalEmployeeId: input.fallbackEmployeeId,
      finalEmployeeName: input.fallbackEmployeeName,
      shiftKotId,
      shiftTicketNumber: `${input.expectMerge ? 'KOT-MRG' : 'KOT-SHF'}-T${targetTableNumber}-${String(
        Date.now()
      ).slice(-4)}`,
      shiftChangeNotes: [
        input.expectMerge
          ? `MERGED: Table ${input.sourceTableNumber} + Table ${targetTableNumber} → Table ${targetTableNumber}`
          : `SHIFTED: Table ${input.sourceTableNumber} → Table ${targetTableNumber}`,
      ],
      queuedOffline: true,
      warning:
        'Offline mode: table shift/merge saved in local queue and will sync when internet returns.',
    };
  }

  try {
    return await runTransferOrMergeTableOnline({ ...input, shiftKotId });
  } catch (err) {
    if (isNetworkUnavailableError(err)) {
      const { db: _omitDb, ...serializable } = input;
      await enqueueOfflineTableOp('transfer_merge', input.storeId, {
        ...serializable,
        shiftKotId,
      });
      return {
        sourceTableNumber: input.sourceTableNumber,
        targetTableNumber,
        targetTableId,
        isMerge: input.expectMerge,
        tokenNumber: input.legacyTokenHint,
        finalItems: [],
        finalItemCount: 0,
        finalSubtotal: 0,
        combinedCustomerName: '',
        finalEmployeeId: input.fallbackEmployeeId,
        finalEmployeeName: input.fallbackEmployeeName,
        shiftKotId,
        shiftTicketNumber: `${input.expectMerge ? 'KOT-MRG' : 'KOT-SHF'}-T${targetTableNumber}-${String(
          Date.now()
        ).slice(-4)}`,
        shiftChangeNotes: [
          input.expectMerge
            ? `MERGED: Table ${input.sourceTableNumber} + Table ${targetTableNumber} → Table ${targetTableNumber}`
            : `SHIFTED: Table ${input.sourceTableNumber} → Table ${targetTableNumber}`,
        ],
        queuedOffline: true,
        warning:
          'Connection unavailable: table shift/merge saved in local queue and will sync when online.',
      };
    }
    throw err;
  }
}

// ── Offline Table Queue Replay & Sync Lifecycle ──────────────────────────────

function isTerminalQueueConflict(err: unknown): boolean {
  if (err instanceof TableTransactionError) {
    return (
      err.code === 'TABLE_ALREADY_SETTLED' ||
      err.code === 'TABLE_ALREADY_BOOKED' ||
      err.code === 'SOURCE_TABLE_MISSING' ||
      err.code === 'TARGET_TABLE_SETTLED' ||
      err.code === 'TARGET_TABLE_OCCUPIED' ||
      err.code === 'INSUFFICIENT_STOCK' ||
      err.code === 'PRODUCT_NOT_FOUND' ||
      err.code === 'TOO_MANY_ITEMS' ||
      err.code === 'TOKEN_LIMIT_REACHED' ||
      err.code === 'INVALID_INPUT'
    );
  }
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code ?? '').toLowerCase()
      : '';
  return code === 'permission-denied' || code.endsWith('/permission-denied');
}

export async function flushOfflineTableQueue(firestore: Firestore = defaultDb): Promise<void> {
  if (inFlightTableFlush) return inFlightTableFlush;

  inFlightTableFlush = (async () => {
    if (!isTableTxOnline()) return;

    const all = await tableIdbGetAll();
    const pending = all
      .filter((e) => e.status === 'queued' || e.status === 'syncing')
      .sort((a, b) => a.createdAtMs - b.createdAtMs);

    if (pending.length === 0) return;

    for (const entry of pending) {
      if (!isTableTxOnline()) break;

      await tableIdbPut({
        ...entry,
        status: 'syncing',
        lastAttemptAtMs: Date.now(),
      });
      await emitTableOutboxUpdate();

      try {
        if (entry.kind === 'book_or_addon') {
          await runBookOrAddOnTableOnline({
            ...(entry.payload as BookOrAddOnTableInput),
            db: firestore,
          });
        } else if (entry.kind === 'edit_table') {
          await runEditTableOrderOnline({
            ...(entry.payload as EditTableOrderInput),
            db: firestore,
          });
        } else if (entry.kind === 'transfer_merge') {
          await runTransferOrMergeTableOnline({
            ...(entry.payload as TransferOrMergeTableInput),
            db: firestore,
          });
        } else if (entry.kind === 'takeaway_kot') {
          await runTakeawayDeliveryKotOnline({
            ...(entry.payload as SendTakeawayDeliveryKotInput),
            db: firestore,
          });
        }

        await tableIdbDelete(entry.id);
        await emitTableOutboxUpdate();
      } catch (err) {
        if (isTerminalQueueConflict(err)) {
          await tableIdbPut({
            ...entry,
            status: 'conflict',
            conflictReason:
              err instanceof Error ? err.message : 'Server rejected offline table update.',
            retryCount: entry.retryCount + 1,
            lastAttemptAtMs: Date.now(),
          });
          await emitTableOutboxUpdate();
          continue;
        }

        await tableIdbPut({
          ...entry,
          status: 'queued',
          retryCount: entry.retryCount + 1,
          lastAttemptAtMs: Date.now(),
        });
        await emitTableOutboxUpdate();
        break;
      }
    }
  })().finally(() => {
    inFlightTableFlush = null;
  });

  return inFlightTableFlush;
}

export function initOfflineTableQueueSync(): () => void {
  activeSyncInitCount += 1;

  void tableIdbGetAll().then((entries) => {
    if (
      isTableTxOnline() &&
      entries.some((e) => e.status === 'queued' || e.status === 'syncing')
    ) {
      void flushOfflineTableQueue();
    }
  });

  if (typeof window !== 'undefined' && !cleanupBrowserSyncFns) {
    const handleOnline = () => {
      void flushOfflineTableQueue();
    };
    window.addEventListener('online', handleOnline);
    const intervalId = window.setInterval(() => {
      if (!isTableTxOnline()) return;
      void tableIdbGetAll().then((entries) => {
        if (entries.some((e) => e.status === 'queued' || e.status === 'syncing')) {
          void flushOfflineTableQueue();
        }
      });
    }, REPLAY_INTERVAL_MS);

    cleanupBrowserSyncFns = () => {
      window.removeEventListener('online', handleOnline);
      window.clearInterval(intervalId);
      cleanupBrowserSyncFns = null;
    };
  }

  return () => {
    activeSyncInitCount = Math.max(0, activeSyncInitCount - 1);
    if (activeSyncInitCount === 0 && cleanupBrowserSyncFns) {
      cleanupBrowserSyncFns();
    }
  };
}

// ── Test Configuration Utilities ─────────────────────────────────────────────

export function configureTableTransactionsForTests(opts: {
  onlineChecker?: (() => boolean) | null;
  userIdProvider?: (() => string | null) | null;
  txRunner?: TxRunnerFn | null;
  docRefFactory?: DocRefFactoryFn | null;
  incrementFn?: ((n: number) => unknown) | null;
  serverTimestampFn?: (() => unknown) | null;
  disableIndexedDb?: boolean;
}) {
  customOnlineChecker = opts.onlineChecker ?? null;
  customUserIdProvider = opts.userIdProvider ?? null;
  customTxRunner = opts.txRunner ?? null;
  customDocRefFactory = opts.docRefFactory ?? null;
  customIncrementFn = opts.incrementFn ?? null;
  customServerTimestampFn = opts.serverTimestampFn ?? null;
  disableIndexedDbForTests = Boolean(opts.disableIndexedDb);
}

export async function resetTableTransactionsForTests(): Promise<void> {
  memoryTableOutbox.clear();
  tableOutboxListeners.clear();
  inFlightTableFlush = null;
  activeSyncInitCount = 0;
  if (cleanupBrowserSyncFns) cleanupBrowserSyncFns();
}
