import type { Response } from 'express';
import type { Firestore } from 'firebase-admin/firestore';
import type { AuthenticatedRequest } from './authMiddleware.ts';
import { getAdminDb } from './firebaseAdmin.ts';

export type StoreAccessRole = 'owner' | 'counter' | 'waiter';

export interface StoreAccessOptions {
  /** When true, only Store Owner or active Counter Staff are permitted (waiters rejected with 403). */
  requireOwnerOrCounter?: boolean;
  /** When true, waiters are only permitted if their waiterAccess grant allows bill settlement. */
  requireWaiterSettleBills?: boolean;
}

export interface StoreAccessResult {
  storeId: string;
  role: StoreAccessRole;
  storeData: Record<string, unknown>;
  canManageCustomers: boolean;
}

export class StoreAuthError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'StoreAuthError';
    this.status = status;
    this.code = code;
  }
}

export function isStoreAuthError(err: unknown): err is StoreAuthError {
  return err instanceof StoreAuthError;
}

export function sendStoreAuthError(res: Response, err: unknown): void {
  if (err instanceof StoreAuthError) {
    res.status(err.status).json({
      ok: false,
      code: err.code,
      error: err.message,
    });
    return;
  }
  res.status(500).json({
    ok: false,
    error: 'Failed to verify store access.',
  });
}

const VALID_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

function toEpochMs(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (typeof value === 'object') {
    const obj = value as { toMillis?: unknown; seconds?: unknown; nanoseconds?: unknown; _seconds?: unknown; _nanoseconds?: unknown };
    if (typeof obj.toMillis === 'function') {
      try {
        return (obj.toMillis as () => number)();
      } catch {
        return null;
      }
    }
    const sec =
      typeof obj.seconds === 'number'
        ? obj.seconds
        : typeof obj._seconds === 'number'
        ? obj._seconds
        : null;
    if (sec !== null) {
      const nano =
        typeof obj.nanoseconds === 'number'
          ? obj.nanoseconds
          : typeof obj._nanoseconds === 'number'
          ? obj._nanoseconds
          : 0;
      return sec * 1000 + Math.floor(nano / 1_000_000);
    }
  }
  return null;
}

function assertSubscriptionActive(storeData: Record<string, unknown>): void {
  const rawStatus = storeData.subscriptionStatus;
  // Legacy stores without subscription fields retain grace access
  if (rawStatus === undefined || rawStatus === null || rawStatus === '') {
    return;
  }
  if (rawStatus === 'suspended') {
    throw new StoreAuthError(
      402,
      'SUBSCRIPTION_SUSPENDED',
      'Store subscription is suspended. Please contact support or renew your plan.'
    );
  }
  if (rawStatus !== 'trial' && rawStatus !== 'active') {
    throw new StoreAuthError(
      402,
      'SUBSCRIPTION_INACTIVE',
      'Store subscription is inactive. Please renew your plan to continue.'
    );
  }
  const expiresAtMs = toEpochMs(storeData.subscriptionExpiresAt);
  if (expiresAtMs === null || Date.now() > expiresAtMs) {
    throw new StoreAuthError(
      402,
      'SUBSCRIPTION_EXPIRED',
      'Store subscription has expired. Please renew your plan to continue.'
    );
  }
}

function isPermissionDeniedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const record = err as { code?: unknown; message?: unknown };
  if (record.code === 7 || record.code === 'PERMISSION_DENIED' || record.code === 'permission-denied') {
    return true;
  }
  return typeof record.message === 'string' && /PERMISSION_DENIED/i.test(record.message);
}

/**
 * Verifies that the authenticated caller (req.auth) belongs to `storeId`
 * as Owner, active Counter Staff, or (when allowed) active Waiter,
 * and that the store's subscription is active.
 */
