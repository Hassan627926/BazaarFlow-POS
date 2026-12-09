import { auth, reportOutboxCounts } from '../firebase';
import type { Sale } from '../types';
import {
  ApiHttpError,
  completeSaleOnServer,
  type SaleCompleteRequestPayload,
  type SaleCompleteResponse,
} from './apiClient';

const DB_NAME = 'bazaarflow_outbox_v1';
const DB_VERSION = 1;
const STORE_NAME = 'pendingSales';
const DEFAULT_TIMEOUT_MS = 6000;
const REPLAY_INTERVAL_MS = 20_000;

export type OutboxEntryStatus = 'queued' | 'syncing' | 'conflict';

export interface OfflineOutboxSaleEntry {
  clientSaleId: string;
  storeId: string;
  userId: string;
  payload: SaleCompleteRequestPayload;
  localSalePreview: Sale;
  status: OutboxEntryStatus;
  conflictStatus?: number;
  conflictCode?: string;
  conflictReason?: string;
  retryCount: number;
  createdAtMs: number;
  lastAttemptAtMs?: number;
}

export type OutboxTransportFn = (
  payload: SaleCompleteRequestPayload,
  options?: { timeoutMs?: number }
) => Promise<SaleCompleteResponse>;

export type OutboxSyncedListener = (entry: OfflineOutboxSaleEntry, serverSale: Sale) => void;

let customTransport: OutboxTransportFn | null = null;
let customUserIdProvider: (() => string | null) | null = null;
let customOnlineChecker: (() => boolean) | null = null;
let disableIndexedDbForTests = false;

const memoryFallbackStore = new Map<string, OfflineOutboxSaleEntry>();
const listeners = new Set<(entries: OfflineOutboxSaleEntry[]) => void>();
const syncedListeners = new Set<OutboxSyncedListener>();
let inFlightFlush: Promise<void> | null = null;
let dbPromise: Promise<IDBDatabase> | null = null;

function isNavigatorOnline(): boolean {
  if (customOnlineChecker) return customOnlineChecker();
  if (typeof navigator === 'undefined') return true;
  return navigator.onLine !== false;
}

function getCurrentUid(): string | null {
  if (customUserIdProvider) return customUserIdProvider();
  return auth.currentUser?.uid ?? null;
}

function getTransport(): OutboxTransportFn {
  return customTransport ?? completeSaleOnServer;
}

function hasIndexedDb(): boolean {
  if (disableIndexedDbForTests) return false;
  return typeof indexedDB !== 'undefined' && indexedDB !== null;
}

function openOutboxDb(): Promise<IDBDatabase> {
  if (!hasIndexedDb()) {
    return Promise.reject(new Error('IndexedDB is unavailable.'));
  }
  if (dbPromise) return dbPromise;

  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'clientSaleId' });
          store.createIndex('storeId', 'storeId', { unique: false });
          store.createIndex('status', 'status', { unique: false });
          store.createIndex('createdAtMs', 'createdAtMs', { unique: false });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onclose = () => {
          dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        dbPromise = null;
        reject(req.error ?? new Error('Failed to open outbox IndexedDB.'));
      };
      req.onblocked = () => {
        dbPromise = null;
        reject(new Error('Outbox IndexedDB upgrade blocked.'));
      };
    } catch (err) {
      dbPromise = null;
      reject(err);
    }
  });

  return dbPromise;
}

async function idbGetAll(): Promise<OfflineOutboxSaleEntry[]> {
  if (!hasIndexedDb()) {
    return Array.from(memoryFallbackStore.values()).sort((a, b) => a.createdAtMs - b.createdAtMs);
  }
  try {
    const db = await openOutboxDb();
    return await new Promise<OfflineOutboxSaleEntry[]>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => {
        const rows = Array.isArray(req.result) ? (req.result as OfflineOutboxSaleEntry[]) : [];
        rows.sort((a, b) => a.createdAtMs - b.createdAtMs);
        resolve(rows);
      };
      req.onerror = () => reject(req.error ?? new Error('Failed to read outbox items.'));
    });
  } catch {
    return Array.from(memoryFallbackStore.values()).sort((a, b) => a.createdAtMs - b.createdAtMs);
  }
}

