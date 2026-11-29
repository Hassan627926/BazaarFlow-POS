import { serverTimestamp, Timestamp } from 'firebase/firestore';
import type { PlanTier, StoreConfig, SubscriptionStatus } from '../types';

export const SUPER_ADMIN_EMAIL = 'hassanashfaq6666@gmail.com';
export const DEFAULT_TRIAL_DAYS = 14;
export const EXPIRING_WARNING_DAYS = 3;

export function isSuperAdminEmail(email?: string | null): boolean {
  if (!email) return false;
  return email.trim().toLowerCase() === SUPER_ADMIN_EMAIL;
}

export interface PlanPreset {
  tier: PlanTier;
  label: string;
  shortLabel: string;
  description: string;
  maxWaiters: number;
  maxCounters: number;
  allowWaiterApp: boolean;
  allowCloudSync: boolean;
  monthlyFeePkr: number;
}

export const PLAN_PRESETS: Record<PlanTier, PlanPreset> = {
  trial: {
    tier: 'trial',
    label: '14-Day Free Trial',
    shortLabel: 'Trial (14d)',
    description: 'Full preview with 1 counter, up to 3 waiter mobiles & cloud sync.',
    maxWaiters: 3,
    maxCounters: 1,
    allowWaiterApp: true,
    allowCloudSync: true,
    monthlyFeePkr: 0,
  },
  offline_starter: {
    tier: 'offline_starter',
    label: 'Offline 1-Counter Starter',
    shortLabel: '1-Counter',
    description: 'Single counter billing & local offline ledger without waiter mobile sync.',
    maxWaiters: 0,
    maxCounters: 1,
    allowWaiterApp: false,
    allowCloudSync: false,
    monthlyFeePkr: 2500,
  },
  online_standard: {
    tier: 'online_standard',
    label: 'Online POS + Waiters',
    shortLabel: 'Online POS',
    description: 'Live cloud POS, 1 counter, KOT kitchen display & up to 5 waiter mobiles.',
    maxWaiters: 5,
    maxCounters: 1,
    allowWaiterApp: true,
    allowCloudSync: true,
    monthlyFeePkr: 4500,
  },
  multi_counter: {
    tier: 'multi_counter',
    label: 'Multi-Counter Pro',
    shortLabel: 'Multi-Counter',
    description: 'Up to 3 billing counters, 15 waiter mobiles, KDS & cloud backup.',
    maxWaiters: 15,
    maxCounters: 3,
    allowWaiterApp: true,
    allowCloudSync: true,
    monthlyFeePkr: 8500,
  },
  enterprise: {
    tier: 'enterprise',
    label: 'Enterprise / VIP Unlimited',
    shortLabel: 'Enterprise',
    description: 'High-capacity outlets with up to 50 waiters & 10 counters.',
    maxWaiters: 50,
    maxCounters: 10,
    allowWaiterApp: true,
    allowCloudSync: true,
    monthlyFeePkr: 15000,
  },
};

export function toEpochMs(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'object') {
    if ('toMillis' in value && typeof (value as { toMillis?: unknown }).toMillis === 'function') {
      try {
        return (value as { toMillis: () => number }).toMillis();
      } catch {
        return null;
      }
    }
    if ('seconds' in value && typeof (value as { seconds?: unknown }).seconds === 'number') {
      const sec = (value as { seconds: number }).seconds;
      const nano =
        'nanoseconds' in value && typeof (value as { nanoseconds?: unknown }).nanoseconds === 'number'
          ? (value as { nanoseconds: number }).nanoseconds
          : 0;
      return sec * 1000 + Math.floor(nano / 1_000_000);
    }
  }
  return null;
}

export type EffectiveSubscriptionState =
  | 'legacy'
  | 'trial'
  | 'active'
  | 'expiring_soon'
  | 'expired'
  | 'suspended';

export interface StoreSubscriptionEvaluation {
  effectiveStatus: EffectiveSubscriptionState;
  rawStatus: SubscriptionStatus | 'legacy';
  planTier: PlanTier;
  planLabel: string;
  planShortLabel: string;
  isLegacy: boolean;
  isTrial: boolean;
  isSuspended: boolean;
  isExpired: boolean;
  isExpiringSoon: boolean;
  isLocked: boolean;
  expiresAtMs: number | null;
  daysRemaining: number | null;
  maxWaiters: number;
  maxCounters: number;
  allowWaiterApp: boolean;
  allowCloudSync: boolean;
  monthlyFeePkr: number;
}