export async function assertUserCanAccessStore(
  req: AuthenticatedRequest,
  storeId: string,
  opts: StoreAccessOptions = {},
  dbOverride?: Firestore
): Promise<StoreAccessResult> {
  const uid = req.auth?.uid?.trim() || '';
  if (!uid) {
    throw new StoreAuthError(401, 'UNAUTHENTICATED', 'Authentication required.');
  }

  const cleanStoreId = typeof storeId === 'string' ? storeId.trim() : '';
  if (!cleanStoreId || !VALID_ID_REGEX.test(cleanStoreId)) {
    throw new StoreAuthError(403, 'STORE_ACCESS_DENIED', 'Access denied for this store workspace.');
  }

  let db: Firestore;
  try {
    db = dbOverride ?? getAdminDb();
  } catch (err) {
    console.error('[StoreAuthGuard] Failed to initialize Admin Firestore:', err);
    throw new StoreAuthError(
      503,
      'ADMIN_UNAVAILABLE',
      'Server database authorization check is temporarily unavailable.'
    );
  }

  let storeSnap;
  try {
    storeSnap = await db.collection('stores').doc(cleanStoreId).get();
  } catch (err) {
    if (isPermissionDeniedError(err)) {
      console.error(
        '[StoreAuthGuard] Admin Firestore PERMISSION_DENIED reading store:',
        err instanceof Error ? err.message : err
      );
      throw new StoreAuthError(
        503,
        'ADMIN_IAM_MISSING',
        'Server database authorization is missing IAM access (roles/datastore.viewer).'
      );
    }
    throw err;
  }

  if (!storeSnap.exists) {
    throw new StoreAuthError(403, 'STORE_ACCESS_DENIED', 'Access denied for this store workspace.');
  }

  const storeData = (storeSnap.data() ?? {}) as Record<string, unknown>;
  const callerEmailLower = (req.auth?.email ?? '').trim().toLowerCase();

  let authorizedRole: StoreAccessRole | null = null;
  let waiterDeniedForSettle = false;
  let canManageCustomers = false;

  // 1. Store Owner
  if (storeData.ownerId === uid) {
    authorizedRole = 'owner';
    canManageCustomers = true;
  }

  // 2. Active Counter / Cashier Staff
  if (!authorizedRole) {
    try {
      const counterMemberSnap = await db
        .collection('stores')
        .doc(cleanStoreId)
        .collection('counterMembers')
        .doc(uid)
        .get();

      if (counterMemberSnap.exists) {
        const memberData = (counterMemberSnap.data() ?? {}) as Record<string, unknown>;
        const accessId = typeof memberData.accessId === 'string' ? memberData.accessId.trim() : '';
        if (memberData.active === true && accessId && VALID_ID_REGEX.test(accessId)) {
          const accessSnap = await db.collection('counterAccess').doc(accessId).get();
          if (accessSnap.exists) {
            const grantData = (accessSnap.data() ?? {}) as Record<string, unknown>;
            const grantEmail =
              typeof grantData.counterEmail === 'string'
                ? grantData.counterEmail.trim().toLowerCase()
                : '';
            if (
              grantData.storeId === cleanStoreId &&
              grantData.active === true &&
              Boolean(callerEmailLower) &&
              grantEmail === callerEmailLower
            ) {
              authorizedRole = 'counter';
              canManageCustomers = grantData.canManageCustomers !== false;
            }
          }
        }
      }
    } catch (err) {
      if (isPermissionDeniedError(err)) {
        throw new StoreAuthError(
          503,
          'ADMIN_IAM_MISSING',
          'Server database authorization is missing IAM access (roles/datastore.viewer).'
        );
      }
      throw err;
    }
  }

  // 3. Active Waiter Staff (only when endpoint permits waiters)
  if (!authorizedRole && !opts.requireOwnerOrCounter) {
    const isRestaurant = storeData.businessType === 'restaurant';
    const allowsWaiterApp = storeData.allowWaiterApp !== false;
    if (isRestaurant && allowsWaiterApp) {
      try {
        const waiterMemberSnap = await db
          .collection('stores')
          .doc(cleanStoreId)
          .collection('waiterMembers')
          .doc(uid)
          .get();

        if (waiterMemberSnap.exists) {
          const memberData = (waiterMemberSnap.data() ?? {}) as Record<string, unknown>;
          const accessId = typeof memberData.accessId === 'string' ? memberData.accessId.trim() : '';
          if (memberData.active === true && accessId && VALID_ID_REGEX.test(accessId)) {
            const accessSnap = await db.collection('waiterAccess').doc(accessId).get();
            if (accessSnap.exists) {
              const grantData = (accessSnap.data() ?? {}) as Record<string, unknown>;
              const grantEmail =
                typeof grantData.waiterEmail === 'string'
                  ? grantData.waiterEmail.trim().toLowerCase()
                  : '';
              if (
                grantData.storeId === cleanStoreId &&
                grantData.active === true &&
                Boolean(callerEmailLower) &&
                grantEmail === callerEmailLower
              ) {
                if (opts.requireWaiterSettleBills && grantData.canSettleBills === false) {
                  waiterDeniedForSettle = true;
                } else {
                  authorizedRole = 'waiter';
                }
              }
            }
          }
        }
      } catch (err) {
        if (isPermissionDeniedError(err)) {
          throw new StoreAuthError(
            503,
            'ADMIN_IAM_MISSING',
            'Server database authorization is missing IAM access (roles/datastore.viewer).'
          );
        }
        throw err;
      }
    }
  }

  if (!authorizedRole) {
    if (waiterDeniedForSettle) {
      throw new StoreAuthError(
        403,
        'WAITER_SETTLE_FORBIDDEN',
        'Waiter account does not have permission to settle bills.'
      );
    }
    throw new StoreAuthError(
      403,
      'STORE_ACCESS_DENIED',
      'Access denied for this store workspace.'
    );
  }

  // Check subscription lock ONLY after caller membership is verified (never leak store billing to outsiders)
  assertSubscriptionActive(storeData);

  return {
    storeId: cleanStoreId,
    role: authorizedRole,
    storeData,
    canManageCustomers,
  };
}