async function idbPut(entry: OfflineOutboxSaleEntry): Promise<void> {
  memoryFallbackStore.set(entry.clientSaleId, entry);
  if (!hasIndexedDb()) return;
  try {
    const db = await openOutboxDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.put(entry);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error ?? new Error('Failed to write outbox item.'));
    });
  } catch {
    // Kept in memoryFallbackStore as safety net if IDB throws in restricted mode
  }
}

async function idbDelete(clientSaleId: string): Promise<void> {
  memoryFallbackStore.delete(clientSaleId);
  if (!hasIndexedDb()) return;
  try {
    const db = await openOutboxDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.delete(clientSaleId);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error ?? new Error('Failed to delete outbox item.'));
    });
  } catch {
    // Ignore IDB delete errors after memory fallback cleanup
  }
}

async function emitOutboxUpdate(): Promise<OfflineOutboxSaleEntry[]> {
  const all = await idbGetAll();
  const queued = all.filter((e) => e.status === 'queued' || e.status === 'syncing').length;
  const conflicts = all.filter((e) => e.status === 'conflict').length;
  reportOutboxCounts(queued, conflicts);
  listeners.forEach((listener) => {
    try {
      listener(all);
    } catch {
      // Ignore subscriber errors
    }
  });
  return all;
}

export async function getOutboxItems(storeId?: string): Promise<OfflineOutboxSaleEntry[]> {
  const all = await idbGetAll();
  if (!storeId) return all;
  return all.filter((e) => e.storeId === storeId);
}

export function subscribeOutbox(
  listener: (entries: OfflineOutboxSaleEntry[]) => void
): () => void {
  listeners.add(listener);
  void idbGetAll().then((entries) => {
    if (listeners.has(listener)) {
      try {
        listener(entries);
      } catch {
        // Ignore subscriber errors
      }
    }
  });
  return () => {
    listeners.delete(listener);
  };
}

export function subscribeOutboxSynced(listener: OutboxSyncedListener): () => void {
  syncedListeners.add(listener);
  return () => {
    syncedListeners.delete(listener);
  };
}

/**
 * HTTP 400 / 402 / 403 / 409 are terminal/business errors that should NOT silently enqueue
 * during live online checkout and should mark an outbox replay item as 'conflict' instead of looping.
 */
export function isTerminalServerRejection(err: unknown): err is ApiHttpError {
  if (!(err instanceof ApiHttpError)) return false;
  return err.status === 400 || err.status === 402 || err.status === 403 || err.status === 409;
}

function normalizeServerSaleResponse(
  rawSale: SaleCompleteResponse['sale'],
  fallbackPreview: Sale
): Sale {
  return {
    ...fallbackPreview,
    ...rawSale,
    createdAt: fallbackPreview.createdAt ?? null,
    updatedAt: fallbackPreview.updatedAt ?? null,
  };
}

export interface SubmitSaleResult {
  queuedOffline: boolean;
  idempotentReplay: boolean;
  sale: Sale;
}

/**
 * Attempts authoritative server settlement via POST /api/sales/complete (6s timeout).
 * - If offline, timed out, or network/5xx failure: enqueues into durable IndexedDB outbox
 *   and returns provisional offline sale so POS billing & thermal receipts never hang.
 * - If online server rejects with 400 / 402 / 403 / 409 (e.g. insufficient stock, permission denied),
 *   rethrows immediately so the cashier can fix the bill before finalizing.
 */
