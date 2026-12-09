import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Ban, CalendarPlus, Check, Copy, Edit3, Play, Search, ShieldCheck, Sparkles, Store, UtensilsCrossed, X } from 'lucide-react';
import {
  collection,
  doc,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  Timestamp,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';
import { LIVE_WINDOW_LIMITS } from '../utils/firestoreQueries';
import { auth, db } from '../firebase';
import {
  BLUEPRINT_LIMITS,
  type PlanTier,
  type StoreConfig,
  type SubscriptionStatus,
} from '../types';
import {
  DEFAULT_TRIAL_DAYS,
  evaluateStoreSubscription,
  formatSubscriptionDate,
  PLAN_PRESETS,
  toDateInputValue,
} from '../utils/subscription';
import { useBackHandler } from '../hooks/useBackNavigation';

interface SuperAdminViewProps {
  currentUserEmail: string;
}

type AdminFilter =
  | 'all'
  | 'active'
  | 'trial'
  | 'expiring_soon'
  | 'expired'
  | 'suspended'
  | 'legacy';

const FILTER_OPTIONS: { id: AdminFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'active', label: 'Active' },
  { id: 'trial', label: 'Trial' },
  { id: 'expiring_soon', label: 'Expiring <=3d' },
  { id: 'expired', label: 'Expired' },
  { id: 'suspended', label: 'Suspended' },
  { id: 'legacy', label: 'Legacy' },
];

