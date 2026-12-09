import { deleteApp, initializeApp } from 'firebase/app';
import {
  createUserWithEmailAndPassword,
  getAuth,
  GoogleAuthProvider,
  inMemoryPersistence,
  setPersistence,
  signOut,
  updateProfile,
} from 'firebase/auth';
import {
  doc,
  enableNetwork,
  type Firestore,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  onSnapshotsInSync,
  persistentLocalCache,
  persistentMultipleTabManager,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);

function createFirestoreInstance(): Firestore {
  try {
    return initializeFirestore(
      app,
      {
        localCache: persistentLocalCache({
          tabManager: persistentMultipleTabManager(),
        }),
        experimentalAutoDetectLongPolling: true,
      },
      firebaseConfig.firestoreDatabaseId
    );
  } catch {
    return getFirestore(app, firebaseConfig.firestoreDatabaseId);
  }
}

export const db: Firestore = createFirestoreInstance();
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export interface OfflineSyncState {
  pendingCount: number;
  outboxQueuedCount: number;
  outboxConflictCount: number;
  isDegradedOffline: boolean;
  lastSyncError: string | null;
}

export interface OfflineCommitResult {
  queuedOffline: boolean;
}

const pendingWritesByCollection = new Map<string, number>();
let inFlightOfflineCommits = 0;
let outboxQueuedCount = 0;
let outboxConflictCount = 0;
let degradedOffline = false;
let lastSyncError: string | null = null;
const syncListeners = new Set<(state: OfflineSyncState) => void>();

function getCollectionPendingTotal(): number {
  let total = 0;
  for (const count of pendingWritesByCollection.values()) {
    total += count;
  }
  return total;
}

export function getOfflineSyncState(): OfflineSyncState {
  return {
    pendingCount: Math.max(getCollectionPendingTotal(), inFlightOfflineCommits) + outboxQueuedCount,
    outboxQueuedCount,
    outboxConflictCount,
    isDegradedOffline: degradedOffline,
    lastSyncError,
  };
}

function notifyOfflineSyncListeners() {
  const snapshot = getOfflineSyncState();
  syncListeners.forEach((listener) => {
    try {
      listener(snapshot);
    } catch {
      // Ignore listener errors
    }
  });
}

export function reportOutboxCounts(queued: number, conflicts: number) {
  const nextQueued = Math.max(0, queued);
  const nextConflicts = Math.max(0, conflicts);
  if (outboxQueuedCount === nextQueued && outboxConflictCount === nextConflicts) return;
  outboxQueuedCount = nextQueued;
  outboxConflictCount = nextConflicts;
  notifyOfflineSyncListeners();
}

export function clearOfflineSyncError() {
  if (!lastSyncError) return;
  lastSyncError = null;
  notifyOfflineSyncListeners();
}

export function markFirestoreOnline() {
  if (!degradedOffline) return;
  degradedOffline = false;
  notifyOfflineSyncListeners();
}

export function reportCollectionPendingWrites(collectionKey: string, count: number) {
  const normalized = Math.max(0, count);
  if (normalized === 0) {
    if (!pendingWritesByCollection.has(collectionKey)) return;
    pendingWritesByCollection.delete(collectionKey);
  } else {
    if (pendingWritesByCollection.get(collectionKey) === normalized) return;
    pendingWritesByCollection.set(collectionKey, normalized);
  }
  notifyOfflineSyncListeners();
}

export function subscribeOfflineSyncState(listener: (state: OfflineSyncState) => void): () => void {
  syncListeners.add(listener);
  listener(getOfflineSyncState());
  return () => {
    syncListeners.delete(listener);
  };
}

if (typeof window !== 'undefined') {
  try {
    onSnapshotsInSync(db, () => {
      if (inFlightOfflineCommits === 0 && getCollectionPendingTotal() === 0) {
        if (degradedOffline) {
          degradedOffline = false;
          notifyOfflineSyncListeners();
        }
      }
    });
  } catch {
    // Ignore if snapshots-in-sync listener cannot attach
  }

  window.addEventListener('online', () => {
    degradedOffline = false;
    lastSyncError = null;
    notifyOfflineSyncListeners();
    void enableNetwork(db).catch(() => {
      // Ignore network re-enable errors
    });
  });
}

/**
 * Runs a Firestore write/batch commit in an offline-first way:
 * - Online: waits up to `graceMs` (default 8000ms) so normal server writes complete directly and fast
 *   rejections (including Firestore security rule errors) still surface to the caller immediately.
 * - `requireServerAck`: awaits real Firestore server confirmation (for remote Counter printing).
 * - Offline (or stalled WAN during load shedding): returns `{ queuedOffline: true }` once queued in
 *   IndexedDB so billing, thermal receipts, KOTs, and stock deductions never freeze.
 */