export async function submitSaleWithOutboxFallback(params: {
  payload: SaleCompleteRequestPayload;
  localSalePreview: Sale;
  timeoutMs?: number;
}): Promise<SubmitSaleResult> {
  const { payload, localSalePreview, timeoutMs = DEFAULT_TIMEOUT_MS } = params;
  const uid = getCurrentUid() || 'anonymous';
  const transport = getTransport();

  if (!isNavigatorOnline()) {
    const offlinePreview: Sale = {
      ...localSalePreview,
      clientSaleId: payload.clientSaleId,
      syncSource: 'offline_outbox',
    };
    const entry: OfflineOutboxSaleEntry = {
      clientSaleId: payload.clientSaleId,
      storeId: payload.storeId,
      userId: uid,
      payload: { ...payload, syncSource: 'offline_outbox' },
      localSalePreview: offlinePreview,
      status: 'queued',
      retryCount: 0,
      createdAtMs: Date.now(),
    };
    await idbPut(entry);
    await emitOutboxUpdate();
    return {
      queuedOffline: true,
      idempotentReplay: false,
      sale: offlinePreview,
    };
  }

  try {
    const res = await transport(
      { ...payload, syncSource: 'server' },
      { timeoutMs }
    );
    const serverSale = normalizeServerSaleResponse(res.sale, {
      ...localSalePreview,
      clientSaleId: payload.clientSaleId,
      syncSource: 'server',
    });
    return {
      queuedOffline: false,
      idempotentReplay: Boolean(res.idempotentReplay),
      sale: serverSale,
    };
  } catch (err) {
    if (isTerminalServerRejection(err)) {
      throw err;
    }

    // Network error, Abort/Timeout after 6s, or transient 5xx/401/429 -> durable IndexedDB outbox
    const offlinePreview: Sale = {
      ...localSalePreview,
      clientSaleId: payload.clientSaleId,
      syncSource: 'offline_outbox',
    };
    const entry: OfflineOutboxSaleEntry = {
      clientSaleId: payload.clientSaleId,
      storeId: payload.storeId,
      userId: uid,
      payload: { ...payload, syncSource: 'offline_outbox' },
      localSalePreview: offlinePreview,
      status: 'queued',
      retryCount: 0,
      createdAtMs: Date.now(),
    };
    await idbPut(entry);
    await emitOutboxUpdate();
    return {
      queuedOffline: true,
      idempotentReplay: false,
      sale: offlinePreview,
    };
  }
}

/**
 * Replays queued outbox bills in strict FIFO order using clientSaleId idempotency.
 */
export async function flushOfflineOutbox(): Promise<void> {
  if (inFlightFlush) {
    return inFlightFlush;
  }

  inFlightFlush = (async () => {
    if (!isNavigatorOnline()) return;
    const currentUid = getCurrentUid();
    if (!currentUid) return;

    const all = await idbGetAll();
    const queue = all
      .filter(
        (e) =>
          (e.status === 'queued' || e.status === 'syncing') &&
          (e.userId === currentUid || e.userId === 'anonymous')
      )
      .sort((a, b) => a.createdAtMs - b.createdAtMs);

    if (queue.length === 0) {
      await emitOutboxUpdate();
      return;
    }

    const transport = getTransport();

    for (const item of queue) {
      if (!isNavigatorOnline()) break;

      const syncingItem: OfflineOutboxSaleEntry = {
        ...item,
        status: 'syncing',
        lastAttemptAtMs: Date.now(),
      };
      await idbPut(syncingItem);
      await emitOutboxUpdate();

      try {
        const res = await transport(
          { ...item.payload, syncSource: 'offline_outbox' },
          { timeoutMs: DEFAULT_TIMEOUT_MS }
        );
        const serverSale = normalizeServerSaleResponse(res.sale, item.localSalePreview);
        await idbDelete(item.clientSaleId);
        await emitOutboxUpdate();
        syncedListeners.forEach((listener) => {
          try {
            listener(item, serverSale);
          } catch {
            // Ignore listener errors
          }
        });
      } catch (err) {
        if (isTerminalServerRejection(err)) {
          const conflictItem: OfflineOutboxSaleEntry = {
            ...item,
            status: 'conflict',
            conflictStatus: err.status,
            conflictCode: err.code || 'SYNC_CONFLICT',
            conflictReason: err.message || 'Server rejected offline bill.',
            retryCount: item.retryCount + 1,
            lastAttemptAtMs: Date.now(),
          };
          await idbPut(conflictItem);
          await emitOutboxUpdate();
          continue;
        }

        // Transient network / 5xx / timeout -> revert to queued and pause FIFO flush until next attempt
        const revertedItem: OfflineOutboxSaleEntry = {
          ...item,
          status: 'queued',
          retryCount: item.retryCount + 1,
          lastAttemptAtMs: Date.now(),
        };
        await idbPut(revertedItem);
        await emitOutboxUpdate();
        break;
      }
    }
  })().finally(() => {
    inFlightFlush = null;
  });

  return inFlightFlush;
}