export const SuperAdminView: React.FC<SuperAdminViewProps> = ({ currentUserEmail }) => {
  const [allStores, setAllStores] = useState<StoreConfig[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<AdminFilter>('all');
  const [busyStoreId, setBusyStoreId] = useState<string | null>(null);
  const [bulkMigrating, setBulkMigrating] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [actionFeedback, setActionFeedback] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Plan Editor Modal state
  const [editingStore, setEditingStore] = useState<StoreConfig | null>(null);
  const [editPlanTier, setEditPlanTier] = useState<PlanTier>('online_standard');
  const [editStatus, setEditStatus] = useState<SubscriptionStatus>('active');
  const [editExpiryDate, setEditExpiryDate] = useState('');
  const [editMaxWaiters, setEditMaxWaiters] = useState(5);
  const [editMaxCounters, setEditMaxCounters] = useState(1);
  const [editAllowWaiterApp, setEditAllowWaiterApp] = useState(true);
  const [editAllowCloudSync, setEditAllowCloudSync] = useState(true);
  const [editMonthlyFeePkr, setEditMonthlyFeePkr] = useState(4500);
  const [editOwnerEmail, setEditOwnerEmail] = useState('');
  const [editBillingNotes, setEditBillingNotes] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  useBackHandler(editingStore !== null, () => setEditingStore(null), 84);

  useEffect(() => {
    setLoading(true);
    setLoadError(null);
    const unsub = onSnapshot(
      query(
        collection(db, 'stores'),
        orderBy('updatedAt', 'desc'),
        limit(LIVE_WINDOW_LIMITS.SUPER_ADMIN_STORES)
      ),
      (snap) => {
        const list: StoreConfig[] = snap.docs.map((d) => ({
          id: d.id,
          ...(d.data({ serverTimestamps: 'estimate' }) as Omit<StoreConfig, 'id'>),
        }));
        list.sort((a, b) => a.name.localeCompare(b.name));
        setAllStores(list);
        setLoading(false);
      },
      (err) => {
        setLoading(false);
        setLoadError(
          err instanceof Error
            ? err.message
            : 'Unable to load tenant stores. Ensure updated firestore.rules are published.'
        );
      }
    );
    return () => unsub();
  }, []);

  const evaluatedStores = useMemo(() => {
    const nowMs = Date.now();
    return allStores.map((store) => ({
      store,
      sub: evaluateStoreSubscription(store, nowMs),
    }));
  }, [allStores]);

  const metrics = useMemo(() => {
    let activePaid = 0;
    let onTrial = 0;
    let expiringSoon = 0;
    let lockedCount = 0;
    let legacyCount = 0;
    let estMrrPkr = 0;

    for (const { sub } of evaluatedStores) {
      if (sub.isLocked) {
        lockedCount += 1;
      } else if (sub.isTrial) {
        onTrial += 1;
      } else if (sub.isLegacy) {
        legacyCount += 1;
      } else {
        activePaid += 1;
        estMrrPkr += sub.monthlyFeePkr;
      }
      if (sub.isExpiringSoon) {
        expiringSoon += 1;
      }
    }

    return {
      total: evaluatedStores.length,
      activePaid,
      onTrial,
      expiringSoon,
      lockedCount,
      legacyCount,
      estMrrPkr,
    };
  }, [evaluatedStores]);

  const filteredList = useMemo(() => {
    const q = search.trim().toLowerCase();
    return evaluatedStores.filter(({ store, sub }) => {
      if (filter !== 'all' && sub.effectiveStatus !== filter) {
        return false;
      }
      if (!q) return true;
      return (
        store.name.toLowerCase().includes(q) ||
        store.id.toLowerCase().includes(q) ||
        (store.ownerEmail ?? '').toLowerCase().includes(q) ||
        store.phone.toLowerCase().includes(q) ||
        (store.billingNotes ?? '').toLowerCase().includes(q)
      );
    });
  }, [evaluatedStores, filter, search]);

  const showToast = (msg: string) => {
    setActionError(null);
    setActionFeedback(msg);
    window.setTimeout(() => setActionFeedback((cur) => (cur === msg ? null : cur)), 3200);
  };

  const reportActionError = (err: unknown, contextLabel: string) => {
    const rawMsg = err instanceof Error ? err.message : String(err ?? 'Unknown Firestore error');
    console.error(`SuperAdmin ${contextLabel} error:`, err);
    const isPermError =
      rawMsg.toLowerCase().includes('permission') ||
      rawMsg.toLowerCase().includes('insufficient');
    if (isPermError) {
      const unverifiedPasswordSession = auth.currentUser?.emailVerified === false;
      setActionError(
        unverifiedPasswordSession
          ? `Permission denied while ${contextLabel}: Your current Email/Password session has emailVerified=false. Either publish the updated firestore.rules in Firebase Console OR sign out and sign in with Google ("Continue with Google").`
          : `Permission denied while ${contextLabel}. Make sure the latest firestore.rules are published in Firebase Console.`
      );
      return;
    }
    setActionError(`Failed while ${contextLabel}: ${rawMsg}`);
  };

  const handleCopyId = async (storeId: string) => {
    try {
      await navigator.clipboard.writeText(storeId);
      setCopiedId(storeId);
      window.setTimeout(() => setCopiedId((cur) => (cur === storeId ? null : cur)), 1800);
    } catch {
      // Ignore clipboard failures
    }
  };

  const handleExtend30Days = async (store: StoreConfig) => {
    setBusyStoreId(store.id);
    setActionError(null);
    const sub = evaluateStoreSubscription(store);
    const nowMs = Date.now();
    const baseMs = sub.expiresAtMs && sub.expiresAtMs > nowMs ? sub.expiresAtMs : nowMs;
    const nextExpiry = Timestamp.fromMillis(baseMs + 30 * 86_400_000);
    const nextTier: PlanTier =
      store.planTier && store.planTier !== 'trial' ? store.planTier : 'online_standard';
    const preset = PLAN_PRESETS[nextTier];

    try {
      await updateDoc(doc(db, 'stores', store.id), {
        planTier: nextTier,
        subscriptionStatus: 'active',
        subscriptionExpiresAt: nextExpiry,
        maxWaiters: typeof store.maxWaiters === 'number' ? store.maxWaiters : preset.maxWaiters,
        maxCounters: typeof store.maxCounters === 'number' ? store.maxCounters : preset.maxCounters,
        allowWaiterApp:
          typeof store.allowWaiterApp === 'boolean'
            ? store.allowWaiterApp
            : preset.allowWaiterApp,
        allowCloudSync:
          typeof store.allowCloudSync === 'boolean'
            ? store.allowCloudSync
            : preset.allowCloudSync,
        monthlyFeePkr:
          typeof store.monthlyFeePkr === 'number' && store.monthlyFeePkr > 0
            ? store.monthlyFeePkr
            : preset.monthlyFeePkr,
        updatedAt: serverTimestamp(),
      });
      showToast(`${store.name} renewed +30 days (${preset.shortLabel}).`);
    } catch (err) {
      reportActionError(err, `renewing ${store.name}`);
    } finally {
      setBusyStoreId(null);
    }
  };

  const handleStartTrial = async (store: StoreConfig) => {
    setBusyStoreId(store.id);
    setActionError(null);
    const trialPreset = PLAN_PRESETS.trial;
    const nextExpiry = Timestamp.fromMillis(Date.now() + DEFAULT_TRIAL_DAYS * 86_400_000);
    try {
      await updateDoc(doc(db, 'stores', store.id), {
        planTier: trialPreset.tier,
        subscriptionStatus: 'trial',
        trialStartedAt: serverTimestamp(),
        subscriptionExpiresAt: nextExpiry,
        maxWaiters: trialPreset.maxWaiters,
        maxCounters: trialPreset.maxCounters,
        allowWaiterApp: trialPreset.allowWaiterApp,
        allowCloudSync: trialPreset.allowCloudSync,
        monthlyFeePkr: 0,
        updatedAt: serverTimestamp(),
      });
      showToast(`14-Day Trial started for ${store.name}.`);
    } catch (err) {
      reportActionError(err, `starting trial for ${store.name}`);
    } finally {
      setBusyStoreId(null);
    }
  };

  const handleStartTrialForAllLegacy = async () => {
    const legacyStores = evaluatedStores
      .filter(({ sub }) => sub.isLegacy)
      .map(({ store }) => store);
    if (legacyStores.length === 0) return;

    setBulkMigrating(true);
    setActionError(null);
    const trialPreset = PLAN_PRESETS.trial;
    const nextExpiry = Timestamp.fromMillis(Date.now() + DEFAULT_TRIAL_DAYS * 86_400_000);

    try {
      const batch = writeBatch(db);
      for (const store of legacyStores) {
        batch.update(doc(db, 'stores', store.id), {
          planTier: trialPreset.tier,
          subscriptionStatus: 'trial',
          trialStartedAt: serverTimestamp(),
          subscriptionExpiresAt: nextExpiry,
          maxWaiters: trialPreset.maxWaiters,
          maxCounters: trialPreset.maxCounters,
          allowWaiterApp: trialPreset.allowWaiterApp,
          allowCloudSync: trialPreset.allowCloudSync,
          monthlyFeePkr: 0,
          updatedAt: serverTimestamp(),
        });
      }
      await batch.commit();
      showToast(`14-Day Free Trial assigned to ${legacyStores.length} legacy store(s).`);
    } catch (err) {
      reportActionError(err, 'migrating legacy stores to 14d trial');
    } finally {
      setBulkMigrating(false);
    }
  };

  const handleToggleSuspend = async (store: StoreConfig) => {
    setBusyStoreId(store.id);
    setActionError(null);
    const sub = evaluateStoreSubscription(store);
    const nextSuspended = !sub.isSuspended;
    const nowMs = Date.now();
    const needsFreshExpiry = !sub.expiresAtMs || sub.expiresAtMs < nowMs;
    const preset = PLAN_PRESETS[sub.planTier];

    try {
      await updateDoc(doc(db, 'stores', store.id), {
        subscriptionStatus: nextSuspended ? 'suspended' : 'active',
        ...(nextSuspended
          ? {}
          : {
              planTier: store.planTier ?? 'online_standard',
              ...(needsFreshExpiry
                ? { subscriptionExpiresAt: Timestamp.fromMillis(nowMs + 30 * 86_400_000) }
                : {}),
              maxWaiters:
                typeof store.maxWaiters === 'number' ? store.maxWaiters : preset.maxWaiters,
              maxCounters:
                typeof store.maxCounters === 'number' ? store.maxCounters : preset.maxCounters,
              allowWaiterApp:
                typeof store.allowWaiterApp === 'boolean'
                  ? store.allowWaiterApp
                  : preset.allowWaiterApp,
              allowCloudSync:
                typeof store.allowCloudSync === 'boolean'
                  ? store.allowCloudSync
                  : preset.allowCloudSync,
              monthlyFeePkr:
                typeof store.monthlyFeePkr === 'number'
                  ? store.monthlyFeePkr
                  : preset.monthlyFeePkr,
            }),
        updatedAt: serverTimestamp(),
      });
      showToast(
        nextSuspended ? `${store.name} suspended.` : `${store.name} reactivated.`
      );
    } catch (err) {
      reportActionError(err, `${nextSuspended ? 'suspending' : 'reactivating'} ${store.name}`);
    } finally {
      setBusyStoreId(null);
    }
  };

  const openPlanEditor = (store: StoreConfig) => {
    const sub = evaluateStoreSubscription(store);
    setEditingStore(store);
    setEditPlanTier(sub.planTier);
    setEditStatus(sub.rawStatus === 'legacy' ? 'active' : sub.rawStatus);
    setEditExpiryDate(toDateInputValue(sub.expiresAtMs));
    setEditMaxWaiters(sub.maxWaiters);
    setEditMaxCounters(sub.maxCounters);
    setEditAllowWaiterApp(sub.allowWaiterApp);
    setEditAllowCloudSync(sub.allowCloudSync);
    setEditMonthlyFeePkr(sub.monthlyFeePkr);
    setEditOwnerEmail(store.ownerEmail ?? '');
    setEditBillingNotes(store.billingNotes ?? '');
    setEditError(null);
  };

  const handleSelectPlanPreset = (tier: PlanTier) => {
    const preset = PLAN_PRESETS[tier];
    setEditPlanTier(tier);
    setEditMaxWaiters(preset.maxWaiters);
    setEditMaxCounters(preset.maxCounters);
    setEditAllowWaiterApp(preset.allowWaiterApp);
    setEditAllowCloudSync(preset.allowCloudSync);
    setEditMonthlyFeePkr(preset.monthlyFeePkr);
    if (tier === 'trial') {
      setEditStatus('trial');
      setEditExpiryDate(toDateInputValue(Date.now() + DEFAULT_TRIAL_DAYS * 86_400_000));
    } else if (editStatus === 'trial') {
      setEditStatus('active');
    }
  };

  const addDaysToEditDate = (days: number) => {
    const parsed = editExpiryDate ? new Date(`${editExpiryDate}T23:59:59`).getTime() : Date.now();
    const baseMs = Number.isFinite(parsed) && parsed > Date.now() ? parsed : Date.now();
    setEditExpiryDate(toDateInputValue(baseMs + days * 86_400_000));
  };

  const handleSavePlan = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingStore) return;
    if (!editExpiryDate) {
      setEditError('Please choose a valid expiry date.');
      return;
    }

    const endOfDay = new Date(`${editExpiryDate}T23:59:59`);
    if (Number.isNaN(endOfDay.getTime())) {
      setEditError('Invalid expiry date format.');
      return;
    }

    setSavingEdit(true);
    setEditError(null);
    try {
      await updateDoc(doc(db, 'stores', editingStore.id), {
        planTier: editPlanTier,
        subscriptionStatus: editStatus,
        subscriptionExpiresAt: Timestamp.fromDate(endOfDay),
        ...(editingStore.trialStartedAt ? {} : { trialStartedAt: serverTimestamp() }),
        maxWaiters: Math.max(0, Math.min(100, Math.round(Number(editMaxWaiters) || 0))),
        maxCounters: Math.max(1, Math.min(25, Math.round(Number(editMaxCounters) || 1))),
        allowWaiterApp: editAllowWaiterApp,
        allowCloudSync: editAllowCloudSync,
        monthlyFeePkr: Math.max(0, Math.min(1000000, Math.round(Number(editMonthlyFeePkr) || 0))),
        ownerEmail: editOwnerEmail.trim().toLowerCase().slice(0, 120),
        billingNotes: editBillingNotes.trim().slice(0, BLUEPRINT_LIMITS.BILLING_NOTES_MAX),
        updatedAt: serverTimestamp(),
      });
      showToast(`Plan & limits updated for ${editingStore.name}.`);
      setEditingStore(null);
    } catch (err) {
      setEditError(err instanceof Error ? err.message : 'Unable to save subscription changes.');
    } finally {
      setSavingEdit(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Header Banner */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          <div className="w-9 h-9 rounded-lg brand-soft-bg brand-text flex items-center justify-center shrink-0 mt-0.5">
            <ShieldCheck className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <h2 className="text-base font-bold font-display text-slate-900 dark:text-slate-100">
              SaaS Super Admin — Client Stores &amp; Subscriptions
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Signed in as <span className="font-mono font-semibold">{currentUserEmail}</span>. New stores start with a 14-day free trial automatically. Activate monthly plans, extend days, adjust waiter/counter limits, or pause expired outlets below.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {metrics.legacyCount > 0 && (
            <button
              type="button"
              disabled={bulkMigrating}
              onClick={() => void handleStartTrialForAllLegacy()}
              className="inline-flex items-center gap-1.5 rounded-lg brand-bg px-3.5 py-2 text-xs font-semibold text-white disabled:opacity-50 cursor-pointer"
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>
                {bulkMigrating
                  ? 'Assigning Trials...'
                  : `Move ${metrics.legacyCount} Legacy Store${metrics.legacyCount === 1 ? '' : 's'} to 14d Trial`}
              </span>
            </button>
          )}
          {actionFeedback && (
            <div className="rounded-lg border border-emerald-200 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/40 px-3 py-2 text-xs font-medium text-emerald-800 dark:text-emerald-300 shrink-0">
              {actionFeedback}
            </div>
          )}
        </div>
      </div>

      {actionError && (
        <div className="rounded-xl border border-red-200 dark:border-red-900/70 bg-red-50 dark:bg-red-950/40 p-3.5 flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertTriangle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0 mt-0.5" />
            <div className="text-xs text-red-800 dark:text-red-200 leading-relaxed">
              {actionError}
            </div>
          </div>
          <button
            type="button"
            onClick={() => setActionError(null)}
            className="rounded-md p-1 text-red-500 hover:bg-red-100 dark:hover:bg-red-900/50 cursor-pointer shrink-0"
            aria-label="Dismiss error"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* KPI Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">Total Stores</div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
            {metrics.total}
          </div>
        </div>
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">Active Paid</div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-emerald-700 dark:text-emerald-400">
            {metrics.activePaid}
          </div>
        </div>
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">On 14d Trial</div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-sky-700 dark:text-sky-400">
            {metrics.onTrial}
          </div>
        </div>
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">Expiring &lt;=3d</div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-amber-600 dark:text-amber-400">
            {metrics.expiringSoon}
          </div>
        </div>
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">Locked / Paused</div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-red-600 dark:text-red-400">
            {metrics.lockedCount}
          </div>
        </div>
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">Est. Monthly (PKR)</div>
          <div className="mt-1 text-xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
            {metrics.estMrrPkr.toLocaleString('en-US')}
          </div>
        </div>
      </div>

      {/* Directory Table Card */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
        <div className="p-4 border-b border-slate-200 dark:border-slate-800 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="relative flex-1 max-w-sm">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search store name, Store ID, email, phone..."
              className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 pl-8 pr-3 py-1.5 text-xs text-slate-900 dark:text-slate-100"
            />
          </div>

          <div className="flex flex-wrap items-center gap-1 p-1 rounded-lg bg-slate-100 dark:bg-slate-800">
            {FILTER_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setFilter(opt.id)}
                className={`px-2.5 py-1 text-xs font-medium rounded-md cursor-pointer ${
                  filter === opt.id
                    ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {loadError ? (
          <div className="p-8 text-center space-y-2">
            <div className="text-sm font-semibold text-red-600 dark:text-red-400">
              Unable to load stores list
            </div>
            <div className="text-xs text-slate-600 dark:text-slate-400 max-w-lg mx-auto">
              {loadError}
            </div>
          </div>
        ) : loading ? (
          <div className="p-10 text-center text-xs text-slate-500 dark:text-slate-400">
            Loading registered client workspaces...
          </div>
        ) : filteredList.length === 0 ? (
          <div className="p-10 text-center space-y-2">
            <Store className="w-7 h-7 mx-auto text-slate-300 dark:text-slate-600" />
            <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
              No matching workspaces
            </div>
            <div className="text-xs text-slate-500 dark:text-slate-400">
              Adjust your search or status filter to view registered outlets.
            </div>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400 bg-slate-50/80 dark:bg-slate-950/40">
                  <th className="py-3 px-4">Workspace &amp; Owner</th>
                  <th className="py-3 px-4">Plan &amp; Limits</th>
                  <th className="py-3 px-4">Status &amp; Expiry</th>
                  <th className="py-3 px-4 text-right">Monthly Fee</th>
                  <th className="py-3 px-4 text-right">Quick Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                {filteredList.map(({ store, sub }) => {
                  const isBusy = busyStoreId === store.id;
                  const statusTone =
                    sub.effectiveStatus === 'suspended' || sub.effectiveStatus === 'expired'
                      ? 'text-red-600 dark:text-red-400'
                      : sub.effectiveStatus === 'expiring_soon'
                      ? 'text-amber-600 dark:text-amber-400'
                      : sub.effectiveStatus === 'trial'
                      ? 'text-sky-700 dark:text-sky-400'
                      : sub.effectiveStatus === 'legacy'
                      ? 'text-slate-600 dark:text-slate-300'
                      : 'text-emerald-700 dark:text-emerald-400';

                  const statusText =
                    sub.effectiveStatus === 'suspended'
                      ? 'Suspended'
                      : sub.effectiveStatus === 'expired'
                      ? 'Expired (Locked)'
                      : sub.effectiveStatus === 'expiring_soon'
                      ? `Expiring in ${sub.daysRemaining}d`
                      : sub.effectiveStatus === 'trial'
                      ? `Trial · ${sub.daysRemaining ?? 14}d left`
                      : sub.effectiveStatus === 'legacy'
                      ? 'Legacy Active'
                      : `Active · ${sub.daysRemaining ?? 0}d left`;

                  return (
                    <tr
                      key={store.id}
                      className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                    >
                      <td className="py-3.5 px-4 align-top">
                        <div className="flex items-start gap-2.5">
                          <div
                            className="w-7 h-7 rounded-md flex items-center justify-center text-white shrink-0 mt-0.5"
                            style={{ backgroundColor: store.primaryColor || '#0F766E' }}
                          >
                            {store.businessType === 'restaurant' ? (
                              <UtensilsCrossed className="w-3.5 h-3.5" />
                            ) : (
                              <Store className="w-3.5 h-3.5" />
                            )}
                          </div>
                          <div className="min-w-0">
                            <div className="font-semibold text-slate-900 dark:text-slate-100">
                              {store.name}
                            </div>
                            <div className="text-[11px] text-slate-500 dark:text-slate-400">
                              {store.businessType === 'restaurant' ? 'Restaurant' : 'Retail'}
                              {store.ownerEmail ? ` · ${store.ownerEmail}` : ''}
                              {store.phone ? ` · ${store.phone}` : ''}
                            </div>
                            <div className="mt-1 flex items-center gap-1.5">
                              <span className="font-mono text-[10px] text-slate-400">
                                {store.id}
                              </span>
                              <button
                                type="button"
                                onClick={() => void handleCopyId(store.id)}
                                className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
                                title="Copy Store ID"
                              >
                                {copiedId === store.id ? (
                                  <Check className="w-3 h-3 text-emerald-600" />
                                ) : (
                                  <Copy className="w-3 h-3" />
                                )}
                              </button>
                            </div>
                            {store.billingNotes && (
                              <div className="mt-1 text-[11px] text-slate-500 dark:text-slate-400 max-w-xs truncate">
                                Note: {store.billingNotes}
                              </div>
                            )}
                          </div>
                        </div>
                      </td>

                      <td className="py-3.5 px-4 align-top">
                        <div className="font-medium text-slate-900 dark:text-slate-100">
                          {sub.planLabel}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums mt-0.5">
                          Waiters: {sub.maxWaiters} · Counters: {sub.maxCounters}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                          {sub.allowWaiterApp ? 'Waiter App ON' : 'Waiter App OFF'} ·{' '}
                          {sub.allowCloudSync ? 'Cloud Sync ON' : 'Offline Mode'}
                        </div>
                      </td>

                      <td className="py-3.5 px-4 align-top">
                        <div className={`font-semibold ${statusTone}`}>{statusText}</div>
                        <div className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400 mt-0.5">
                          {sub.isLegacy
                            ? 'Unassigned (assign trial or plan)'
                            : `Expires: ${formatSubscriptionDate(sub.expiresAtMs)}`}
                        </div>
                      </td>

                      <td className="py-3.5 px-4 align-top text-right font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                        {sub.monthlyFeePkr > 0
                          ? `PKR ${sub.monthlyFeePkr.toLocaleString('en-US')}`
                          : 'Free'}
                      </td>

                      <td className="py-3.5 px-4 align-top text-right">
                        <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleExtend30Days(store)}
                            className="inline-flex items-center gap-1 rounded-md border border-emerald-200 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/40 px-2.5 py-1.5 text-[11px] font-semibold text-emerald-800 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-950/70 disabled:opacity-50 cursor-pointer"
                            title="Activate / Extend +30 days"
                          >
                            <CalendarPlus className="w-3 h-3" />
                            <span>+30d Paid</span>
                          </button>

                          {sub.isLegacy && (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleStartTrial(store)}
                              className="inline-flex items-center gap-1 rounded-md border border-sky-200 dark:border-sky-900 bg-sky-50 dark:bg-sky-950/40 px-2.5 py-1.5 text-[11px] font-semibold text-sky-800 dark:text-sky-300 hover:bg-sky-100 dark:hover:bg-sky-950/70 disabled:opacity-50 cursor-pointer"
                              title="Assign 14-day free trial"
                            >
                              <Sparkles className="w-3 h-3" />
                              <span>14d Trial</span>
                            </button>
                          )}

                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => openPlanEditor(store)}
                            className="inline-flex items-center gap-1 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                          >
                            <Edit3 className="w-3 h-3" />
                            <span>Plan</span>
                          </button>

                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleToggleSuspend(store)}
                            className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-[11px] font-semibold disabled:opacity-50 cursor-pointer ${
                              sub.isSuspended
                                ? 'border-emerald-200 dark:border-emerald-900 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/40'
                                : 'border-red-200 dark:border-red-900/70 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40'
                            }`}
                            title={sub.isSuspended ? 'Reactivate store' : 'Suspend store access'}
                          >
                            {sub.isSuspended ? (
                              <>
                                <Play className="w-3 h-3" />
                                <span>Activate</span>
                              </>
                            ) : (
                              <>
                                <Ban className="w-3 h-3" />
                                <span>Suspend</span>
                              </>
                            )}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Edit Plan & Limits Modal */}
      {editingStore && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 p-4 overflow-y-auto"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-lg rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 shadow-2xl my-auto space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <h3 className="text-base font-bold font-display text-slate-900 dark:text-slate-100 truncate">
                  Manage Plan — {editingStore.name}
                </h3>
                <p className="text-[11px] font-mono text-slate-500 dark:text-slate-400 mt-0.5">
                  ID: {editingStore.id}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setEditingStore(null)}
                className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                aria-label="Close plan editor"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={(e) => void handleSavePlan(e)} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                  Subscription Package Preset
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  {(Object.keys(PLAN_PRESETS) as PlanTier[]).map((tierKey) => {
                    const preset = PLAN_PRESETS[tierKey];
                    const selected = editPlanTier === tierKey;
                    return (
                      <button
                        key={tierKey}
                        type="button"
                        onClick={() => handleSelectPlanPreset(tierKey)}
                        className={`text-left rounded-lg border p-2.5 transition-colors cursor-pointer ${
                          selected
                            ? 'border-slate-900 dark:border-slate-100 bg-slate-50 dark:bg-slate-800'
                            : 'border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800/50'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1">
                          <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                            {preset.shortLabel}
                          </span>
                          <span className="text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                            {preset.monthlyFeePkr > 0 ? `PKR ${preset.monthlyFeePkr}` : 'Free'}
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                          {preset.maxCounters} counter · {preset.maxWaiters} waiters
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Subscription Status
                  </label>
                  <select
                    value={editStatus}
                    onChange={(e) => setEditStatus(e.target.value as SubscriptionStatus)}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100"
                  >
                    <option value="active">Active (Paid)</option>
                    <option value="trial">Trial (Free Evaluation)</option>
                    <option value="suspended">Suspended (Locked)</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Expiry Date
                  </label>
                  <input
                    type="date"
                    required
                    value={editExpiryDate}
                    onChange={(e) => setEditExpiryDate(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs font-mono text-slate-900 dark:text-slate-100"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-slate-500 dark:text-slate-400 mr-1">
                  Quick extend:
                </span>
                {[
                  { label: '+14 Days', days: 14 },
                  { label: '+30 Days', days: 30 },
                  { label: '+90 Days', days: 90 },
                  { label: '+1 Year', days: 365 },
                  { label: '+10 Years (VIP)', days: 3650 },
                ].map((btn) => (
                  <button
                    key={btn.label}
                    type="button"
                    onClick={() => addDaysToEditDate(btn.days)}
                    className="rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-2 py-1 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 cursor-pointer"
                  >
                    {btn.label}
                  </button>
                ))}
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Max Waiters
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={100}
                    value={editMaxWaiters}
                    onChange={(e) => setEditMaxWaiters(Number(e.target.value))}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Max Counters
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={25}
                    value={editMaxCounters}
                    onChange={(e) => setEditMaxCounters(Number(e.target.value))}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Fee (PKR/mo)
                  </label>
                  <input
                    type="number"
                    min={0}
                    max={1000000}
                    value={editMonthlyFeePkr}
                    onChange={(e) => setEditMonthlyFeePkr(Number(e.target.value))}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                <label className="flex items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={editAllowWaiterApp}
                    onChange={(e) => setEditAllowWaiterApp(e.target.checked)}
                    className="rounded border-slate-300"
                  />
                  <span>Allow Waiter Mobile App</span>
                </label>
                <label className="flex items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={editAllowCloudSync}
                    onChange={(e) => setEditAllowCloudSync(e.target.checked)}
                    className="rounded border-slate-300"
                  />
                  <span>Allow Live Cloud Sync</span>
                </label>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Owner Email (Reference)
                  </label>
                  <input
                    type="email"
                    maxLength={120}
                    value={editOwnerEmail}
                    onChange={(e) => setEditOwnerEmail(e.target.value)}
                    placeholder="owner@restaurant.com"
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs font-mono text-slate-900 dark:text-slate-100"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Billing / Payment Notes
                  </label>
                  <input
                    type="text"
                    maxLength={BLUEPRINT_LIMITS.BILLING_NOTES_MAX}
                    value={editBillingNotes}
                    onChange={(e) => setEditBillingNotes(e.target.value)}
                    placeholder="e.g., JazzCash paid 29 Nov"
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100"
                  />
                </div>
              </div>

              {editError && (
                <div className="rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 px-3 py-2 text-xs text-red-700 dark:text-red-300">
                  {editError}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setEditingStore(null)}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 px-4 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingEdit}
                  className="rounded-lg brand-bg px-4 py-2 text-xs font-semibold text-white disabled:opacity-50 cursor-pointer"
                >
                  {savingEdit ? 'Saving...' : 'Save Plan & Limits'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