export function evaluateStoreSubscription(
  store: StoreConfig | null | undefined,
  nowMs: number = Date.now()
): StoreSubscriptionEvaluation {
  if (!store) {
    return {
      effectiveStatus: 'legacy',
      rawStatus: 'legacy',
      planTier: 'trial',
      planLabel: 'No Workspace',
      planShortLabel: 'None',
      isLegacy: true,
      isTrial: false,
      isSuspended: false,
      isExpired: false,
      isExpiringSoon: false,
      isLocked: false,
      expiresAtMs: null,
      daysRemaining: null,
      maxWaiters: 3,
      maxCounters: 1,
      allowWaiterApp: true,
      allowCloudSync: true,
      monthlyFeePkr: 0,
    };
  }

  const rawStatus = store.subscriptionStatus;
  const planTier: PlanTier = store.planTier ?? 'online_standard';
  const preset = PLAN_PRESETS[planTier] ?? PLAN_PRESETS.online_standard;

  const maxWaiters =
    typeof store.maxWaiters === 'number' ? store.maxWaiters : rawStatus ? preset.maxWaiters : 15;
  const maxCounters =
    typeof store.maxCounters === 'number' ? store.maxCounters : rawStatus ? preset.maxCounters : 3;
  const allowWaiterApp =
    typeof store.allowWaiterApp === 'boolean' ? store.allowWaiterApp : true;
  const allowCloudSync =
    typeof store.allowCloudSync === 'boolean' ? store.allowCloudSync : true;
  const monthlyFeePkr =
    typeof store.monthlyFeePkr === 'number' ? store.monthlyFeePkr : preset.monthlyFeePkr;

  // Legacy stores created before SaaS billing fields retain full grace access until assigned a plan
  if (!rawStatus) {
    return {
      effectiveStatus: 'legacy',
      rawStatus: 'legacy',
      planTier,
      planLabel: 'Legacy Active',
      planShortLabel: 'Legacy',
      isLegacy: true,
      isTrial: false,
      isSuspended: false,
      isExpired: false,
      isExpiringSoon: false,
      isLocked: false,
      expiresAtMs: null,
      daysRemaining: null,
      maxWaiters,
      maxCounters,
      allowWaiterApp,
      allowCloudSync,
      monthlyFeePkr: 0,
    };
  }

  const expiresAtMs = toEpochMs(store.subscriptionExpiresAt);
  const diffMs = expiresAtMs !== null ? expiresAtMs - nowMs : null;
  const daysRemaining = diffMs !== null ? Math.ceil(diffMs / 86_400_000) : null;

  const isSuspended = rawStatus === 'suspended';
  const isExpired = !isSuspended && (expiresAtMs === null || nowMs > expiresAtMs);
  const isLocked = isSuspended || isExpired;
  const isTrial = rawStatus === 'trial';
  const isExpiringSoon =
    !isLocked && daysRemaining !== null && daysRemaining <= EXPIRING_WARNING_DAYS;

  let effectiveStatus: EffectiveSubscriptionState;
  if (isSuspended) {
    effectiveStatus = 'suspended';
  } else if (isExpired) {
    effectiveStatus = 'expired';
  } else if (isExpiringSoon) {
    effectiveStatus = 'expiring_soon';
  } else if (isTrial) {
    effectiveStatus = 'trial';
  } else {
    effectiveStatus = 'active';
  }

  return {
    effectiveStatus,
    rawStatus,
    planTier,
    planLabel: store.planTier ? preset.label : isTrial ? '14-Day Free Trial' : preset.label,
    planShortLabel: store.planTier ? preset.shortLabel : isTrial ? 'Trial' : preset.shortLabel,
    isLegacy: false,
    isTrial,
    isSuspended,
    isExpired,
    isExpiringSoon,
    isLocked,
    expiresAtMs,
    daysRemaining,
    maxWaiters,
    maxCounters,
    allowWaiterApp,
    allowCloudSync,
    monthlyFeePkr,
  };
}

export function createTrialStoreFields(ownerEmail?: string | null) {
  const expiresAt = Timestamp.fromMillis(Date.now() + DEFAULT_TRIAL_DAYS * 86_400_000);
  const trialPreset = PLAN_PRESETS.trial;
  return {
    ownerEmail: (ownerEmail ?? '').trim().toLowerCase().slice(0, 120),
    planTier: trialPreset.tier,
    subscriptionStatus: 'trial' as SubscriptionStatus,
    trialStartedAt: serverTimestamp(),
    subscriptionExpiresAt: expiresAt,
    maxWaiters: trialPreset.maxWaiters,
    maxCounters: trialPreset.maxCounters,
    allowWaiterApp: trialPreset.allowWaiterApp,
    allowCloudSync: trialPreset.allowCloudSync,
    monthlyFeePkr: trialPreset.monthlyFeePkr,
    billingNotes: '',
  };
}

export function formatSubscriptionDate(ms: number | null): string {
  if (ms === null) return 'No expiry set';
  return new Date(ms).toLocaleDateString('en-PK', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

export function toDateInputValue(ms: number | null): string {
  const target = ms ?? Date.now() + 30 * 86_400_000;
  const d = new Date(target);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}