export async function retryConflictItem(clientSaleId: string): Promise<void> {
  const all = await idbGetAll();
  const target = all.find((e) => e.clientSaleId === clientSaleId);
  if (!target) return;
  await idbPut({
    ...target,
    status: 'queued',
    conflictReason: undefined,
    conflictCode: undefined,
    conflictStatus: undefined,
  });
  await emitOutboxUpdate();
  await flushOfflineOutbox();
}

export async function reconcileConflictItem(
  clientSaleId: string,
  options?: { skipTableCheck?: boolean }
): Promise<void> {
  const all = await idbGetAll();
  const target = all.find((e) => e.clientSaleId === clientSaleId);
  if (!target) return;
  await idbPut({
    ...target,
    payload: {
      ...target.payload,
      ...(options?.skipTableCheck ? { skipTableCheck: true } : {}),
    },
    status: 'queued',
    conflictReason: undefined,
    conflictCode: undefined,
    conflictStatus: undefined,
  });
  await emitOutboxUpdate();
  await flushOfflineOutbox();
}

export async function discardConflictItem(clientSaleId: string): Promise<void> {
  await idbDelete(clientSaleId);
  await emitOutboxUpdate();
}

/**
 * Starts automatic outbox replay on boot, online reconnect, and every 20s when items are queued.
 */
export function initOfflineOutboxSync(): () => void {
  void emitOutboxUpdate().then((entries) => {
    if (isNavigatorOnline() && entries.some((e) => e.status === 'queued' || e.status === 'syncing')) {
      void flushOfflineOutbox();
    }
  });

  if (typeof window === 'undefined') {
    return () => {};
  }

  const handleOnline = () => {
    void flushOfflineOutbox();
  };

  window.addEventListener('online', handleOnline);

  const intervalId = window.setInterval(() => {
    if (!isNavigatorOnline()) return;
    void idbGetAll().then((entries) => {
      if (entries.some((e) => e.status === 'queued' || e.status === 'syncing')) {
        void flushOfflineOutbox();
      }
    });
  }, REPLAY_INTERVAL_MS);

  return () => {
    window.removeEventListener('online', handleOnline);
    window.clearInterval(intervalId);
  };
}

// ── Test Utilities ───────────────────────────────────────────────────────────
export function configureOutboxForTests(opts: {
  transport?: OutboxTransportFn | null;
  userIdProvider?: (() => string | null) | null;
  onlineChecker?: (() => boolean) | null;
  disableIndexedDb?: boolean;
}) {
  customTransport = opts.transport ?? null;
  customUserIdProvider = opts.userIdProvider ?? null;
  customOnlineChecker = opts.onlineChecker ?? null;
  disableIndexedDbForTests = Boolean(opts.disableIndexedDb);
}

export async function resetOutboxForTests(): Promise<void> {
  memoryFallbackStore.clear();
  listeners.clear();
  syncedListeners.clear();
  inFlightFlush = null;
  reportOutboxCounts(0, 0);
}