export async function commitFirestoreWrite(
  commitFn: () => Promise<void>,
  options?: {
    graceMs?: number;
    requireServerAck?: boolean;
    suppressGlobalSyncError?: boolean;
    onLateError?: (err: unknown) => void;
  }
): Promise<OfflineCommitResult> {
  const isBrowserOffline = typeof navigator !== 'undefined' && !navigator.onLine;

  if (options?.requireServerAck) {
    if (isBrowserOffline) {
      throw new Error('No internet connection. Connect to Wi-Fi or mobile data to send to Counter Printer.');
    }
    const ackTimeoutMs = options.graceMs ?? 10000;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        commitFn().then(() => {
          degradedOffline = false;
          lastSyncError = null;
          notifyOfflineSyncListeners();
        }),
        new Promise<never>((_, reject) => {
          timerId = setTimeout(() => {
            reject(
              new Error(
                'Counter printer sync timed out. Please check your internet connection and Firebase rules.'
              )
            );
          }, ackTimeoutMs);
        }),
      ]);
      return { queuedOffline: false };
    } finally {
      if (timerId !== null) {
        clearTimeout(timerId);
      }
    }
  }

  const timeoutMs = isBrowserOffline
    ? 80
    : degradedOffline
    ? Math.min(options?.graceMs ?? 4500, 4500)
    : options?.graceMs ?? 8000;

  let settled = false;
  let queuedAsOffline = false;

  const writePromise = commitFn()
    .then(() => {
      settled = true;
      if (queuedAsOffline) {
        inFlightOfflineCommits = Math.max(0, inFlightOfflineCommits - 1);
      }
      if (degradedOffline) {
        degradedOffline = false;
      }
      lastSyncError = null;
      notifyOfflineSyncListeners();
    })
    .catch((err) => {
      settled = true;
      if (queuedAsOffline) {
        inFlightOfflineCommits = Math.max(0, inFlightOfflineCommits - 1);
        if (!options?.suppressGlobalSyncError) {
          const msg = err instanceof Error ? err.message : String(err ?? 'Offline sync failed.');
          lastSyncError = msg;
          notifyOfflineSyncListeners();
        }
        options?.onLateError?.(err);
        return;
      }
      throw err;
    });

  let timerId: ReturnType<typeof setTimeout> | null = null;
  const raceResult = await Promise.race([
    writePromise.then(() => ({ queuedOffline: false })),
    new Promise<OfflineCommitResult>((resolve) => {
      timerId = setTimeout(() => {
        if (!settled) {
          queuedAsOffline = true;
          inFlightOfflineCommits += 1;
          if (!isBrowserOffline) {
            degradedOffline = true;
          }
          notifyOfflineSyncListeners();
          resolve({ queuedOffline: true });
        }
      }, timeoutMs);
    }),
  ]);

  if (timerId !== null) {
    clearTimeout(timerId);
  }

  return raceResult;
}

export type ProvisionWaiterResult =
  | { status: 'created'; uid: string }
  | { status: 'already_exists' };

/**
 * Provisions a Waiter Email/Password login account inside the Owner's session using an
 * isolated secondary Firebase App with in-memory persistence so the Owner is never logged out.
 */
export async function provisionWaiterAuthAccount(
  email: string,
  password: string,
  displayName: string
): Promise<ProvisionWaiterResult> {
  const secondaryAppName = `waiter-provision-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const secondaryApp = initializeApp(firebaseConfig, secondaryAppName);
  const secondaryAuth = getAuth(secondaryApp);
  try {
    await setPersistence(secondaryAuth, inMemoryPersistence);
    const cred = await createUserWithEmailAndPassword(secondaryAuth, email, password);
    if (displayName.trim()) {
      try {
        await updateProfile(cred.user, { displayName: displayName.trim() });
      } catch {
        // Display name update is non-blocking
      }
    }
    const uid = cred.user.uid;
    await signOut(secondaryAuth);
    return { status: 'created', uid };
  } catch (err: unknown) {
    const code =
      typeof err === 'object' && err !== null && 'code' in err
        ? String((err as { code?: unknown }).code ?? '')
        : '';
    if (code === 'auth/email-already-in-use') {
      return { status: 'already_exists' };
    }
    throw err;
  } finally {
    try {
      await deleteApp(secondaryApp);
    } catch {
      // Ignore cleanup errors
    }
  }
}

export const provisionStaffAuthAccount = provisionWaiterAuthAccount;

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection() {
  if (typeof navigator !== 'undefined' && !navigator.onLine) return;
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}

if (typeof window !== 'undefined') {
  window.setTimeout(() => {
    void testConnection();
  }, 3000);
}
