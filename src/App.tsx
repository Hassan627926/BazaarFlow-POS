import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getRedirectResult, onAuthStateChanged, signOut, type User } from 'firebase/auth';
import {
  AlertTriangle,
  Banknote,
  BarChart3,
  Barcode,
  Bell,
  BookUser,
  ChevronDown,
  Clock,
  KeyRound,
  LogOut,
  Menu,
  Monitor,
  Moon,
  Package,
  Plus,
  Printer,
  Receipt,
  Settings,
  ShieldCheck,
  ShoppingCart,
  Smartphone,
  Store,
  Sun,
  Truck,
  Users,
  UtensilsCrossed,
  Wallet,
  X,
} from 'lucide-react';
import {
  collection,
  doc,
  getDoc,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import {
  auth,
  commitFirestoreWrite,
  db,
  handleFirestoreError,
  markFirestoreOnline,
  OperationType,
  reportCollectionPendingWrites,
} from './firebase';
import {
  type AppTab,
  BLUEPRINT_LIMITS,
  type CashShift,
  type CounterAccess,
  type CounterPrintJob,
  type Customer,
  type CustomerLedgerEntry,
  type Employee,
  type Expense,
  type KotKitchenStatus,
  type KotTicket,
  type LockedEmployeeInfo,
  type PrintJob,
  type Product,
  type PurchaseBill,
  type ReturnRecord,
  type Sale,
  type StockLog,
  type StoreConfig,
  type Supplier,
  type SupplierPayment,
  type TableSession,
  type WaiterAccess,
} from './types';
import {
  formatMoney,
  formatSalePaymentLabel,
  generateSafeId,
  getSaleTenderBreakdown,
  getTodayDateKey,
  refreshApp,
  RESTAURANT_STARTER_PRODUCTS,
  RETAIL_STARTER_PRODUCTS,
} from './utils/posHelpers';
import { getReturnCashInflow, getReturnCashOutflow } from './utils/returnTransactions';
import {
  initKitchenAudioUnlock,
  playBillClearedChime,
  playKitchenBellChime,
  playOrderReadyChime,
  triggerReadyVibration,
} from './utils/soundAlert';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ExitConfirmModal } from './components/ExitConfirmModal';
import { OfflineIndicator } from './components/OfflineIndicator';
import { PWAInstallButton } from './components/PWAInstallButton';
import { SubscriptionLockPanel } from './components/SubscriptionLockPanel';
import type { NewStorePayload } from './components/StoreOnboardingModal';
import {
  cancelAppExit,
  performAppExit,
  useBackHandler,
  useRootBackController,
} from './hooks/useBackNavigation';
import { clearUserWarmCache, readWarmCache, writeWarmCache } from './utils/localCache';
import {
  createTrialStoreFields,
  evaluateStoreSubscription,
  formatSubscriptionDate,
  isSuperAdminEmail,
} from './utils/subscription';
import { initOfflineOutboxSync, subscribeOutboxSynced } from './utils/offlineOutbox';
import { isStoreFbrReady, reportSaleToFbrAndSyncFirestore } from './utils/fbrClient';
import {
  getTimestampMillis,
  isPermissionDeniedError,
  LIVE_WINDOW_LIMITS,
  mergeCreatedAtRecords,
  mergeSalesRecords,
  resolveStoreQueryScope,
  subscribeWithIndexFallback,
} from './utils/firestoreQueries';

const AuthScreen = lazy(() =>
  import('./components/AuthScreen').then((m) => ({ default: m.AuthScreen }))
);
const BillingView = lazy(() =>
  import('./components/BillingView').then((m) => ({ default: m.BillingView }))
);
const WaiterOrderView = lazy(() =>
  import('./components/WaiterOrderView').then((m) => ({ default: m.WaiterOrderView }))
);
const KitchenKotQueueView = lazy(() =>
  import('./components/KitchenKotQueueView').then((m) => ({ default: m.KitchenKotQueueView }))
);
const InventoryView = lazy(() =>
  import('./components/InventoryView').then((m) => ({ default: m.InventoryView }))
);
const BarcodeStudioView = lazy(() =>
  import('./components/BarcodeStudioView').then((m) => ({ default: m.BarcodeStudioView }))
);
const SalesHistoryView = lazy(() =>
  import('./components/SalesHistoryView').then((m) => ({ default: m.SalesHistoryView }))
);
const CustomerUdhaarView = lazy(() =>
  import('./components/CustomerUdhaarView').then((m) => ({ default: m.CustomerUdhaarView }))
);
const SuppliersAndPurchasesView = lazy(() =>
  import('./components/SuppliersAndPurchasesView').then((m) => ({
    default: m.SuppliersAndPurchasesView,
  }))
);
const CashAndExpensesView = lazy(() =>
  import('./components/CashAndExpensesView').then((m) => ({ default: m.CashAndExpensesView }))
);
const EmployeesView = lazy(() =>
  import('./components/EmployeesView').then((m) => ({ default: m.EmployeesView }))
);
const AnalyticsView = lazy(() =>
  import('./components/AnalyticsView').then((m) => ({ default: m.AnalyticsView }))
);
const SettingsView = lazy(() =>
  import('./components/SettingsView').then((m) => ({ default: m.SettingsView }))
);
const PrintModal = lazy(() =>
  import('./components/PrintModal').then((m) => ({ default: m.PrintModal }))
);
const StoreOnboardingModal = lazy(() =>
  import('./components/StoreOnboardingModal').then((m) => ({ default: m.StoreOnboardingModal }))
);
const PasswordSetupModal = lazy(() =>
  import('./components/PasswordSetupModal').then((m) => ({ default: m.PasswordSetupModal }))
);
const SuperAdminView = lazy(() =>
  import('./components/SuperAdminView').then((m) => ({ default: m.SuperAdminView }))
);

function FullScreenLoader({ label = 'Loading BazaarFlow POS...' }: { label?: string }) {
  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex items-center justify-center p-4">
      <div className="flex flex-col items-center gap-3 text-center">
        <div className="w-8 h-8 rounded-full border-2 border-slate-300 dark:border-slate-700 border-t-slate-900 dark:border-t-slate-100 animate-spin" />
        <div className="text-sm font-medium text-slate-600 dark:text-slate-300">{label}</div>
      </div>
    </div>
  );
}

function TabPanelLoader() {
  return (
    <div className="py-16 flex flex-col items-center justify-center gap-2.5 text-slate-500 dark:text-slate-400">
      <div className="w-6 h-6 rounded-full border-2 border-slate-300 dark:border-slate-700 border-t-slate-700 dark:border-t-slate-200 animate-spin" />
      <span className="text-xs font-medium">Loading section...</span>
    </div>
  );
}

function POSWorkspace() {
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);

  const [stores, setStores] = useState<StoreConfig[]>([]);
  const [storesLoaded, setStoresLoaded] = useState(false);
  const [activeStoreId, setActiveStoreId] = useState<string | null>(null);
  const [storeMenuOpen, setStoreMenuOpen] = useState(false);
  const [createStoreOpen, setCreateStoreOpen] = useState(false);

  const [products, setProducts] = useState<Product[]>([]);
  const [sales, setSales] = useState<Sale[]>([]);
  const [stockLogs, setStockLogs] = useState<StockLog[]>([]);
  const [tableSessions, setTableSessions] = useState<TableSession[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [customerLedger, setCustomerLedger] = useState<CustomerLedgerEntry[]>([]);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [purchaseBills, setPurchaseBills] = useState<PurchaseBill[]>([]);
  const [supplierPayments, setSupplierPayments] = useState<SupplierPayment[]>([]);
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [expenses, setExpenses] = useState<Expense[]>([]);
  const [returns, setReturns] = useState<ReturnRecord[]>([]);
  const [cashShifts, setCashShifts] = useState<CashShift[]>([]);
  const [kotTickets, setKotTickets] = useState<KotTicket[]>([]);
  const [counterPrintJobs, setCounterPrintJobs] = useState<CounterPrintJob[]>([]);
  const [printQueueError, setPrintQueueError] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<AppTab>(() => {
    if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('station') === 'kot') {
      return 'kot_queue';
    }
    return 'billing';
  });
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [printJob, setPrintJob] = useState<PrintJob | null>(null);
  const [boundaryError, setBoundaryError] = useState<Error | null>(null);

  // Live Kitchen KOT Sound & Window-Scoped Auto-Print Station state
  const [kotSoundEnabled, setKotSoundEnabled] = useState<boolean>(() => {
    if (typeof window === 'undefined') return true;
    const saved = window.localStorage.getItem('bazaarflow_kot_sound');
    return saved === null ? true : saved === '1';
  });
  const [kotAutoPrint, setKotAutoPrint] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    if (new URLSearchParams(window.location.search).get('station') === 'kot') return true;
    return window.sessionStorage.getItem('bazaarflow_kot_autoprint') === '1';
  });
  const [counterAutoPrint, setCounterAutoPrint] = useState<boolean>(() => {
    if (typeof window === 'undefined') return true;
    const saved = window.localStorage.getItem('bazaarflow_counter_autoprint');
    return saved === null ? true : saved === '1';
  });
  const kotSoundEnabledRef = useRef(kotSoundEnabled);
  const kotHydratedRef = useRef(false);
  const seenPendingKotIdsRef = useRef<Set<string>>(new Set());
  const ownerReadyHydratedRef = useRef(false);
  const seenOwnerReadyKotIdsRef = useRef<Set<string>>(new Set());
  const autoDispatchedKotIdsRef = useRef<Set<string>>(new Set());
  const counterPrintHydratedRef = useRef(false);
  const seenPendingCounterPrintIdsRef = useRef<Set<string>>(new Set());
  const autoDispatchedCounterPrintIdsRef = useRef<Set<string>>(new Set());
  const salesHydratedRef = useRef(false);
  const seenWaiterBillIdsRef = useRef<Set<string>>(new Set());
  const [recentWaiterBills, setRecentWaiterBills] = useState<Sale[]>([]);
  const activeTabRef = useRef<AppTab>(activeTab);
  const tabHistoryRef = useRef<AppTab[]>([]);
  const prevTabRef = useRef<AppTab>(activeTab);
  const poppingTabHistoryRef = useRef(false);
  const [exitConfirmOpen, setExitConfirmOpen] = useState(false);
  const [exitBlockedNotice, setExitBlockedNotice] = useState(false);

  useEffect(() => {
    activeTabRef.current = activeTab;
  }, [activeTab]);

  useEffect(() => {
    const prev = prevTabRef.current;
    prevTabRef.current = activeTab;
    if (poppingTabHistoryRef.current) {
      poppingTabHistoryRef.current = false;
      return;
    }
    if (activeTab === 'billing') {
      tabHistoryRef.current = [];
      return;
    }
    if (prev !== activeTab) {
      const stack = tabHistoryRef.current;
      if (stack[stack.length - 1] !== prev) {
        stack.push(prev);
        if (stack.length > 20) stack.shift();
      }
    }
  }, [activeTab]);

  useRootBackController(() => {
    setExitBlockedNotice(false);
    setExitConfirmOpen(true);
  });

  const handleStayInApp = useCallback(() => {
    setExitConfirmOpen(false);
    setExitBlockedNotice(false);
    cancelAppExit();
  }, []);

  const handleConfirmAppExit = useCallback(() => {
    performAppExit(() => {
      setExitBlockedNotice(true);
    });
  }, []);

  useEffect(() => {
    const cleanupOutbox = initOfflineOutboxSync();
    initKitchenAudioUnlock();
    // Preload primary POS view chunk immediately in parallel with Firebase Auth
    if (typeof window !== 'undefined') {
      const qMode = new URLSearchParams(window.location.search).get('mode');
      const storedMode = window.sessionStorage.getItem('bazaarflow_login_mode');
      const initialMode =
        qMode === 'waiter' || qMode === 'counter'
          ? qMode
          : storedMode === 'waiter' || storedMode === 'counter'
          ? storedMode
          : 'owner';
      if (initialMode === 'waiter') {
        void import('./components/WaiterOrderView');
      } else {
        void import('./components/BillingView');
      }
    }
    return cleanupOutbox;
  }, []);

  useEffect(() => {
    kotSoundEnabledRef.current = kotSoundEnabled;
    if (typeof window !== 'undefined') {
      window.localStorage.setItem('bazaarflow_kot_sound', kotSoundEnabled ? '1' : '0');
    }
  }, [kotSoundEnabled]);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      window.sessionStorage.setItem('bazaarflow_kot_autoprint', kotAutoPrint ? '1' : '0');
    }
    if (!kotAutoPrint) {
      autoDispatchedKotIdsRef.current.clear();
    }
  }, [kotAutoPrint]);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem('bazaarflow_counter_autoprint', counterAutoPrint ? '1' : '0');
    }
    if (!counterAutoPrint) {
      autoDispatchedCounterPrintIdsRef.current.clear();
    }
  }, [counterAutoPrint]);

  // Portal login mode preference (Owner POS vs Counter POS vs Waiter Mobile)
  const [preferPortalMode, setPreferPortalMode] = useState<'owner' | 'counter' | 'waiter'>(() => {
    if (typeof window === 'undefined') return 'owner';
    const qMode = new URLSearchParams(window.location.search).get('mode');
    if (qMode === 'waiter' || qMode === 'counter') return qMode;
    const saved = window.sessionStorage.getItem('bazaarflow_login_mode');
    return saved === 'waiter' || saved === 'counter' ? saved : 'owner';
  });
  const preferWaiterMode = preferPortalMode === 'waiter';
  const preferCounterMode = preferPortalMode === 'counter';

  // Waiter Mobile App access state
  const [waiterGrants, setWaiterGrants] = useState<WaiterAccess[]>([]);
  const [waiterGrantsLoaded, setWaiterGrantsLoaded] = useState(false);
  const [waiterMemberReady, setWaiterMemberReady] = useState(false);
  const [waiterSyncError, setWaiterSyncError] = useState<string | null>(null);
  const [waiterStore, setWaiterStore] = useState<StoreConfig | null>(null);
  const [waiterProducts, setWaiterProducts] = useState<Product[]>([]);
  const [waiterTables, setWaiterTables] = useState<TableSession[]>([]);
  const [waiterKotTickets, setWaiterKotTickets] = useState<KotTicket[]>([]);
  const waiterKotHydratedRef = useRef(false);
  const seenWaiterReadyKotIdsRef = useRef<Set<string>>(new Set());

  // Counter Cashier POS access state
  const [counterGrants, setCounterGrants] = useState<CounterAccess[]>([]);
  const [counterGrantsLoaded, setCounterGrantsLoaded] = useState(false);
  const [counterMemberReady, setCounterMemberReady] = useState(false);
  const [counterSyncError, setCounterSyncError] = useState<string | null>(null);
  const [counterStore, setCounterStore] = useState<StoreConfig | null>(null);

  const storesLookupRef = useRef<Map<string, StoreConfig>>(new Map());
  useEffect(() => {
    const map = new Map<string, StoreConfig>();
    for (const s of stores) map.set(s.id, s);
    if (counterStore) map.set(counterStore.id, counterStore);
    if (waiterStore) map.set(waiterStore.id, waiterStore);
    storesLookupRef.current = map;
  }, [stores, counterStore, waiterStore]);

  useEffect(() => {
    return subscribeOutboxSynced((_entry, syncedSale) => {
      if (syncedSale.fbrStatus !== 'pending') return;
      const store = storesLookupRef.current.get(syncedSale.storeId);
      if (store && isStoreFbrReady(store)) {
        void reportSaleToFbrAndSyncFirestore({
          store,
          sale: syncedSale,
        }).catch(() => {
          // FBR failure can be retried from Sales History
        });
      }
    });
  }, []);

  // Post-sign-in Create/Change Password modal state
  const [passwordModalOpen, setPasswordModalOpen] = useState(false);
  const [passwordLinkedTick, setPasswordLinkedTick] = useState(0);

  const hasPasswordProvider = useMemo(() => {
    void passwordLinkedTick;
    const activeUser = auth.currentUser ?? user;
    if (!activeUser) return false;
    return activeUser.providerData.some((p) => p.providerId === 'password');
  }, [user, passwordLinkedTick]);

  const isSuperAdminUser = useMemo(() => isSuperAdminEmail(user?.email), [user?.email]);

  const onboardingRequired = Boolean(
    createStoreOpen ||
      (storesLoaded &&
        waiterGrantsLoaded &&
        counterGrantsLoaded &&
        stores.length === 0 &&
        !isSuperAdminUser &&
        !waiterGrants.some((g) => g.active) &&
        !counterGrants.some((g) => g.active) &&
        preferPortalMode === 'owner')
  );

  // Prompt user right after sign-in to create a password if they haven't linked Email/Password yet
  useEffect(() => {
    if (!authReady || !user || !user.email || !storesLoaded || !waiterGrantsLoaded || !counterGrantsLoaded) {
      return;
    }
    if (hasPasswordProvider || onboardingRequired) return;
    if (preferWaiterMode && !waiterGrants.some((g) => g.active)) return;
    if (preferCounterMode && !counterGrants.some((g) => g.active)) return;
    const dismissKey = `bazaarflow_pwd_prompt_dismissed_${user.uid}`;
    if (typeof window !== 'undefined' && window.sessionStorage.getItem(dismissKey) === '1') {
      return;
    }
    setPasswordModalOpen(true);
  }, [
    authReady,
    user,
    storesLoaded,
    waiterGrantsLoaded,
    counterGrantsLoaded,
    hasPasswordProvider,
    onboardingRequired,
    preferWaiterMode,
    preferCounterMode,
    waiterGrants,
    counterGrants,
  ]);

  const handleClosePasswordModal = () => {
    if (user && typeof window !== 'undefined') {
      window.sessionStorage.setItem(`bazaarflow_pwd_prompt_dismissed_${user.uid}`, '1');
    }
    setPasswordModalOpen(false);
  };

  const reportSnapshotError = (err: unknown, op: OperationType, path: string) => {
    try {
      handleFirestoreError(err, op, path);
    } catch (wrapped) {
      setBoundaryError(wrapped instanceof Error ? wrapped : new Error(String(wrapped)));
    }
  };

  const [darkMode, setDarkMode] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return window.localStorage.getItem('bazaarflow_theme') === 'dark';
  });

  // Sync dark mode class on <html>
  useEffect(() => {
    const root = document.documentElement;
    if (darkMode) {
      root.classList.add('dark');
      window.localStorage.setItem('bazaarflow_theme', 'dark');
    } else {
      root.classList.remove('dark');
      window.localStorage.setItem('bazaarflow_theme', 'light');
    }
  }, [darkMode]);

  // Listen to Firebase Auth (and recover any pending redirect sign-in)
  useEffect(() => {
    void getRedirectResult(auth)
      .then((res) => {
        if (res?.user) {
          setUser(res.user);
        }
      })
      .catch(() => {
        // Handled via normal auth state listener
      });

    let lastUid: string | null = null;
    const unsub = onAuthStateChanged(auth, (nextUser) => {
      setUser(nextUser);
      setAuthReady(true);
      if (nextUser) {
        lastUid = nextUser.uid;
        if (typeof window !== 'undefined') {
          const urlMode = new URLSearchParams(window.location.search).get('mode');
          const isSuper = isSuperAdminEmail(nextUser.email);
          if (isSuper && urlMode !== 'waiter' && urlMode !== 'counter') {
            window.sessionStorage.setItem('bazaarflow_login_mode', 'owner');
            setPreferPortalMode('owner');
          } else if (urlMode === 'waiter' || urlMode === 'counter') {
            setPreferPortalMode(urlMode);
          } else {
            const savedMode = window.sessionStorage.getItem('bazaarflow_login_mode');
            setPreferPortalMode(
              savedMode === 'waiter' || savedMode === 'counter' ? savedMode : 'owner'
            );
          }
        }
      } else {
        if (typeof window !== 'undefined') {
          window.sessionStorage.removeItem('bazaarflow_login_mode');
        }
        if (lastUid) {
          clearUserWarmCache(lastUid);
          lastUid = null;
        }
        setStores([]);
        setStoresLoaded(false);
        setActiveStoreId(null);
        setProducts([]);
        setSales([]);
        setStockLogs([]);
        setTableSessions([]);
        setCustomers([]);
        setCustomerLedger([]);
        setSuppliers([]);
        setPurchaseBills([]);
        setSupplierPayments([]);
        setEmployees([]);
        setExpenses([]);
        setReturns([]);
        setCashShifts([]);
        setKotTickets([]);
        setCounterPrintJobs([]);
        setPrintQueueError(null);
        setRecentWaiterBills([]);
        kotHydratedRef.current = false;
        seenPendingKotIdsRef.current.clear();
        ownerReadyHydratedRef.current = false;
        seenOwnerReadyKotIdsRef.current.clear();
        autoDispatchedKotIdsRef.current.clear();
        counterPrintHydratedRef.current = false;
        seenPendingCounterPrintIdsRef.current.clear();
        autoDispatchedCounterPrintIdsRef.current.clear();
        salesHydratedRef.current = false;
        seenWaiterBillIdsRef.current.clear();
        setWaiterGrants([]);
        setWaiterGrantsLoaded(false);
        setWaiterMemberReady(false);
        setWaiterSyncError(null);
        setWaiterStore(null);
        setWaiterProducts([]);
        setWaiterTables([]);
        setWaiterKotTickets([]);
        waiterKotHydratedRef.current = false;
        seenWaiterReadyKotIdsRef.current.clear();
        setCounterGrants([]);
        setCounterGrantsLoaded(false);
        setCounterMemberReady(false);
        setCounterSyncError(null);
        setCounterStore(null);
      }
    });
    return () => unsub();
  }, []);

  // Subscribe to owner's stores (with instant warm-cache hydration)
  useEffect(() => {
    if (!authReady || !user) return;

    const cachedStores = readWarmCache<StoreConfig[]>(`${user.uid}_stores`);
    if (cachedStores && cachedStores.length > 0) {
      setStores(cachedStores);
      setStoresLoaded(true);
      const savedId = window.localStorage.getItem('bazaarflow_active_store');
      setActiveStoreId((prev) => {
        if (prev && cachedStores.some((s) => s.id === prev)) return prev;
        if (savedId && cachedStores.some((s) => s.id === savedId)) return savedId;
        return cachedStores[0]?.id ?? null;
      });
    }

    const storesQuery = query(
      collection(db, 'stores'),
      where('ownerId', '==', user.uid),
      limit(LIVE_WINDOW_LIMITS.STORES)
    );
    const unsub = onSnapshot(
      storesQuery,
      (snap) => {
        if (snap.metadata.fromCache && snap.empty && cachedStores && cachedStores.length > 0) {
          return;
        }
        if (!snap.metadata.fromCache) {
          markFirestoreOnline();
        }
        reportCollectionPendingWrites(
          'stores',
          snap.docs.filter((d) => d.metadata.hasPendingWrites).length
        );
        const list: StoreConfig[] = snap.docs.map((d) => ({
          id: d.id,
          ...(d.data({ serverTimestamps: 'estimate' }) as Omit<StoreConfig, 'id'>),
        }));
        list.sort((a, b) => a.name.localeCompare(b.name));
        setStores(list);
        setStoresLoaded(true);
        window.setTimeout(() => writeWarmCache(`${user.uid}_stores`, list), 0);

        const savedId = window.localStorage.getItem('bazaarflow_active_store');
        setActiveStoreId((prev) => {
          if (prev && list.some((s) => s.id === prev)) return prev;
          if (savedId && list.some((s) => s.id === savedId)) return savedId;
          return list[0]?.id ?? null;
        });
      },
      (err) => {
        reportSnapshotError(err, OperationType.LIST, 'stores');
      }
    );
    return () => {
      reportCollectionPendingWrites('stores', 0);
      unsub();
    };
  }, [authReady, user]);

  // Subscribe to any Waiter Mobile Access grants assigned to this signed-in Google email
  useEffect(() => {
    if (!authReady || !user) return;
    const emailLower = user.email?.trim().toLowerCase() ?? '';
    if (!emailLower) {
      setWaiterGrants([]);
      setWaiterGrantsLoaded(true);
      return;
    }

    const cachedGrants = readWarmCache<WaiterAccess[]>(`${user.uid}_waiterGrants`);
    if (cachedGrants) {
      setWaiterGrants(cachedGrants.filter((g) => g.active));
      setWaiterGrantsLoaded(true);
    }

    const grantsQuery = query(
      collection(db, 'waiterAccess'),
      where('waiterEmail', '==', emailLower),
      limit(LIVE_WINDOW_LIMITS.ACCESS_GRANTS)
    );
    const unsub = onSnapshot(
      grantsQuery,
      (snap) => {
        const list: WaiterAccess[] = snap.docs
          .map((d) => ({
            id: d.id,
            ...(d.data() as Omit<WaiterAccess, 'id'>),
          }))
          .filter((g) => g.active);
        setWaiterGrants(list);
        setWaiterGrantsLoaded(true);
        window.setTimeout(() => writeWarmCache(`${user.uid}_waiterGrants`, list), 0);
      },
      () => {
        if (!cachedGrants) {
          setWaiterGrants([]);
          setWaiterGrantsLoaded(true);
        }
      }
    );
    return () => unsub();
  }, [authReady, user]);

  // Subscribe to any Counter Cashier POS grants assigned to this signed-in email
  useEffect(() => {
    if (!authReady || !user) return;
    const emailLower = user.email?.trim().toLowerCase() ?? '';
    if (!emailLower) {
      setCounterGrants([]);
      setCounterGrantsLoaded(true);
      return;
    }

    const cachedGrants = readWarmCache<CounterAccess[]>(`${user.uid}_counterGrants`);
    if (cachedGrants) {
      setCounterGrants(cachedGrants.filter((g) => g.active));
      setCounterGrantsLoaded(true);
    }

    const grantsQuery = query(
      collection(db, 'counterAccess'),
      where('counterEmail', '==', emailLower),
      limit(LIVE_WINDOW_LIMITS.ACCESS_GRANTS)
    );
    const unsub = onSnapshot(
      grantsQuery,
      (snap) => {
        const list: CounterAccess[] = snap.docs
          .map((d) => ({
            id: d.id,
            ...(d.data() as Omit<CounterAccess, 'id'>),
          }))
          .filter((g) => g.active);
        setCounterGrants(list);
        setCounterGrantsLoaded(true);
        window.setTimeout(() => writeWarmCache(`${user.uid}_counterGrants`, list), 0);
      },
      () => {
        if (!cachedGrants) {
          setCounterGrants([]);
          setCounterGrantsLoaded(true);
        }
      }
    );
    return () => unsub();
  }, [authReady, user]);

  const activeWaiterGrant = useMemo(
    () => waiterGrants.find((g) => g.active) ?? null,
    [waiterGrants]
  );
  const activeCounterGrant = useMemo(
    () => counterGrants.find((g) => g.active) ?? null,
    [counterGrants]
  );

  const isStandaloneWaiterMode = useMemo(() => {
    if (!activeWaiterGrant) return false;
    if (preferWaiterMode) return true;
    if (preferCounterMode && activeCounterGrant) return false;
    return !isSuperAdminUser && storesLoaded && stores.length === 0 && !activeCounterGrant;
  }, [
    activeWaiterGrant,
    activeCounterGrant,
    preferWaiterMode,
    preferCounterMode,
    isSuperAdminUser,
    storesLoaded,
    stores.length,
  ]);

  const isStandaloneCounterMode = useMemo(() => {
    if (!activeCounterGrant || isStandaloneWaiterMode) return false;
    if (preferCounterMode) return true;
    return !isSuperAdminUser && storesLoaded && stores.length === 0;
  }, [
    activeCounterGrant,
    isStandaloneWaiterMode,
    preferCounterMode,
    isSuperAdminUser,
    storesLoaded,
    stores.length,
  ]);

  const handleSwitchToOwnerMode = useCallback(() => {
    if (typeof window !== 'undefined') {
      window.sessionStorage.setItem('bazaarflow_login_mode', 'owner');
      const params = new URLSearchParams(window.location.search);
      const qMode = params.get('mode');
      if (qMode === 'waiter' || qMode === 'counter') {
        params.delete('mode');
        const nextQuery = params.toString();
        const nextUrl = `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ''}${window.location.hash}`;
        window.history.replaceState(window.history.state, '', nextUrl);
      }
    }
    setPreferPortalMode('owner');
    if (isSuperAdminUser && stores.length === 0) {
      setActiveTab('super_admin');
    }
  }, [isSuperAdminUser, stores.length]);

  // Bind /stores/{storeId}/waiterMembers/{user.uid} when entering standalone Waiter Mobile App
  useEffect(() => {
    if (!isStandaloneWaiterMode || !user || !user.email || !activeWaiterGrant) {
      setWaiterMemberReady(false);
      setWaiterSyncError(null);
      return;
    }

    let cancelled = false;
    const storeId = activeWaiterGrant.storeId;
    const boundCacheKey = `bf_waiter_bound_${storeId}_${user.uid}_${activeWaiterGrant.id}`;
    const hasCachedBinding =
      typeof window !== 'undefined' && window.localStorage.getItem(boundCacheKey) === '1';

    // Let returning waiters hydrate store/menu/tables in parallel instead of blocking on a serial getDoc
    setWaiterMemberReady(hasCachedBinding);
    setWaiterSyncError(null);

    const bindMember = async () => {
      if (hasCachedBinding && typeof navigator !== 'undefined' && !navigator.onLine) {
        if (!cancelled) {
          setWaiterMemberReady(true);
        }
        return;
      }

      const memberRef = doc(db, 'stores', storeId, 'waiterMembers', user.uid);
      const emailLower = user.email!.trim().toLowerCase();
      try {
        const snap = await getDoc(memberRef);
        if (snap.exists()) {
          const data = snap.data();
          const alreadySynced =
            data?.active === true &&
            data?.accessId === activeWaiterGrant.id &&
            data?.employeeId === activeWaiterGrant.employeeId &&
            data?.waiterEmail === emailLower;
          if (!alreadySynced) {
            await commitFirestoreWrite(() =>
              updateDoc(memberRef, {
                accessId: activeWaiterGrant.id,
                employeeId: activeWaiterGrant.employeeId,
                employeeName: activeWaiterGrant.employeeName,
                waiterEmail: emailLower,
                active: true,
                updatedAt: serverTimestamp(),
              })
            );
          }
        } else {
          await commitFirestoreWrite(() =>
            setDoc(memberRef, {
              ownerId: activeWaiterGrant.ownerId,
              storeId,
              accessId: activeWaiterGrant.id,
              employeeId: activeWaiterGrant.employeeId,
              employeeName: activeWaiterGrant.employeeName,
              waiterUid: user.uid,
              waiterEmail: emailLower,
              active: true,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            })
          );
        }
        if (typeof window !== 'undefined') {
          window.localStorage.setItem(boundCacheKey, '1');
        }
        if (!cancelled) {
          setWaiterMemberReady(true);
        }
      } catch (err) {
        const rawMsg =
          err instanceof Error ? err.message : 'Unable to activate waiter mobile session.';
        const isOfflineErr =
          (typeof navigator !== 'undefined' && !navigator.onLine) ||
          rawMsg.toLowerCase().includes('offline') ||
          rawMsg.toLowerCase().includes('unavailable');
        if (hasCachedBinding && isOfflineErr) {
          if (!cancelled) {
            setWaiterMemberReady(true);
          }
          return;
        }
        if (typeof window !== 'undefined') {
          window.localStorage.removeItem(boundCacheKey);
        }
        if (!cancelled) {
          setWaiterMemberReady(false);
          setWaiterSyncError(
            rawMsg.toLowerCase().includes('permission')
              ? 'First-time waiter activation requires Google Sign-In once (or ask your restaurant owner to create your Waiter Account directly inside Owner POS → Employees / Staff).'
              : rawMsg
          );
        }
      }
    };

    void bindMember();
    return () => {
      cancelled = true;
    };
  }, [isStandaloneWaiterMode, user, activeWaiterGrant]);

  // Subscribe to store, menu products, live tables, and kitchen KOT status in standalone Waiter Mobile Mode
  useEffect(() => {
    if (!isStandaloneWaiterMode || !waiterMemberReady || !activeWaiterGrant || !user) {
      setWaiterStore(null);
      setWaiterProducts([]);
      setWaiterTables([]);
      setWaiterKotTickets([]);
      waiterKotHydratedRef.current = false;
      seenWaiterReadyKotIdsRef.current.clear();
      return;
    }

    const storeId = activeWaiterGrant.storeId;
    const wPrefix = `${user.uid}_w_${storeId}`;
    const cachedWStore = readWarmCache<StoreConfig>(`${wPrefix}_store`);
    const cachedWProducts = readWarmCache<Product[]>(`${wPrefix}_products`);
    const cachedWTables = readWarmCache<TableSession[]>(`${wPrefix}_tables`);
    const cachedWKot = readWarmCache<KotTicket[]>(`${wPrefix}_kotQueue`);

    if (cachedWStore) {
      setWaiterStore(cachedWStore);
      document.documentElement.style.setProperty('--brand-primary', cachedWStore.primaryColor);
      document.documentElement.style.setProperty('--brand-accent', cachedWStore.accentColor);
    }
    if (cachedWProducts) setWaiterProducts(cachedWProducts);
    if (cachedWTables) setWaiterTables(cachedWTables);
    if (cachedWKot) setWaiterKotTickets(cachedWKot);

    const productsPath = `stores/${storeId}/products`;
    const tablesPath = `stores/${storeId}/tables`;
    const kotQueuePath = `stores/${storeId}/kotQueue`;

    waiterKotHydratedRef.current = false;
    seenWaiterReadyKotIdsRef.current.clear();

    const unsubStore = onSnapshot(
      doc(db, 'stores', storeId),
      (snap) => {
        if (!snap.metadata.fromCache) {
          markFirestoreOnline();
        }
        if (snap.exists()) {
          const cfg: StoreConfig = {
            id: snap.id,
            ...(snap.data({ serverTimestamps: 'estimate' }) as Omit<StoreConfig, 'id'>),
          };
          setWaiterStore(cfg);
          document.documentElement.style.setProperty('--brand-primary', cfg.primaryColor);
          document.documentElement.style.setProperty('--brand-accent', cfg.accentColor);
          window.setTimeout(() => writeWarmCache(`${wPrefix}_store`, cfg), 0);
        } else if (!snap.metadata.fromCache || !cachedWStore) {
          setWaiterStore(null);
        }
      },
      (err) => {
        setWaiterSyncError(
          err instanceof Error ? err.message : 'Access to restaurant workspace was revoked.'
        );
      }
    );

    const unsubProducts = onSnapshot(
      query(
        collection(db, productsPath),
        where('storeId', '==', storeId),
        limit(LIVE_WINDOW_LIMITS.PRODUCTS)
      ),
      (snap) => {
        if (snap.metadata.fromCache && snap.empty && cachedWProducts && cachedWProducts.length > 0) {
          return;
        }
        if (!snap.metadata.fromCache) {
          markFirestoreOnline();
        }
        reportCollectionPendingWrites(
          'waiter_products',
          snap.docs.filter((d) => d.metadata.hasPendingWrites).length
        );
        const list: Product[] = snap.docs.map((d) => ({
          id: d.id,
          ...(d.data({ serverTimestamps: 'estimate' }) as Omit<Product, 'id'>),
        }));
        list.sort((a, b) => a.name.localeCompare(b.name));
        setWaiterProducts(list);
        window.setTimeout(() => writeWarmCache(`${wPrefix}_products`, list), 0);
      },
      (err) => {
        setWaiterSyncError(
          err instanceof Error ? err.message : 'Unable to load restaurant menu.'
        );
      }
    );

    const unsubTables = onSnapshot(
      query(
        collection(db, tablesPath),
        where('storeId', '==', storeId),
        limit(LIVE_WINDOW_LIMITS.TABLES)
      ),
      (snap) => {
        reportCollectionPendingWrites(
          'waiter_tables',
          snap.docs.filter((d) => d.metadata.hasPendingWrites).length
        );
        const list: TableSession[] = snap.docs.map((d) => ({
          id: d.id,
          ...(d.data({ serverTimestamps: 'estimate' }) as Omit<TableSession, 'id'>),
        }));
        list.sort((a, b) => Number(a.tableNumber) - Number(b.tableNumber));
        setWaiterTables(list);
        window.setTimeout(() => writeWarmCache(`${wPrefix}_tables`, list), 0);
      },
      (err) => {
        setWaiterSyncError(
          err instanceof Error ? err.message : 'Unable to load live tables.'
        );
      }
    );

    const unsubKotQueue = subscribeWithIndexFallback({
      label: 'waiter kotQueue',
      primaryQuery: query(
        collection(db, kotQueuePath),
        where('storeId', '==', storeId),
        orderBy('createdAt', 'desc'),
        limit(LIVE_WINDOW_LIMITS.KOT_QUEUE)
      ),
      fallbackQuery: query(
        collection(db, kotQueuePath),
        where('storeId', '==', storeId),
        limit(150)
      ),
      onNext: (snap) => {
        reportCollectionPendingWrites(
          'waiter_kot',
          snap.docs.filter((d) => d.metadata.hasPendingWrites).length
        );
        const list: KotTicket[] = snap.docs
          .map((d) => ({
            id: d.id,
            ...(d.data({ serverTimestamps: 'estimate' }) as Omit<KotTicket, 'id'>),
          }))
          .sort((a, b) => getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt))
          .slice(0, LIVE_WINDOW_LIMITS.KOT_QUEUE);
        setWaiterKotTickets(list);
        window.setTimeout(() => writeWarmCache(`${wPrefix}_kotQueue`, list), 0);

        const readyIds = new Set(
          list
            .filter((t) => t.ticketKind !== 'reprint' && t.kitchenStatus === 'ready')
            .map((t) => t.id)
        );
        if (!waiterKotHydratedRef.current) {
          seenWaiterReadyKotIdsRef.current = readyIds;
          waiterKotHydratedRef.current = true;
        } else {
          let hasNewReady = false;
          for (const id of readyIds) {
            if (!seenWaiterReadyKotIdsRef.current.has(id)) {
              hasNewReady = true;
              break;
            }
          }
          seenWaiterReadyKotIdsRef.current = readyIds;
          if (hasNewReady) {
            if (kotSoundEnabledRef.current) {
              void playOrderReadyChime();
            }
            triggerReadyVibration();
          }
        }
      },
      onError: () => {
        setWaiterKotTickets([]);
      },
    });

    return () => {
      reportCollectionPendingWrites('waiter_products', 0);
      reportCollectionPendingWrites('waiter_tables', 0);
      reportCollectionPendingWrites('waiter_kot', 0);
      unsubStore();
      unsubProducts();
      unsubTables();
      unsubKotQueue();
    };
  }, [isStandaloneWaiterMode, waiterMemberReady, activeWaiterGrant, user]);

  // Bind /stores/{storeId}/counterMembers/{user.uid} & subscribe to Counter Store config
  useEffect(() => {
    if (!isStandaloneCounterMode || !user || !user.email || !activeCounterGrant) {
      setCounterMemberReady(false);
      setCounterSyncError(null);
      setCounterStore(null);
      return;
    }

    let cancelled = false;
    const storeId = activeCounterGrant.storeId;
    const cPrefix = `${user.uid}_c_${storeId}`;
    const boundCacheKey = `bf_counter_bound_${storeId}_${user.uid}_${activeCounterGrant.id}`;
    const hasCachedBinding =
      typeof window !== 'undefined' && window.localStorage.getItem(boundCacheKey) === '1';

    setCounterMemberReady(hasCachedBinding);
    setCounterSyncError(null);

    const cachedCStore = readWarmCache<StoreConfig>(`${cPrefix}_store`);
    if (cachedCStore) {
      setCounterStore(cachedCStore);
      document.documentElement.style.setProperty('--brand-primary', cachedCStore.primaryColor);
      document.documentElement.style.setProperty('--brand-accent', cachedCStore.accentColor);
    }

    const bindCounterMember = async () => {
      if (hasCachedBinding && typeof navigator !== 'undefined' && !navigator.onLine) {
        if (!cancelled) {
          setCounterMemberReady(true);
        }
        return;
      }

      const memberRef = doc(db, 'stores', storeId, 'counterMembers', user.uid);
      const emailLower = user.email!.trim().toLowerCase();
      try {
        const snap = await getDoc(memberRef);
        if (snap.exists()) {
          const data = snap.data();
          const alreadySynced =
            data?.active === true &&
            data?.accessId === activeCounterGrant.id &&
            data?.employeeId === activeCounterGrant.employeeId &&
            data?.counterEmail === emailLower;
          if (!alreadySynced) {
            await commitFirestoreWrite(() =>
              updateDoc(memberRef, {
                accessId: activeCounterGrant.id,
                employeeId: activeCounterGrant.employeeId,
                employeeName: activeCounterGrant.employeeName,
                counterEmail: emailLower,
                active: true,
                updatedAt: serverTimestamp(),
              })
            );
          }
        } else {
          await commitFirestoreWrite(() =>
            setDoc(memberRef, {
              ownerId: activeCounterGrant.ownerId,
              storeId,
              accessId: activeCounterGrant.id,
              employeeId: activeCounterGrant.employeeId,
              employeeName: activeCounterGrant.employeeName,
              counterUid: user.uid,
              counterEmail: emailLower,
              active: true,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            })
          );
        }
        if (typeof window !== 'undefined') {
          window.localStorage.setItem(boundCacheKey, '1');
        }
        if (!cancelled) {
          setCounterMemberReady(true);
        }
      } catch (err) {
        const rawMsg =
          err instanceof Error ? err.message : 'Unable to activate Counter POS session.';
        const isOfflineErr =
          (typeof navigator !== 'undefined' && !navigator.onLine) ||
          rawMsg.toLowerCase().includes('offline') ||
          rawMsg.toLowerCase().includes('unavailable');
        if (hasCachedBinding && isOfflineErr) {
          if (!cancelled) {
            setCounterMemberReady(true);
          }
          return;
        }
        if (typeof window !== 'undefined') {
          window.localStorage.removeItem(boundCacheKey);
        }
        if (!cancelled) {
          setCounterMemberReady(false);
          setCounterSyncError(
            rawMsg.toLowerCase().includes('permission')
              ? 'First-time cashier activation requires Google Sign-In once (or ask your store owner to create your Cashier Account directly inside Owner POS → Employees / Staff).'
              : rawMsg
          );
        }
      }
    };

    void bindCounterMember();

    const unsubCounterStore = onSnapshot(
      doc(db, 'stores', storeId),
      (snap) => {
        if (!snap.metadata.fromCache) {
          markFirestoreOnline();
        }
        if (snap.exists()) {
          const cfg: StoreConfig = {
            id: snap.id,
            ...(snap.data({ serverTimestamps: 'estimate' }) as Omit<StoreConfig, 'id'>),
          };
          setCounterStore(cfg);
          document.documentElement.style.setProperty('--brand-primary', cfg.primaryColor);
          document.documentElement.style.setProperty('--brand-accent', cfg.accentColor);
          window.setTimeout(() => writeWarmCache(`${cPrefix}_store`, cfg), 0);
        } else if (!snap.metadata.fromCache || !cachedCStore) {
          setCounterStore(null);
        }
      },
      (err) => {
        setCounterSyncError(
          err instanceof Error ? err.message : 'Access to store workspace was revoked.'
        );
      }
    );

    return () => {
      cancelled = true;
      unsubCounterStore();
    };
  }, [isStandaloneCounterMode, user, activeCounterGrant]);

  const activeStore = useMemo(
    () => stores.find((s) => s.id === activeStoreId) ?? null,
    [stores, activeStoreId]
  );

  const [subEvalNowTick, setSubEvalNowTick] = useState<number>(() => Date.now());
  const [liveTodayKey, setLiveTodayKey] = useState<string>(() => getTodayDateKey());
  useEffect(() => {
    const refreshTick = () => {
      setSubEvalNowTick(Date.now());
      const currentKey = getTodayDateKey();
      setLiveTodayKey((prev) => (prev === currentKey ? prev : currentKey));
    };
    const timer = window.setInterval(refreshTick, 60_000);
    const onVisibility = () => {
      if (!document.hidden) refreshTick();
    };
    window.addEventListener('focus', refreshTick);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refreshTick);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  const workspaceStore = isStandaloneCounterMode ? counterStore : activeStore;
  const workspaceStoreId = workspaceStore?.id ?? null;
  const workspaceOwnerId = workspaceStore?.ownerId ?? user?.uid ?? '';
  const activeStoreSub = useMemo(
    () => evaluateStoreSubscription(activeStore, subEvalNowTick),
    [activeStore, subEvalNowTick]
  );
  const waiterStoreSub = useMemo(
    () => evaluateStoreSubscription(waiterStore, subEvalNowTick),
    [waiterStore, subEvalNowTick]
  );
  const counterStoreSub = useMemo(
    () => evaluateStoreSubscription(counterStore, subEvalNowTick),
    [counterStore, subEvalNowTick]
  );
  const workspaceStoreSub = isStandaloneCounterMode ? counterStoreSub : activeStoreSub;
  const lockedCounterEmployee: LockedEmployeeInfo | null = useMemo(
    () =>
      isStandaloneCounterMode && activeCounterGrant
        ? { id: activeCounterGrant.employeeId, name: activeCounterGrant.employeeName }
        : null,
    [isStandaloneCounterMode, activeCounterGrant]
  );

  useEffect(() => {
    if (
      isSuperAdminUser &&
      storesLoaded &&
      stores.length === 0 &&
      !isStandaloneCounterMode &&
      !isStandaloneWaiterMode &&
      activeTab === 'billing'
    ) {
      setActiveTab('super_admin');
    }
  }, [
    isSuperAdminUser,
    storesLoaded,
    stores.length,
    isStandaloneCounterMode,
    isStandaloneWaiterMode,
    activeTab,
  ]);

  // Persist selected store (Owner mode) and apply dynamic Brand CSS custom properties & role/mode tab guards
  useEffect(() => {
    if (!workspaceStore || isStandaloneWaiterMode) return;
    if (!isStandaloneCounterMode) {
      window.localStorage.setItem('bazaarflow_active_store', workspaceStore.id);
    }
    document.documentElement.style.setProperty('--brand-primary', workspaceStore.primaryColor);
    document.documentElement.style.setProperty('--brand-accent', workspaceStore.accentColor);

    if (isStandaloneCounterMode) {
      const allowedCounterTabs = new Set<AppTab>(['billing', 'sales']);
      if (workspaceStore.businessType === 'restaurant') {
        allowedCounterTabs.add('waiter');
        allowedCounterTabs.add('kot_queue');
      } else {
        allowedCounterTabs.add('barcodes');
      }
      if (activeCounterGrant?.canManageCustomers !== false) {
        allowedCounterTabs.add('customers');
      }
      if (activeCounterGrant?.canManageDrawer !== false) {
        allowedCounterTabs.add('cash_expenses');
      }
      if (!allowedCounterTabs.has(activeTab)) {
        setActiveTab('billing');
      }
      return;
    }

    // Ensure Restaurant stores never stay on Retail-only Barcode tab, and Retail stores never stay on Restaurant-only tabs
    if (workspaceStore.businessType === 'restaurant' && activeTab === 'barcodes') {
      setActiveTab('billing');
    } else if (
      workspaceStore.businessType === 'retail' &&
      (activeTab === 'waiter' || activeTab === 'kot_queue')
    ) {
      setActiveTab('billing');
    }
  }, [
    workspaceStore,
    activeTab,
    isStandaloneWaiterMode,
    isStandaloneCounterMode,
    activeCounterGrant,
  ]);

  const workspaceBusinessType = workspaceStore?.businessType ?? null;
  const counterQueryReady = !isStandaloneCounterMode || counterMemberReady;

  // Subscribe to core active store collections (products, employees) with instant warm-cache hydration
  useEffect(() => {
    if (!user || !workspaceStoreId || isStandaloneWaiterMode || !counterQueryReady) {
      setProducts([]);
      setEmployees([]);
      return;
    }

    const cachePrefix = `${user.uid}_${workspaceStoreId}`;
    const queryConstraint = isStandaloneCounterMode
      ? where('storeId', '==', workspaceStoreId)
      : where('ownerId', '==', user.uid);
    const cachedProducts = readWarmCache<Product[]>(`${cachePrefix}_products`);
    if (cachedProducts) setProducts(cachedProducts);

    const productsPath = `stores/${workspaceStoreId}/products`;
    const unsubProducts = onSnapshot(
      query(collection(db, productsPath), queryConstraint, limit(LIVE_WINDOW_LIMITS.PRODUCTS)),
      (snap) => {
        if (snap.metadata.fromCache && snap.empty && cachedProducts && cachedProducts.length > 0) {
          return;
        }
        reportCollectionPendingWrites(
          'products',
          snap.docs.filter((d) => d.metadata.hasPendingWrites).length
        );
        const list: Product[] = snap.docs.map((d) => ({
          id: d.id,
          ...(d.data({ serverTimestamps: 'estimate' }) as Omit<Product, 'id'>),
        }));
        list.sort((a, b) => a.name.localeCompare(b.name));
        setProducts(list);
        window.setTimeout(() => writeWarmCache(`${cachePrefix}_products`, list), 0);
      },
      (err) => reportSnapshotError(err, OperationType.LIST, productsPath)
    );

    let unsubEmployees: (() => void) | null = null;
    if (isStandaloneCounterMode) {
      // Counter Cashiers do not have access to read full Staff/Salary PII records
      setEmployees([]);
    } else {
      const cachedEmployees = readWarmCache<Employee[]>(`${cachePrefix}_employees`);
      if (cachedEmployees) setEmployees(cachedEmployees);
      const employeesPath = `stores/${workspaceStoreId}/employees`;
      unsubEmployees = onSnapshot(
        query(
          collection(db, employeesPath),
          where('ownerId', '==', user.uid),
          limit(LIVE_WINDOW_LIMITS.EMPLOYEES)
        ),
        (snap) => {
          if (snap.metadata.fromCache && snap.empty && cachedEmployees && cachedEmployees.length > 0) {
            return;
          }
          reportCollectionPendingWrites(
            'employees',
            snap.docs.filter((d) => d.metadata.hasPendingWrites).length
          );
          const list: Employee[] = snap.docs.map((d) => ({
            id: d.id,
            ...(d.data({ serverTimestamps: 'estimate' }) as Omit<Employee, 'id'>),
          }));
          list.sort((a, b) => a.name.localeCompare(b.name));
          setEmployees(list);
          window.setTimeout(() => writeWarmCache(`${cachePrefix}_employees`, list), 0);
        },
        (err) => reportSnapshotError(err, OperationType.LIST, employeesPath)
      );
    }

    return () => {
      reportCollectionPendingWrites('products', 0);
      reportCollectionPendingWrites('employees', 0);
      unsubProducts();
      unsubEmployees?.();
    };
  }, [user, workspaceStoreId, isStandaloneWaiterMode, isStandaloneCounterMode, counterQueryReady]);

  // Subscribe to sales ledger — defer slightly when booting on POS Billing so products & tables load at full speed
  const salesNeededImmediately =
    activeTab === 'sales' ||
    activeTab === 'cash_expenses' ||
    activeTab === 'analytics' ||
    activeTab === 'employees';

  useEffect(() => {
    if (!user || !workspaceStoreId || isStandaloneWaiterMode || !counterQueryReady) {
      setSales([]);
      setRecentWaiterBills([]);
      salesHydratedRef.current = false;
      seenWaiterBillIdsRef.current.clear();
      return;
    }

    salesHydratedRef.current = false;
    seenWaiterBillIdsRef.current.clear();
    setRecentWaiterBills([]);

    const cachePrefix = `${user.uid}_${workspaceStoreId}`;
    const queryConstraint = isStandaloneCounterMode
      ? where('storeId', '==', workspaceStoreId)
      : where('ownerId', '==', user.uid);
    const cachedRecentSales = readWarmCache<Sale[]>(`${cachePrefix}_recentSales`);
    if (cachedRecentSales) {
      setSales(cachedRecentSales);
    }

    let unsubTodaySales: (() => void) | null = null;
    let unsubRecentSales: (() => void) | null = null;
    let delayTimer: number | null = null;
    let disposed = false;

    let todaySalesSlice: Sale[] = [];
    let recentSalesSlice: Sale[] = [];
    let todayPendingCount = 0;
    let recentPendingCount = 0;
    let todayEmitted = false;
    let recentEmitted = false;

    const flushMergedSales = () => {
      reportCollectionPendingWrites('sales', Math.max(todayPendingCount, recentPendingCount));
      const merged = mergeSalesRecords(recentSalesSlice, todaySalesSlice);
      setSales(merged);
      window.setTimeout(() => writeWarmCache(`${cachePrefix}_recentSales`, merged.slice(0, 60)), 0);

      // Live Bell & Alert on Counter Laptop whenever a Waiter clears a Table Bill from Mobile
      const waiterBills = merged.filter(
        (s) => s.settledBy === 'waiter_mobile' && s.status === 'completed'
      );
      if (!salesHydratedRef.current) {
        if (todayEmitted && recentEmitted) {
          waiterBills.forEach((s) => seenWaiterBillIdsRef.current.add(s.id));
          salesHydratedRef.current = true;
        }
      } else {
        const newlyCleared: Sale[] = [];
        for (const s of waiterBills) {
          if (!seenWaiterBillIdsRef.current.has(s.id)) {
            seenWaiterBillIdsRef.current.add(s.id);
            newlyCleared.push(s);
          }
        }
        if (newlyCleared.length > 0) {
          setRecentWaiterBills((prev) => [...newlyCleared, ...prev].slice(0, 10));
          if (kotSoundEnabledRef.current) {
            void playBillClearedChime();
          }
        }
      }
    };

    const attachSalesListener = () => {
      if (disposed) return;
      const salesPath = `stores/${workspaceStoreId}/sales`;

      // Window A: ALL of today's sales stay live (for daily token sequence & active cash shift)
      unsubTodaySales = subscribeWithIndexFallback({
        label: 'sales (today)',
        primaryQuery: query(
          collection(db, salesPath),
          queryConstraint,
          where('dateKey', '==', liveTodayKey),
          orderBy('createdAt', 'desc'),
          limit(LIVE_WINDOW_LIMITS.SALES_TODAY)
        ),
        fallbackQuery: query(
          collection(db, salesPath),
          queryConstraint,
          limit(LIVE_WINDOW_LIMITS.SALES_TODAY)
        ),
        onNext: (snap) => {
          if (
            snap.metadata.fromCache &&
            snap.empty &&
            cachedRecentSales &&
            cachedRecentSales.length > 0
          ) {
            todayEmitted = true;
            return;
          }
          todayPendingCount = snap.docs.filter((d) => d.metadata.hasPendingWrites).length;
          todaySalesSlice = snap.docs
            .map((d) => ({
              id: d.id,
              ...(d.data({ serverTimestamps: 'estimate' }) as Omit<Sale, 'id'>),
            }))
            .filter((s) => s.dateKey === liveTodayKey);
          todayEmitted = true;
          flushMergedSales();
        },
        onError: (err) => reportSnapshotError(err, OperationType.LIST, salesPath),
      });

      // Window B: Most recent 60 bills across days (covers overnight shifts & recent history)
      unsubRecentSales = subscribeWithIndexFallback({
        label: 'sales (recent)',
        primaryQuery: query(
          collection(db, salesPath),
          queryConstraint,
          orderBy('createdAt', 'desc'),
          limit(LIVE_WINDOW_LIMITS.SALES_RECENT)
        ),
        fallbackQuery: query(collection(db, salesPath), queryConstraint, limit(250)),
        onNext: (snap) => {
          if (
            snap.metadata.fromCache &&
            snap.empty &&
            cachedRecentSales &&
            cachedRecentSales.length > 0
          ) {
            recentEmitted = true;
            return;
          }
          recentPendingCount = snap.docs.filter((d) => d.metadata.hasPendingWrites).length;
          recentSalesSlice = mergeSalesRecords(
            snap.docs.map((d) => ({
              id: d.id,
              ...(d.data({ serverTimestamps: 'estimate' }) as Omit<Sale, 'id'>),
            }))
          ).slice(0, LIVE_WINDOW_LIMITS.SALES_RECENT);
          recentEmitted = true;
          flushMergedSales();
        },
        onError: (err) => reportSnapshotError(err, OperationType.LIST, salesPath),
      });
    };

    if (salesNeededImmediately) {
      attachSalesListener();
    } else {
      delayTimer = window.setTimeout(attachSalesListener, 1100);
    }

    return () => {
      disposed = true;
      if (delayTimer !== null) window.clearTimeout(delayTimer);
      reportCollectionPendingWrites('sales', 0);
      unsubTodaySales?.();
      unsubRecentSales?.();
    };
  }, [
    user,
    workspaceStoreId,
    isStandaloneWaiterMode,
    isStandaloneCounterMode,
    counterQueryReady,
    salesNeededImmediately,
    liveTodayKey,
  ]);

  // Subscribe to tables, kotQueue & counter printQueue ONLY when active store is a restaurant
  useEffect(() => {
    if (
      !user ||
      !workspaceStoreId ||
      isStandaloneWaiterMode ||
      !counterQueryReady ||
      workspaceBusinessType !== 'restaurant'
    ) {
      setTableSessions([]);
      setKotTickets([]);
      setCounterPrintJobs([]);
      setPrintQueueError(null);
      kotHydratedRef.current = false;
      seenPendingKotIdsRef.current.clear();
      ownerReadyHydratedRef.current = false;
      seenOwnerReadyKotIdsRef.current.clear();
      autoDispatchedKotIdsRef.current.clear();
      counterPrintHydratedRef.current = false;
      seenPendingCounterPrintIdsRef.current.clear();
      autoDispatchedCounterPrintIdsRef.current.clear();
      return;
    }

    const cachePrefix = `${user.uid}_${workspaceStoreId}`;
    const queryConstraint = isStandaloneCounterMode
      ? where('storeId', '==', workspaceStoreId)
      : where('ownerId', '==', user.uid);
    const cachedTables = readWarmCache<TableSession[]>(`${cachePrefix}_tables`);
    const cachedKots = readWarmCache<KotTicket[]>(`${cachePrefix}_kotQueue`);
    if (cachedTables) setTableSessions(cachedTables);
    if (cachedKots) setKotTickets(cachedKots);

    kotHydratedRef.current = false;
    seenPendingKotIdsRef.current.clear();
    ownerReadyHydratedRef.current = false;
    seenOwnerReadyKotIdsRef.current.clear();
    autoDispatchedKotIdsRef.current.clear();

    const tablesPath = `stores/${workspaceStoreId}/tables`;
    const kotQueuePath = `stores/${workspaceStoreId}/kotQueue`;

    const unsubTables = onSnapshot(
      query(collection(db, tablesPath), queryConstraint, limit(LIVE_WINDOW_LIMITS.TABLES)),
      (snap) => {
        reportCollectionPendingWrites(
          'tables',
          snap.docs.filter((d) => d.metadata.hasPendingWrites).length
        );
        const list: TableSession[] = snap.docs.map((d) => ({
          id: d.id,
          ...(d.data({ serverTimestamps: 'estimate' }) as Omit<TableSession, 'id'>),
        }));
        list.sort((a, b) => Number(a.tableNumber) - Number(b.tableNumber));
        setTableSessions(list);
        window.setTimeout(() => writeWarmCache(`${cachePrefix}_tables`, list), 0);
      },
      (err) => reportSnapshotError(err, OperationType.LIST, tablesPath)
    );

    const unsubKotQueue = subscribeWithIndexFallback({
      label: 'kotQueue',
      primaryQuery: query(
        collection(db, kotQueuePath),
        queryConstraint,
        orderBy('createdAt', 'desc'),
        limit(LIVE_WINDOW_LIMITS.KOT_QUEUE)
      ),
      fallbackQuery: query(collection(db, kotQueuePath), queryConstraint, limit(150)),
      onNext: (snap) => {
        reportCollectionPendingWrites(
          'kotQueue',
          snap.docs.filter((d) => d.metadata.hasPendingWrites).length
        );
        const list: KotTicket[] = snap.docs
          .map((d) => ({
            id: d.id,
            ...(d.data({ serverTimestamps: 'estimate' }) as Omit<KotTicket, 'id'>),
          }))
          .sort((a, b) => getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt))
          .slice(0, LIVE_WINDOW_LIMITS.KOT_QUEUE);
        setKotTickets(list);
        window.setTimeout(() => writeWarmCache(`${cachePrefix}_kotQueue`, list), 0);

        const pendingList = list.filter((t) => t.status === 'pending');
        if (!kotHydratedRef.current) {
          pendingList.forEach((t) => seenPendingKotIdsRef.current.add(t.id));
          kotHydratedRef.current = true;
        } else {
          let hasNewPending = false;
          for (const t of pendingList) {
            if (!seenPendingKotIdsRef.current.has(t.id)) {
              seenPendingKotIdsRef.current.add(t.id);
              hasNewPending = true;
            }
          }
          if (hasNewPending && kotSoundEnabledRef.current) {
            void playKitchenBellChime();
          }
        }

        const ownerReadyIds = new Set(
          list
            .filter((t) => t.ticketKind !== 'reprint' && t.kitchenStatus === 'ready')
            .map((t) => t.id)
        );
        if (!ownerReadyHydratedRef.current) {
          seenOwnerReadyKotIdsRef.current = ownerReadyIds;
          ownerReadyHydratedRef.current = true;
        } else {
          let hasNewReady = false;
          for (const id of ownerReadyIds) {
            if (!seenOwnerReadyKotIdsRef.current.has(id)) {
              hasNewReady = true;
              break;
            }
          }
          seenOwnerReadyKotIdsRef.current = ownerReadyIds;
          if (hasNewReady && kotSoundEnabledRef.current && activeTabRef.current !== 'kot_queue') {
            void playOrderReadyChime();
          }
        }
      },
      onError: (err) => reportSnapshotError(err, OperationType.LIST, kotQueuePath),
    });

    const printQueuePath = `stores/${workspaceStoreId}/printQueue`;
    counterPrintHydratedRef.current = false;
    seenPendingCounterPrintIdsRef.current.clear();
    autoDispatchedCounterPrintIdsRef.current.clear();

    const unsubPrintQueue = subscribeWithIndexFallback({
      label: 'printQueue',
      primaryQuery: query(
        collection(db, printQueuePath),
        queryConstraint,
        orderBy('createdAt', 'desc'),
        limit(LIVE_WINDOW_LIMITS.PRINT_QUEUE)
      ),
      fallbackQuery: query(collection(db, printQueuePath), queryConstraint, limit(100)),
      onNext: (snap) => {
        setPrintQueueError(null);
        reportCollectionPendingWrites(
          'printQueue',
          snap.docs.filter((d) => d.metadata.hasPendingWrites).length
        );
        const list: CounterPrintJob[] = snap.docs
          .map((d) => ({
            id: d.id,
            ...(d.data({ serverTimestamps: 'estimate' }) as Omit<CounterPrintJob, 'id'>),
          }))
          .sort((a, b) => getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt))
          .slice(0, LIVE_WINDOW_LIMITS.PRINT_QUEUE);
        setCounterPrintJobs(list);

        const pendingReqs = list.filter((p) => p.status === 'pending');
        if (!counterPrintHydratedRef.current) {
          pendingReqs.forEach((p) => seenPendingCounterPrintIdsRef.current.add(p.id));
          counterPrintHydratedRef.current = true;
        } else {
          let hasNewRequest = false;
          for (const p of pendingReqs) {
            if (!seenPendingCounterPrintIdsRef.current.has(p.id)) {
              seenPendingCounterPrintIdsRef.current.add(p.id);
              hasNewRequest = true;
            }
          }
          if (hasNewRequest && kotSoundEnabledRef.current) {
            void playBillClearedChime();
          }
        }
      },
      onError: (err) => {
        setCounterPrintJobs([]);
        const msg = err instanceof Error ? err.message : String(err ?? '');
        setPrintQueueError(
          msg.toLowerCase().includes('permission')
            ? 'Counter Print Queue permission denied — publish the updated firestore.rules in Firebase Console → Firestore Database → Rules so waiter counter print requests reach this POS.'
            : msg || 'Unable to listen for waiter counter print requests.'
        );
      },
    });

    return () => {
      reportCollectionPendingWrites('tables', 0);
      reportCollectionPendingWrites('kotQueue', 0);
      reportCollectionPendingWrites('printQueue', 0);
      unsubTables();
      unsubKotQueue();
      unsubPrintQueue();
    };
  }, [user, workspaceStoreId, isStandaloneWaiterMode, isStandaloneCounterMode, counterQueryReady, workspaceBusinessType]);

  // Subscribe to customers across workspace (needed for POS Billing Udhaar, Sales void reversal, & Customer Khata)
  const customersNeededImmediately =
    activeTab === 'billing' || activeTab === 'customers' || activeTab === 'sales';

  useEffect(() => {
    if (!user || !workspaceStoreId || isStandaloneWaiterMode || !counterQueryReady) {
      setCustomers([]);
      return;
    }

    const cachePrefix = `${user.uid}_${workspaceStoreId}`;
    const queryConstraint = isStandaloneCounterMode
      ? where('storeId', '==', workspaceStoreId)
      : where('ownerId', '==', user.uid);
    const cachedCustomers = readWarmCache<Customer[]>(`${cachePrefix}_customers`);
    if (cachedCustomers) setCustomers(cachedCustomers);

    let unsubCustomers: (() => void) | null = null;
    let delayTimer: number | null = null;
    let disposed = false;

    const attachCustomersListener = () => {
      if (disposed) return;
      const customersPath = `stores/${workspaceStoreId}/customers`;
      unsubCustomers = subscribeWithIndexFallback({
        label: 'customers',
        primaryQuery: query(
          collection(db, customersPath),
          queryConstraint,
          orderBy('updatedAt', 'desc'),
          limit(LIVE_WINDOW_LIMITS.CUSTOMERS)
        ),
        fallbackQuery: query(
          collection(db, customersPath),
          queryConstraint,
          limit(LIVE_WINDOW_LIMITS.CUSTOMERS)
        ),
        onNext: (snap) => {
          if (
            snap.metadata.fromCache &&
            snap.empty &&
            cachedCustomers &&
            cachedCustomers.length > 0
          ) {
            return;
          }
          reportCollectionPendingWrites(
            'customers',
            snap.docs.filter((d) => d.metadata.hasPendingWrites).length
          );
          const list: Customer[] = snap.docs.map((d) => ({
            id: d.id,
            ...(d.data({ serverTimestamps: 'estimate' }) as Omit<Customer, 'id'>),
          }));
          list.sort((a, b) => a.name.localeCompare(b.name));
          setCustomers(list);
          window.setTimeout(() => writeWarmCache(`${cachePrefix}_customers`, list.slice(0, 150)), 0);
        },
        onError: (err) => reportSnapshotError(err, OperationType.LIST, customersPath),
      });
    };

    if (customersNeededImmediately) {
      attachCustomersListener();
    } else {
      delayTimer = window.setTimeout(attachCustomersListener, 850);
    }

    return () => {
      disposed = true;
      if (delayTimer !== null) window.clearTimeout(delayTimer);
      reportCollectionPendingWrites('customers', 0);
      unsubCustomers?.();
    };
  }, [user, workspaceStoreId, isStandaloneWaiterMode, isStandaloneCounterMode, counterQueryReady, customersNeededImmediately]);

  // Subscribe to customerLedger entries for Customer Khata, Cash Drawer Wasooli sync, & Analytics
  const ledgerNeededImmediately =
    activeTab === 'customers' || activeTab === 'cash_expenses' || activeTab === 'analytics';
  const counterCanReadCustomers =
    !isStandaloneCounterMode || activeCounterGrant?.canManageCustomers !== false;

  useEffect(() => {
    if (
      !user ||
      !workspaceStoreId ||
      isStandaloneWaiterMode ||
      !counterQueryReady ||
      !counterCanReadCustomers
    ) {
      setCustomerLedger([]);
      return;
    }

    const cachePrefix = `${user.uid}_${workspaceStoreId}`;
    const queryConstraint = isStandaloneCounterMode
      ? where('storeId', '==', workspaceStoreId)
      : where('ownerId', '==', user.uid);
    const cachedLedger = readWarmCache<CustomerLedgerEntry[]>(`${cachePrefix}_customerLedger`);
    if (cachedLedger) setCustomerLedger(cachedLedger);

    let unsubLedger: (() => void) | null = null;
    let delayTimer: number | null = null;
    let disposed = false;

    const attachLedgerListener = () => {
      if (disposed) return;
      const ledgerPath = `stores/${workspaceStoreId}/customerLedger`;
      unsubLedger = subscribeWithIndexFallback({
        label: 'customerLedger',
        primaryQuery: query(
          collection(db, ledgerPath),
          queryConstraint,
          orderBy('createdAt', 'desc'),
          limit(LIVE_WINDOW_LIMITS.CUSTOMER_LEDGER)
        ),
        fallbackQuery: query(collection(db, ledgerPath), queryConstraint, limit(300)),
        onNext: (snap) => {
          if (snap.metadata.fromCache && snap.empty && cachedLedger && cachedLedger.length > 0) {
            return;
          }
          reportCollectionPendingWrites(
            'customerLedger',
            snap.docs.filter((d) => d.metadata.hasPendingWrites).length
          );
          const list: CustomerLedgerEntry[] = snap.docs
            .map((d) => ({
              id: d.id,
              ...(d.data({ serverTimestamps: 'estimate' }) as Omit<CustomerLedgerEntry, 'id'>),
            }))
            .sort((a, b) => getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt))
            .slice(0, LIVE_WINDOW_LIMITS.CUSTOMER_LEDGER);
          setCustomerLedger(list);
          window.setTimeout(
            () => writeWarmCache(`${cachePrefix}_customerLedger`, list.slice(0, 120)),
            0
          );
        },
        onError: (err) => reportSnapshotError(err, OperationType.LIST, ledgerPath),
      });
    };

    if (ledgerNeededImmediately) {
      attachLedgerListener();
    } else {
      delayTimer = window.setTimeout(attachLedgerListener, 1250);
    }

    return () => {
      disposed = true;
      if (delayTimer !== null) window.clearTimeout(delayTimer);
      reportCollectionPendingWrites('customerLedger', 0);
      unsubLedger?.();
    };
  }, [
    user,
    workspaceStoreId,
    isStandaloneWaiterMode,
    isStandaloneCounterMode,
    counterQueryReady,
    counterCanReadCustomers,
    ledgerNeededImmediately,
  ]);

  // Defer stockLogs subscription until owner opens Inventory & Stock tab
  useEffect(() => {
    if (
      !user ||
      !workspaceStoreId ||
      isStandaloneWaiterMode ||
      isStandaloneCounterMode ||
      activeTab !== 'inventory'
    ) {
      setStockLogs([]);
      return;
    }

    const logsPath = `stores/${workspaceStoreId}/stockLogs`;
    const unsubLogs = subscribeWithIndexFallback({
      label: 'stockLogs',
      primaryQuery: query(
        collection(db, logsPath),
        where('ownerId', '==', user.uid),
        orderBy('createdAt', 'desc'),
        limit(LIVE_WINDOW_LIMITS.STOCK_LOGS)
      ),
      fallbackQuery: query(collection(db, logsPath), where('ownerId', '==', user.uid), limit(300)),
      onNext: (snap) => {
        reportCollectionPendingWrites(
          'stockLogs',
          snap.docs.filter((d) => d.metadata.hasPendingWrites).length
        );
        const list: StockLog[] = snap.docs
          .map((d) => ({
            id: d.id,
            ...(d.data({ serverTimestamps: 'estimate' }) as Omit<StockLog, 'id'>),
          }))
          .sort((a, b) => getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt))
          .slice(0, LIVE_WINDOW_LIMITS.STOCK_LOGS);
        setStockLogs(list);
      },
      onError: (err) => reportSnapshotError(err, OperationType.LIST, logsPath),
    });

    return () => {
      reportCollectionPendingWrites('stockLogs', 0);
      unsubLogs();
    };
  }, [user, workspaceStoreId, isStandaloneWaiterMode, isStandaloneCounterMode, activeTab]);

  // Subscribe to daily expenses and cash drawer shifts for workspace
  const cashExpensesNeededImmediately =
    activeTab === 'cash_expenses' || activeTab === 'analytics';
  const counterCanManageDrawer =
    !isStandaloneCounterMode || activeCounterGrant?.canManageDrawer !== false;

  useEffect(() => {
    if (
      !user ||
      !workspaceStoreId ||
      isStandaloneWaiterMode ||
      !counterQueryReady ||
      !counterCanManageDrawer
    ) {
      setExpenses([]);
      setCashShifts([]);
      return;
    }

    const cachePrefix = `${user.uid}_${workspaceStoreId}`;
    const queryConstraint = isStandaloneCounterMode
      ? where('storeId', '==', workspaceStoreId)
      : where('ownerId', '==', user.uid);
    const cachedExpenses = readWarmCache<Expense[]>(`${cachePrefix}_expenses`);
    const cachedShifts = readWarmCache<CashShift[]>(`${cachePrefix}_cashShifts`);
    if (cachedExpenses) setExpenses(cachedExpenses);
    if (cachedShifts) setCashShifts(cachedShifts);

    let unsubExpenses: (() => void) | null = null;
    let unsubShifts: (() => void) | null = null;
    let delayTimer: number | null = null;
    let disposed = false;

    const attachCashExpenseListeners = () => {
      if (disposed) return;
      const expensesPath = `stores/${workspaceStoreId}/expenses`;
      const shiftsPath = `stores/${workspaceStoreId}/cashShifts`;

      unsubExpenses = subscribeWithIndexFallback({
        label: 'expenses',
        primaryQuery: query(
          collection(db, expensesPath),
          queryConstraint,
          orderBy('dateKey', 'desc'),
          orderBy('createdAt', 'desc'),
          limit(LIVE_WINDOW_LIMITS.EXPENSES)
        ),
        fallbackQuery: query(collection(db, expensesPath), queryConstraint, limit(300)),
        onNext: (snap) => {
          if (
            snap.metadata.fromCache &&
            snap.empty &&
            cachedExpenses &&
            cachedExpenses.length > 0
          ) {
            return;
          }
          reportCollectionPendingWrites(
            'expenses',
            snap.docs.filter((d) => d.metadata.hasPendingWrites).length
          );
          const list: Expense[] = snap.docs
            .map((d) => ({
              id: d.id,
              ...(d.data({ serverTimestamps: 'estimate' }) as Omit<Expense, 'id'>),
            }))
            .sort((a, b) => {
              if (b.dateKey !== a.dateKey) return b.dateKey.localeCompare(a.dateKey);
              return getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt);
            })
            .slice(0, LIVE_WINDOW_LIMITS.EXPENSES);
          setExpenses(list);
          window.setTimeout(() => writeWarmCache(`${cachePrefix}_expenses`, list.slice(0, 80)), 0);
        },
        onError: (err) => reportSnapshotError(err, OperationType.LIST, expensesPath),
      });

      unsubShifts = subscribeWithIndexFallback({
        label: 'cashShifts',
        primaryQuery: query(
          collection(db, shiftsPath),
          queryConstraint,
          orderBy('openedAt', 'desc'),
          limit(LIVE_WINDOW_LIMITS.CASH_SHIFTS)
        ),
        fallbackQuery: query(collection(db, shiftsPath), queryConstraint, limit(100)),
        onNext: (snap) => {
          if (
            snap.metadata.fromCache &&
            snap.empty &&
            cachedShifts &&
            cachedShifts.length > 0
          ) {
            return;
          }
          reportCollectionPendingWrites(
            'cashShifts',
            snap.docs.filter((d) => d.metadata.hasPendingWrites).length
          );
          const list: CashShift[] = snap.docs
            .map((d) => ({
              id: d.id,
              ...(d.data({ serverTimestamps: 'estimate' }) as Omit<CashShift, 'id'>),
            }))
            .sort((a, b) => {
              if (a.status !== b.status) return a.status === 'open' ? -1 : 1;
              const tA = a.openedAt?.toMillis?.() ?? a.createdAt?.toMillis?.() ?? 0;
              const tB = b.openedAt?.toMillis?.() ?? b.createdAt?.toMillis?.() ?? 0;
              return tB - tA;
            })
            .slice(0, LIVE_WINDOW_LIMITS.CASH_SHIFTS);
          setCashShifts(list);
          window.setTimeout(() => writeWarmCache(`${cachePrefix}_cashShifts`, list.slice(0, 40)), 0);
        },
        onError: (err) => reportSnapshotError(err, OperationType.LIST, shiftsPath),
      });
    };

    if (cashExpensesNeededImmediately) {
      attachCashExpenseListeners();
    } else {
      delayTimer = window.setTimeout(attachCashExpenseListeners, 1150);
    }

    return () => {
      disposed = true;
      if (delayTimer !== null) window.clearTimeout(delayTimer);
      reportCollectionPendingWrites('expenses', 0);
      reportCollectionPendingWrites('cashShifts', 0);
      unsubExpenses?.();
      unsubShifts?.();
    };
  }, [
    user,
    workspaceStoreId,
    isStandaloneWaiterMode,
    isStandaloneCounterMode,
    counterQueryReady,
    counterCanManageDrawer,
    cashExpensesNeededImmediately,
  ]);

  // Subscribe to partial returns & exchange credit notes for workspace
  const returnsNeededImmediately =
    activeTab === 'sales' || activeTab === 'cash_expenses' || activeTab === 'analytics';

  useEffect(() => {
    if (!user || !workspaceStoreId || isStandaloneWaiterMode || !counterQueryReady) {
      setReturns([]);
      return;
    }

    const cachePrefix = `${user.uid}_${workspaceStoreId}`;
    const queryConstraint = isStandaloneCounterMode
      ? where('storeId', '==', workspaceStoreId)
      : where('ownerId', '==', user.uid);
    const cachedReturns = readWarmCache<ReturnRecord[]>(`${cachePrefix}_returns`);
    if (cachedReturns) setReturns(cachedReturns);

    let unsubReturns: (() => void) | null = null;
    let delayTimer: number | null = null;
    let disposed = false;

    const attachReturnsListener = () => {
      if (disposed) return;
      const returnsPath = `stores/${workspaceStoreId}/returns`;
      unsubReturns = subscribeWithIndexFallback({
        label: 'returns',
        primaryQuery: query(
          collection(db, returnsPath),
          queryConstraint,
          orderBy('createdAt', 'desc'),
          limit(LIVE_WINDOW_LIMITS.RETURNS)
        ),
        fallbackQuery: query(collection(db, returnsPath), queryConstraint, limit(250)),
        onNext: (snap) => {
          if (snap.metadata.fromCache && snap.empty && cachedReturns && cachedReturns.length > 0) {
            return;
          }
          reportCollectionPendingWrites(
            'returns',
            snap.docs.filter((d) => d.metadata.hasPendingWrites).length
          );
          const list = mergeCreatedAtRecords(
            snap.docs.map((d) => ({
              id: d.id,
              ...(d.data({ serverTimestamps: 'estimate' }) as Omit<ReturnRecord, 'id'>),
            }))
          ).slice(0, LIVE_WINDOW_LIMITS.RETURNS);
          setReturns(list);
          window.setTimeout(() => writeWarmCache(`${cachePrefix}_returns`, list.slice(0, 80)), 0);
        },
        onError: (err) => {
          if (isPermissionDeniedError(err)) {
            console.warn(
              '[Firestore] Returns listener permission denied — deploy updated firestore.rules & firestore.indexes.json to enable live returns sync.'
            );
            setReturns([]);
            reportCollectionPendingWrites('returns', 0);
            return;
          }
          reportSnapshotError(err, OperationType.LIST, returnsPath);
        },
      });
    };

    if (returnsNeededImmediately) {
      attachReturnsListener();
    } else {
      delayTimer = window.setTimeout(attachReturnsListener, 1200);
    }

    return () => {
      disposed = true;
      if (delayTimer !== null) window.clearTimeout(delayTimer);
      reportCollectionPendingWrites('returns', 0);
      unsubReturns?.();
    };
  }, [
    user,
    workspaceStoreId,
    isStandaloneWaiterMode,
    isStandaloneCounterMode,
    counterQueryReady,
    returnsNeededImmediately,
  ]);

  // Subscribe to suppliers, purchaseBills, and supplierPayments for Owner Suppliers & Cash Drawer sync
  const suppliersNeededImmediately =
    activeTab === 'suppliers' || activeTab === 'cash_expenses';

  useEffect(() => {
    if (!user || !workspaceStoreId || isStandaloneWaiterMode || isStandaloneCounterMode) {
      setSuppliers([]);
      setPurchaseBills([]);
      setSupplierPayments([]);
      return;
    }

    const cachePrefix = `${user.uid}_${workspaceStoreId}`;
    const cachedSuppliers = readWarmCache<Supplier[]>(`${cachePrefix}_suppliers`);
    const cachedPurchaseBills = readWarmCache<PurchaseBill[]>(`${cachePrefix}_purchaseBills`);
    const cachedSupplierPayments = readWarmCache<SupplierPayment[]>(
      `${cachePrefix}_supplierPayments`
    );
    if (cachedSuppliers) setSuppliers(cachedSuppliers);
    if (cachedPurchaseBills) setPurchaseBills(cachedPurchaseBills);
    if (cachedSupplierPayments) setSupplierPayments(cachedSupplierPayments);

    let unsubSuppliers: (() => void) | null = null;
    let unsubBills: (() => void) | null = null;
    let unsubPayments: (() => void) | null = null;
    let delayTimer: number | null = null;
    let disposed = false;

    const attachSupplierListeners = () => {
      if (disposed) return;
      const suppliersPath = `stores/${workspaceStoreId}/suppliers`;
      const billsPath = `stores/${workspaceStoreId}/purchaseBills`;
      const paymentsPath = `stores/${workspaceStoreId}/supplierPayments`;

      unsubSuppliers = onSnapshot(
        query(
          collection(db, suppliersPath),
          where('ownerId', '==', user.uid),
          limit(LIVE_WINDOW_LIMITS.SUPPLIERS)
        ),
        (snap) => {
          if (
            snap.metadata.fromCache &&
            snap.empty &&
            cachedSuppliers &&
            cachedSuppliers.length > 0
          ) {
            return;
          }
          reportCollectionPendingWrites(
            'suppliers',
            snap.docs.filter((d) => d.metadata.hasPendingWrites).length
          );
          const list: Supplier[] = snap.docs.map((d) => ({
            id: d.id,
            ...(d.data({ serverTimestamps: 'estimate' }) as Omit<Supplier, 'id'>),
          }));
          list.sort((a, b) => a.name.localeCompare(b.name));
          setSuppliers(list);
          window.setTimeout(
            () => writeWarmCache(`${cachePrefix}_suppliers`, list.slice(0, 150)),
            0
          );
        },
        (err) => reportSnapshotError(err, OperationType.LIST, suppliersPath)
      );

      unsubBills = subscribeWithIndexFallback({
        label: 'purchaseBills',
        primaryQuery: query(
          collection(db, billsPath),
          where('ownerId', '==', user.uid),
          orderBy('dateKey', 'desc'),
          orderBy('createdAt', 'desc'),
          limit(LIVE_WINDOW_LIMITS.PURCHASE_BILLS)
        ),
        fallbackQuery: query(
          collection(db, billsPath),
          where('ownerId', '==', user.uid),
          limit(250)
        ),
        onNext: (snap) => {
          if (
            snap.metadata.fromCache &&
            snap.empty &&
            cachedPurchaseBills &&
            cachedPurchaseBills.length > 0
          ) {
            return;
          }
          reportCollectionPendingWrites(
            'purchaseBills',
            snap.docs.filter((d) => d.metadata.hasPendingWrites).length
          );
          const list: PurchaseBill[] = snap.docs
            .map((d) => ({
              id: d.id,
              ...(d.data({ serverTimestamps: 'estimate' }) as Omit<PurchaseBill, 'id'>),
            }))
            .sort((a, b) => {
              if (b.dateKey !== a.dateKey) return b.dateKey.localeCompare(a.dateKey);
              return getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt);
            })
            .slice(0, LIVE_WINDOW_LIMITS.PURCHASE_BILLS);
          setPurchaseBills(list);
          window.setTimeout(
            () => writeWarmCache(`${cachePrefix}_purchaseBills`, list.slice(0, 100)),
            0
          );
        },
        onError: (err) => reportSnapshotError(err, OperationType.LIST, billsPath),
      });

      unsubPayments = subscribeWithIndexFallback({
        label: 'supplierPayments',
        primaryQuery: query(
          collection(db, paymentsPath),
          where('ownerId', '==', user.uid),
          orderBy('dateKey', 'desc'),
          orderBy('createdAt', 'desc'),
          limit(LIVE_WINDOW_LIMITS.SUPPLIER_PAYMENTS)
        ),
        fallbackQuery: query(
          collection(db, paymentsPath),
          where('ownerId', '==', user.uid),
          limit(250)
        ),
        onNext: (snap) => {
          if (
            snap.metadata.fromCache &&
            snap.empty &&
            cachedSupplierPayments &&
            cachedSupplierPayments.length > 0
          ) {
            return;
          }
          reportCollectionPendingWrites(
            'supplierPayments',
            snap.docs.filter((d) => d.metadata.hasPendingWrites).length
          );
          const list: SupplierPayment[] = snap.docs
            .map((d) => ({
              id: d.id,
              ...(d.data({ serverTimestamps: 'estimate' }) as Omit<SupplierPayment, 'id'>),
            }))
            .sort((a, b) => {
              if (b.dateKey !== a.dateKey) return b.dateKey.localeCompare(a.dateKey);
              return getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt);
            })
            .slice(0, LIVE_WINDOW_LIMITS.SUPPLIER_PAYMENTS);
          setSupplierPayments(list);
          window.setTimeout(
            () => writeWarmCache(`${cachePrefix}_supplierPayments`, list.slice(0, 120)),
            0
          );
        },
        onError: (err) => reportSnapshotError(err, OperationType.LIST, paymentsPath),
      });
    };

    if (suppliersNeededImmediately) {
      attachSupplierListeners();
    } else {
      delayTimer = window.setTimeout(attachSupplierListeners, 1350);
    }

    return () => {
      disposed = true;
      if (delayTimer !== null) window.clearTimeout(delayTimer);
      reportCollectionPendingWrites('suppliers', 0);
      reportCollectionPendingWrites('purchaseBills', 0);
      reportCollectionPendingWrites('supplierPayments', 0);
      unsubSuppliers?.();
      unsubBills?.();
      unsubPayments?.();
    };
  }, [
    user,
    workspaceStoreId,
    isStandaloneWaiterMode,
    isStandaloneCounterMode,
    suppliersNeededImmediately,
  ]);

  const openShiftExpectedCash = useMemo(() => {
    const openShift = cashShifts.find((s) => s.status === 'open');
    if (!openShift) return undefined;
    const closedList = cashShifts
      .filter((s) => s.status === 'closed')
      .sort((a, b) => {
        const tA = a.closedAt?.toMillis?.() ?? a.openedAt?.toMillis?.() ?? 0;
        const tB = b.closedAt?.toMillis?.() ?? b.openedAt?.toMillis?.() ?? 0;
        return tB - tA;
      });
    const lastClosedMs = closedList[0]?.closedAt?.toMillis?.() ?? closedList[0]?.updatedAt?.toMillis?.() ?? 0;
    const shiftStartMs = openShift.openedAt?.toMillis?.() ?? openShift.createdAt?.toMillis?.() ?? 0;

    const inShift = (dateKey: string, ms: number | null) =>
      shiftStartMs > 0
        ? ms !== null
          ? ms >= shiftStartMs - 2000
          : dateKey >= openShift.dateKey
        : ms === null
        ? dateKey >= openShift.dateKey
        : ms > lastClosedMs && ms >= Date.now() - 10000;

    let cashSalesTotal = 0;
    for (const s of sales) {
      if (s.status !== 'completed') continue;
      if (!inShift(s.dateKey, s.createdAt?.toMillis?.() ?? null)) continue;
      cashSalesTotal += getSaleTenderBreakdown(s).cash;
    }

    let cashRecoveriesTotal = 0;
    for (const entry of customerLedger) {
      if (entry.type !== 'payment' || entry.paymentMethod !== 'cash') continue;
      if (entry.dateKey < openShift.dateKey) continue;
      if (!inShift(entry.dateKey, entry.createdAt?.toMillis?.() ?? null)) continue;
      cashRecoveriesTotal += entry.amount;
    }

    let cashExpensesTotal = 0;
    for (const exp of expenses) {
      if (exp.paymentMethod !== 'cash' || exp.dateKey < openShift.dateKey) continue;
      if (!inShift(exp.dateKey, exp.createdAt?.toMillis?.() ?? null)) continue;
      cashExpensesTotal += exp.amount;
    }

    const voidedBillIds = new Set(
      purchaseBills.filter((b) => b.status === 'voided').map((b) => b.id)
    );
    let cashSupplierPaidTotal = 0;
    for (const entry of supplierPayments) {
      if (entry.type !== 'payment' || entry.paymentMethod !== 'cash') continue;
      if (entry.billId && voidedBillIds.has(entry.billId)) continue;
      if (entry.dateKey < openShift.dateKey) continue;
      if (!inShift(entry.dateKey, entry.createdAt?.toMillis?.() ?? null)) continue;
      cashSupplierPaidTotal += entry.amount;
    }

    let cashReturnsTotal = 0;
    let cashExchangeInTotal = 0;
    for (const ret of returns) {
      if (ret.dateKey < openShift.dateKey) continue;
      if (!inShift(ret.dateKey, ret.createdAt?.toMillis?.() ?? null)) continue;
      cashReturnsTotal += getReturnCashOutflow(ret);
      cashExchangeInTotal += getReturnCashInflow(ret);
    }

    return Number(
      (
        openShift.openingCash +
        cashSalesTotal +
        cashRecoveriesTotal +
        cashExchangeInTotal +
        (openShift.cashInAdjustments ?? 0) -
        cashExpensesTotal -
        cashSupplierPaidTotal -
        cashReturnsTotal -
        (openShift.cashOutAdjustments ?? 0)
      ).toFixed(2)
    );
  }, [cashShifts, sales, customerLedger, expenses, purchaseBills, supplierPayments, returns]);

  const pendingKotTickets = useMemo(() => {
    return kotTickets
      .filter((t) => t.status === 'pending')
      .sort((a, b) => (a.createdAt?.toMillis?.() ?? 0) - (b.createdAt?.toMillis?.() ?? 0));
  }, [kotTickets]);

  const readyKotTickets = useMemo(() => {
    return kotTickets.filter(
      (t) => t.ticketKind !== 'reprint' && t.kitchenStatus === 'ready'
    );
  }, [kotTickets]);

  const buildPrintJobFromKot = useCallback(
    (ticket: KotTicket, autoPrint = false): Extract<PrintJob, { type: 'kot' }> => {
      const subtotal = ticket.items.reduce((sum, i) => sum + i.lineTotal, 0);
      const totalCost = ticket.items.reduce((sum, i) => sum + i.costPrice * i.quantity, 0);
      const kotSale: Sale = {
        id: ticket.id,
        ownerId: ticket.ownerId,
        storeId: ticket.storeId,
        invoiceNumber: ticket.ticketNumber,
        dateKey: getTodayDateKey(),
        items: ticket.items,
        itemCount: ticket.itemCount,
        subtotal,
        discount: 0,
        taxRate: 0,
        taxAmount: 0,
        total: subtotal,
        totalCost,
        profit: subtotal - totalCost,
        ...(typeof ticket.tokenNumber === 'number' ? { tokenNumber: ticket.tokenNumber } : {}),
        paymentMethod: 'cash',
        amountTendered: 0,
        changeDue: 0,
        orderType: ticket.orderType,
        tableNumber: ticket.tableNumber,
        customerName: ticket.customerName,
        employeeId: ticket.employeeId,
        employeeName: ticket.employeeName,
        status: 'completed',
        createdAt: ticket.createdAt ?? null,
        updatedAt: ticket.updatedAt ?? null,
      };
      return {
        type: 'kot',
        sale: kotSale,
        isAddOn: ticket.ticketKind === 'addon',
        isRevised: ticket.ticketKind === 'revised',
        changeNotes: ticket.changeNotes,
        kotId: ticket.id,
        autoPrint,
      };
    },
    []
  );

  const handleMarkKotPrinted = useCallback(
    async (kotId: string) => {
      if (!workspaceStoreId) return;
      const path = `stores/${workspaceStoreId}/kotQueue/${kotId}`;
      try {
        await commitFirestoreWrite(() =>
          updateDoc(doc(db, 'stores', workspaceStoreId, 'kotQueue', kotId), {
            status: 'printed',
            updatedAt: serverTimestamp(),
          })
        );
      } catch (err) {
        reportSnapshotError(err, OperationType.UPDATE, path);
      }
    },
    [workspaceStoreId]
  );

  const handleUpdateKotKitchenStatus = useCallback(
    async (
      targetStoreId: string,
      kotId: string,
      nextStatus: KotKitchenStatus,
      rethrowOnError = false
    ) => {
      if (!targetStoreId || !kotId) return;
      const path = `stores/${targetStoreId}/kotQueue/${kotId}`;
      try {
        await commitFirestoreWrite(() =>
          updateDoc(doc(db, 'stores', targetStoreId, 'kotQueue', kotId), {
            kitchenStatus: nextStatus,
            updatedAt: serverTimestamp(),
          })
        );
      } catch (err) {
        if (rethrowOnError) {
          throw err instanceof Error ? err : new Error('Unable to update kitchen order status.');
        }
        reportSnapshotError(err, OperationType.UPDATE, path);
      }
    },
    []
  );

  const handleClearPrintedKots = useCallback(async () => {
    if (!workspaceStoreId) return;
    const clearable = kotTickets.filter(
      (t) =>
        t.status === 'printed' &&
        (t.kitchenStatus === 'served' || t.ticketKind === 'reprint')
    );
    if (clearable.length === 0) return;
    const path = `stores/${workspaceStoreId}/kotQueue`;
    try {
      const batch = writeBatch(db);
      clearable.slice(0, 400).forEach((ticket) => {
        batch.delete(doc(db, 'stores', workspaceStoreId, 'kotQueue', ticket.id));
      });
      await commitFirestoreWrite(() => batch.commit());
    } catch (err) {
      reportSnapshotError(err, OperationType.DELETE, path);
    }
  }, [workspaceStoreId, kotTickets]);

  const handlePrintKotTicket = useCallback(
    (ticket: KotTicket, autoPrint = false) => {
      setPrintJob(buildPrintJobFromKot(ticket, autoPrint));
    },
    [buildPrintJobFromKot]
  );

  // Auto-Print Station loop: prints pending KOTs FIFO one by one when enabled in this browser window
  useEffect(() => {
    if (
      !kotAutoPrint ||
      !workspaceStore ||
      workspaceStore.businessType !== 'restaurant' ||
      isStandaloneWaiterMode ||
      printJob
    ) {
      return;
    }
    const nextTicket = pendingKotTickets.find(
      (t) => !autoDispatchedKotIdsRef.current.has(t.id)
    );
    if (!nextTicket) return;
    autoDispatchedKotIdsRef.current.add(nextTicket.id);
    setPrintJob(buildPrintJobFromKot(nextTicket, true));
  }, [kotAutoPrint, workspaceStore, isStandaloneWaiterMode, printJob, pendingKotTickets, buildPrintJobFromKot]);

  const pendingCounterPrintJobs = useMemo(() => {
    return counterPrintJobs
      .filter((p) => p.status === 'pending')
      .sort((a, b) => (a.createdAt?.toMillis?.() ?? 0) - (b.createdAt?.toMillis?.() ?? 0));
  }, [counterPrintJobs]);

  const buildPrintJobFromCounterQueue = useCallback(
    (req: CounterPrintJob, autoPrint = false): PrintJob => {
      const sale: Sale = {
        id: req.id,
        ownerId: req.ownerId,
        storeId: req.storeId,
        invoiceNumber: req.invoiceNumber,
        dateKey: req.dateKey,
        items: req.items,
        itemCount: req.itemCount,
        subtotal: req.subtotal,
        discount: req.discount,
        ...(typeof req.serviceChargeRate === 'number'
          ? { serviceChargeRate: req.serviceChargeRate }
          : {}),
        ...(typeof req.serviceChargeAmount === 'number'
          ? { serviceChargeAmount: req.serviceChargeAmount }
          : {}),
        ...(typeof req.deliveryFee === 'number' ? { deliveryFee: req.deliveryFee } : {}),
        taxRate: req.taxRate,
        taxAmount: req.taxAmount,
        total: req.total,
        totalCost: req.items.reduce((sum, i) => sum + i.costPrice * i.quantity, 0),
        profit:
          req.subtotal +
          (req.serviceChargeAmount ?? 0) -
          req.discount -
          req.items.reduce((sum, i) => sum + i.costPrice * i.quantity, 0),
        ...(typeof req.tokenNumber === 'number' ? { tokenNumber: req.tokenNumber } : {}),
        paymentMethod: req.paymentMethod,
        ...(req.paymentSplit ? { paymentSplit: req.paymentSplit } : {}),
        amountTendered: req.amountTendered,
        changeDue: req.changeDue,
        orderType: req.orderType,
        tableNumber: req.tableNumber,
        customerName: req.customerName,
        ...(req.customerPhone ? { customerPhone: req.customerPhone } : {}),
        ...(req.customerAddress ? { customerAddress: req.customerAddress } : {}),
        ...(req.employeeId ? { employeeId: req.employeeId } : {}),
        ...(req.employeeName ? { employeeName: req.employeeName } : {}),
        status: 'completed',
        createdAt: req.createdAt ?? null,
        updatedAt: req.updatedAt ?? null,
      };
      if (req.jobType === 'kot') {
        return {
          type: 'kot',
          sale,
          isAddOn: req.isAddOn,
          isRevised: req.isRevised,
          changeNotes: req.changeNotes,
          kotId: req.kotId,
          printQueueId: req.id,
          autoPrint,
          initialPaperWidth: req.paperWidth,
        };
      }
      return {
        type: 'receipt',
        sale,
        isProforma: req.isProforma,
        printQueueId: req.id,
        autoPrint,
        initialPaperWidth: req.paperWidth,
      };
    },
    []
  );

  const handleMarkCounterPrintDone = useCallback(
    async (printQueueId: string) => {
      if (!workspaceStoreId || !printQueueId) return;
      try {
        await commitFirestoreWrite(() =>
          updateDoc(doc(db, 'stores', workspaceStoreId, 'printQueue', printQueueId), {
            status: 'printed',
            updatedAt: serverTimestamp(),
          })
        );
      } catch {
        // Non-blocking
      }
    },
    [workspaceStoreId]
  );

  // Auto-open & trigger print on Main Admin / Counter POS whenever Waiter sends a remote print job
  useEffect(() => {
    if (
      !counterAutoPrint ||
      !workspaceStore ||
      workspaceStore.businessType !== 'restaurant' ||
      isStandaloneWaiterMode ||
      printJob
    ) {
      return;
    }
    const nextJob = pendingCounterPrintJobs.find(
      (j) => !autoDispatchedCounterPrintIdsRef.current.has(j.id)
    );
    if (!nextJob) return;
    autoDispatchedCounterPrintIdsRef.current.add(nextJob.id);
    setPrintJob(buildPrintJobFromCounterQueue(nextJob, true));
  }, [
    counterAutoPrint,
    workspaceStore,
    isStandaloneWaiterMode,
    printJob,
    pendingCounterPrintJobs,
    buildPrintJobFromCounterQueue,
  ]);

  const handleSendWaiterPrintToCounter = useCallback(
    async (job: PrintJob, paperWidth: '80mm' | '58mm') => {
      if (!user || !waiterStore || (job.type !== 'receipt' && job.type !== 'kot')) {
        throw new Error('Waiter session is not connected to a restaurant store.');
      }
      const printId = generateSafeId('prt');
      const s = job.sale;
      const cleanDateKey = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(s.dateKey)
        ? s.dateKey
        : getTodayDateKey();
      const safeItems = s.items.slice(0, BLUEPRINT_LIMITS.SALE_ITEMS_MAX);
      if (safeItems.length === 0) {
        throw new Error('Cannot send an empty bill to counter printer.');
      }

      const payload: Record<string, unknown> = {
        ownerId: waiterStore.ownerId,
        storeId: waiterStore.id,
        jobType: job.type,
        paperWidth,
        invoiceNumber: String(s.invoiceNumber || `BILL-${Date.now()}`).slice(
          0,
          BLUEPRINT_LIMITS.INVOICE_MAX
        ),
        dateKey: cleanDateKey,
        orderType: s.orderType || 'dine_in',
        tableNumber: String(s.tableNumber ?? '').slice(0, BLUEPRINT_LIMITS.TABLE_MAX),
        items: safeItems,
        itemCount: Math.max(1, Number(s.itemCount) || 1),
        subtotal: Math.max(0, Number(s.subtotal) || 0),
        discount: Math.max(0, Number(s.discount) || 0),
        taxRate: Math.max(0, Math.min(50, Number(s.taxRate) || 0)),
        taxAmount: Math.max(0, Number(s.taxAmount) || 0),
        total: Math.max(0, Number(s.total) || 0),
        paymentMethod: s.paymentMethod || 'cash',
        amountTendered: Math.max(0, Number(s.amountTendered) || 0),
        changeDue: Math.max(0, Number(s.changeDue) || 0),
        customerName: String(s.customerName ?? '').slice(0, BLUEPRINT_LIMITS.CUSTOMER_NAME_MAX),
        requestedByUid: user.uid,
        requestedByName: String(
          activeWaiterGrant?.employeeName || user.displayName || 'Waiter'
        ).slice(0, BLUEPRINT_LIMITS.EMPLOYEE_NAME_MAX),
        source: 'waiter_mobile',
        status: 'pending',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };

      if (job.type === 'receipt' && job.isProforma !== undefined) {
        payload.isProforma = !!job.isProforma;
      }
      if (job.type === 'kot') {
        if (job.isAddOn !== undefined) payload.isAddOn = !!job.isAddOn;
        if (job.isRevised !== undefined) payload.isRevised = !!job.isRevised;
        if (Array.isArray(job.changeNotes) && job.changeNotes.length > 0) {
          payload.changeNotes = job.changeNotes.slice(0, 50).map((n) => String(n));
        }
        if (job.kotId) {
          payload.kotId = String(job.kotId).slice(0, 128);
        }
      }
      if (typeof s.tokenNumber === 'number' && s.tokenNumber >= 1) {
        payload.tokenNumber = Math.min(BLUEPRINT_LIMITS.TOKEN_NUMBER_MAX, Math.round(s.tokenNumber));
      }
      if (typeof s.serviceChargeRate === 'number') {
        payload.serviceChargeRate = Math.max(0, Math.min(30, s.serviceChargeRate));
      }
      if (typeof s.serviceChargeAmount === 'number') {
        payload.serviceChargeAmount = Math.max(0, s.serviceChargeAmount);
      }
      if (typeof s.deliveryFee === 'number') {
        payload.deliveryFee = Math.max(0, s.deliveryFee);
      }
      if (s.paymentSplit) {
        const cleanSplit: Record<string, number> = {};
        if (typeof s.paymentSplit.cash === 'number' && s.paymentSplit.cash >= 0) {
          cleanSplit.cash = s.paymentSplit.cash;
        }
        if (typeof s.paymentSplit.card === 'number' && s.paymentSplit.card >= 0) {
          cleanSplit.card = s.paymentSplit.card;
        }
        if (typeof s.paymentSplit.bank_qr === 'number' && s.paymentSplit.bank_qr >= 0) {
          cleanSplit.bank_qr = s.paymentSplit.bank_qr;
        }
        if (Object.keys(cleanSplit).length > 0) {
          payload.paymentSplit = cleanSplit;
        }
      }
      if (s.customerPhone) {
        payload.customerPhone = String(s.customerPhone).slice(0, BLUEPRINT_LIMITS.PHONE_MAX);
      }
      if (s.customerAddress) {
        payload.customerAddress = String(s.customerAddress).slice(
          0,
          BLUEPRINT_LIMITS.CUSTOMER_ADDRESS_MAX
        );
      }
      if (s.employeeId) {
        payload.employeeId = String(s.employeeId).slice(0, 128);
      }
      if (s.employeeName) {
        payload.employeeName = String(s.employeeName).slice(0, BLUEPRINT_LIMITS.EMPLOYEE_NAME_MAX);
      }

      await commitFirestoreWrite(
        () => setDoc(doc(db, 'stores', waiterStore.id, 'printQueue', printId), payload),
        { requireServerAck: true, graceMs: 10000 }
      );
    },
    [user, waiterStore, activeWaiterGrant]
  );

  const handleCreateStore = async (payload: NewStorePayload) => {
    if (!user) return;
    const storeId = generateSafeId('store');
    const storePath = `stores/${storeId}`;

    try {
      await setDoc(doc(db, 'stores', storeId), {
        ownerId: user.uid,
        name: payload.name,
        businessType: payload.businessType,
        logoDataUrl: '',
        primaryColor: payload.primaryColor,
        accentColor: payload.accentColor,
        currency: payload.currency,
        taxRate: payload.taxRate,
        ...(payload.businessType === 'restaurant'
          ? { serviceChargeRate: 0, defaultDeliveryFee: 0 }
          : {}),
        address: payload.address,
        phone: payload.phone,
        receiptFooter: 'Thank you for your business!',
        ...createTrialStoreFields(user.email),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      if (payload.seedStarterCatalog) {
        const templates =
          payload.businessType === 'retail'
            ? RETAIL_STARTER_PRODUCTS
            : RESTAURANT_STARTER_PRODUCTS;
        const batch = writeBatch(db);
        for (const item of templates) {
          const prodId = generateSafeId('prod');
          batch.set(doc(db, 'stores', storeId, 'products', prodId), {
            ownerId: user.uid,
            storeId,
            name: item.name,
            sku: item.sku,
            barcode: payload.businessType === 'retail' ? item.barcode : '',
            category: item.category,
            costPrice: item.costPrice,
            sellingPrice: item.sellingPrice,
            stock: item.stock,
            minStock: item.minStock,
            unit: item.unit,
            trackStock: payload.businessType === 'restaurant' ? (item.trackStock ?? false) : true,
            active: true,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
        await batch.commit();
      }

      setActiveStoreId(storeId);
      setActiveTab('billing');
      setCreateStoreOpen(false);
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, storePath);
    }
  };

  const exitConfirmModalNode = (
    <ExitConfirmModal
      isOpen={exitConfirmOpen}
      stillOpenNotice={exitBlockedNotice}
      onStay={handleStayInApp}
      onConfirmExit={handleConfirmAppExit}
    />
  );

  useBackHandler(printJob !== null, () => setPrintJob(null), 100);
  useBackHandler(passwordModalOpen, handleClosePasswordModal, 98);
  useBackHandler(createStoreOpen && stores.length > 0, () => setCreateStoreOpen(false), 96);
  useBackHandler(mobileNavOpen, () => setMobileNavOpen(false), 92);
  useBackHandler(storeMenuOpen, () => setStoreMenuOpen(false), 90);
  useBackHandler(
    Boolean(user && !isStandaloneWaiterMode && !onboardingRequired && activeTab !== 'billing'),
    () => {
      const isCurrRetail = workspaceStore?.businessType === 'retail';
      while (tabHistoryRef.current.length > 0) {
        const candidate = tabHistoryRef.current.pop()!;
        const allowedInCounter =
          !isStandaloneCounterMode ||
          candidate === 'billing' ||
          candidate === 'sales' ||
          (!isCurrRetail && (candidate === 'waiter' || candidate === 'kot_queue')) ||
          (isCurrRetail && candidate === 'barcodes') ||
          (candidate === 'customers' && activeCounterGrant?.canManageCustomers !== false) ||
          (candidate === 'cash_expenses' && activeCounterGrant?.canManageDrawer !== false);
        const validForStore =
          allowedInCounter &&
          (candidate !== 'super_admin' || (isSuperAdminUser && !isStandaloneCounterMode)) &&
          (isCurrRetail
            ? candidate !== 'waiter' && candidate !== 'kot_queue'
            : candidate !== 'barcodes');
        if (validForStore && candidate !== activeTab) {
          poppingTabHistoryRef.current = true;
          setActiveTab(candidate);
          return;
        }
      }
      poppingTabHistoryRef.current = true;
      setActiveTab('billing');
    },
    30
  );

  if (boundaryError) {
    throw boundaryError;
  }

  if (!authReady) {
    return <FullScreenLoader />;
  }

  if (!user) {
    return (
      <>
        <Suspense fallback={<FullScreenLoader />}>
          <AuthScreen
            darkMode={darkMode}
            onToggleDarkMode={() => setDarkMode((v) => !v)}
            onSignedIn={(signedInUser, mode) => {
              if (typeof window !== 'undefined') {
                window.sessionStorage.setItem('bazaarflow_login_mode', mode);
              }
              setPreferPortalMode(mode);
              setUser(signedInUser);
            }}
          />
        </Suspense>
        <OfflineIndicator />
        {exitConfirmModalNode}
      </>
    );
  }

  // Only block routing until the active login path (Owner vs Counter vs Waiter) can be determined safely
  const routingReady =
    (preferWaiterMode && waiterGrantsLoaded && (Boolean(activeWaiterGrant) || storesLoaded)) ||
    (preferCounterMode && counterGrantsLoaded && (Boolean(activeCounterGrant) || storesLoaded)) ||
    (!preferWaiterMode &&
      !preferCounterMode &&
      storesLoaded &&
      (stores.length > 0 || (waiterGrantsLoaded && counterGrantsLoaded)));

  if (!routingReady) {
    return <FullScreenLoader />;
  }

  // Standalone Waiter Mobile App mode
  if (isStandaloneWaiterMode && activeWaiterGrant) {
    if (waiterSyncError) {
      return (
        <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex items-center justify-center p-4">
          <div className="max-w-md w-full rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-4 text-center">
            <Smartphone className="w-8 h-8 mx-auto text-red-500" />
            <h2 className="text-lg font-bold font-display text-slate-900 dark:text-slate-100">
              Waiter Mobile Session Paused
            </h2>
            <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
              {waiterSyncError}
            </p>
            <div className="flex flex-col sm:flex-row gap-2 justify-center pt-1">
              {(stores.length > 0 || isSuperAdminUser) && (
                <button
                  type="button"
                  onClick={handleSwitchToOwnerMode}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 px-4 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer"
                >
                  {isSuperAdminUser && stores.length === 0 ? 'Open Super Admin' : 'Switch to Owner POS'}
                </button>
              )}
              <button
                type="button"
                onClick={() => void signOut(auth)}
                className="rounded-lg bg-slate-900 dark:bg-slate-100 px-4 py-2 text-xs font-semibold text-white dark:text-slate-900 cursor-pointer"
              >
                Sign Out
              </button>
            </div>
          </div>
          <OfflineIndicator />
          {exitConfirmModalNode}
        </div>
      );
    }

    if (!waiterMemberReady || !waiterStore) {
      return (
        <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex items-center justify-center p-4">
          <div className="flex flex-col items-center gap-3 text-center">
            <div className="w-8 h-8 rounded-full border-2 border-slate-300 dark:border-slate-700 border-t-slate-900 dark:border-t-slate-100 animate-spin" />
            <div className="text-sm font-semibold text-slate-800 dark:text-slate-200">
              Connecting to {activeWaiterGrant.storeName}...
            </div>
            <div className="text-xs text-slate-500 dark:text-slate-400">
              Loading live tables & menu for {activeWaiterGrant.employeeName}
            </div>
          </div>
        </div>
      );
    }

    if ((waiterStoreSub.isLocked || !waiterStoreSub.allowWaiterApp) && !isSuperAdminUser) {
      const pauseReason = waiterStoreSub.isSuspended
        ? `${waiterStore.name}'s workspace is currently suspended by the administrator.`
        : waiterStoreSub.isExpired
        ? `${waiterStore.name}'s subscription or trial has expired. Please ask the restaurant owner to renew the plan.`
        : `Waiter Mobile App is not enabled on ${waiterStore.name}'s current plan (${waiterStoreSub.planLabel}).`;

      return (
        <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex items-center justify-center p-4">
          <div className="max-w-md w-full rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-4 text-center">
            <Smartphone className="w-8 h-8 mx-auto text-amber-600 dark:text-amber-400" />
            <h2 className="text-lg font-bold font-display text-slate-900 dark:text-slate-100">
              Waiter Mobile Access Paused
            </h2>
            <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
              {pauseReason}
            </p>
            <div className="flex flex-col sm:flex-row gap-2 justify-center pt-1">
              {(stores.length > 0 || isSuperAdminUser) && (
                <button
                  type="button"
                  onClick={handleSwitchToOwnerMode}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 px-4 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer"
                >
                  {isSuperAdminUser && stores.length === 0 ? 'Open Super Admin' : 'Switch to Owner POS'}
                </button>
              )}
              <button
                type="button"
                onClick={() => void signOut(auth)}
                className="rounded-lg bg-slate-900 dark:bg-slate-100 px-4 py-2 text-xs font-semibold text-white dark:text-slate-900 cursor-pointer"
              >
                Sign Out
              </button>
            </div>
          </div>
          <OfflineIndicator />
          {exitConfirmModalNode}
        </div>
      );
    }

    return (
      <>
        <Suspense fallback={<FullScreenLoader label={`Opening ${waiterStore.name}...`} />}>
          <WaiterOrderView
            standalone
            store={waiterStore}
            products={waiterProducts}
            tableSessions={waiterTables}
            kotTickets={waiterKotTickets}
            waiterGrant={activeWaiterGrant}
            darkMode={darkMode}
            onToggleDarkMode={() => setDarkMode((v) => !v)}
            onSignOut={() => void signOut(auth)}
            onSwitchToOwner={
              stores.length > 0 || isSuperAdminUser ? handleSwitchToOwnerMode : undefined
            }
            hasPassword={hasPasswordProvider}
            onOpenPasswordSetup={() => setPasswordModalOpen(true)}
            onPrintJob={setPrintJob}
            onUpdateKitchenStatus={(kotId, nextStatus) =>
              handleUpdateKotKitchenStatus(waiterStore.id, kotId, nextStatus, true)
            }
          />
        </Suspense>
        {passwordModalOpen && (
          <Suspense fallback={null}>
            <PasswordSetupModal
              user={user}
              isOpen={passwordModalOpen}
              hasPasswordProvider={hasPasswordProvider}
              onClose={handleClosePasswordModal}
              onPasswordSaved={() => setPasswordLinkedTick((t) => t + 1)}
            />
          </Suspense>
        )}
        {printJob && (
          <Suspense fallback={null}>
            <PrintModal
              job={printJob}
              store={waiterStore}
              onClose={() => setPrintJob(null)}
              onSendToCounterPrint={handleSendWaiterPrintToCounter}
            />
          </Suspense>
        )}
        <OfflineIndicator />
        {exitConfirmModalNode}
      </>
    );
  }

  // Signed in via Waiter Mobile mode with an account that does not have active Waiter Access yet
  if (preferWaiterMode && !activeWaiterGrant) {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex items-center justify-center p-4">
        <div className="max-w-md w-full rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 sm:p-7 space-y-4 text-center">
          <div className="w-11 h-11 rounded-xl bg-amber-100 dark:bg-amber-950/60 text-amber-700 dark:text-amber-400 flex items-center justify-center mx-auto">
            <Smartphone className="w-5 h-5" />
          </div>
          <h2 className="text-lg font-bold font-display text-slate-900 dark:text-slate-100">
            No Active Waiter Access Found
          </h2>
          <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
            You signed in as{' '}
            <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
              {user.email}
            </span>
            . Waiter accounts must be created or enabled inside your restaurant owner&apos;s POS under{' '}
            <strong>Employees / Staff → Create Waiter Account</strong> using this exact email address.
          </p>
          <div className="flex flex-col gap-2 pt-2">
            <button
              type="button"
              onClick={() => void signOut(auth)}
              className="w-full rounded-lg bg-slate-900 dark:bg-slate-100 px-4 py-2.5 text-xs font-semibold text-white dark:text-slate-900 cursor-pointer"
            >
              Sign Out / Switch Account
            </button>
            <button
              type="button"
              onClick={() => {
                if (typeof window !== 'undefined') {
                  window.sessionStorage.setItem('bazaarflow_login_mode', 'owner');
                }
                setPreferPortalMode('owner');
              }}
              className="w-full rounded-lg border border-slate-200 dark:border-slate-700 px-4 py-2.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
            >
              {stores.length > 0
                ? 'Open My Owner Console Instead'
                : "I'm an Owner — Create Brand Workspace"}
            </button>
          </div>
        </div>
        <OfflineIndicator />
        {exitConfirmModalNode}
      </div>
    );
  }

  // Signed in via Counter POS mode with an account that does not have active Counter Cashier access yet
  if (preferCounterMode && !activeCounterGrant) {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex items-center justify-center p-4">
        <div className="max-w-md w-full rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 sm:p-7 space-y-4 text-center">
          <div className="w-11 h-11 rounded-xl bg-sky-100 dark:bg-sky-950/60 text-sky-700 dark:text-sky-400 flex items-center justify-center mx-auto">
            <Monitor className="w-5 h-5" />
          </div>
          <h2 className="text-lg font-bold font-display text-slate-900 dark:text-slate-100">
            No Active Counter POS Access Found
          </h2>
          <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
            You signed in as{' '}
            <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
              {user.email}
            </span>
            . Counter cashier accounts must be created or enabled inside your store owner&apos;s POS under{' '}
            <strong>Employees / Staff → Create Cashier Account</strong> using this exact email address.
          </p>
          <div className="flex flex-col gap-2 pt-2">
            <button
              type="button"
              onClick={() => void signOut(auth)}
              className="w-full rounded-lg bg-slate-900 dark:bg-slate-100 px-4 py-2.5 text-xs font-semibold text-white dark:text-slate-900 cursor-pointer"
            >
              Sign Out / Switch Account
            </button>
            <button
              type="button"
              onClick={handleSwitchToOwnerMode}
              className="w-full rounded-lg border border-slate-200 dark:border-slate-700 px-4 py-2.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
            >
              {stores.length > 0
                ? 'Open My Owner Console Instead'
                : "I'm an Owner — Create Brand Workspace"}
            </button>
          </div>
        </div>
        <OfflineIndicator />
        {exitConfirmModalNode}
      </div>
    );
  }

  // Standalone Counter Cashier POS loading / error / subscription lock gates
  if (isStandaloneCounterMode && activeCounterGrant) {
    if (counterSyncError) {
      return (
        <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex items-center justify-center p-4">
          <div className="max-w-md w-full rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-4 text-center">
            <Monitor className="w-8 h-8 mx-auto text-red-500" />
            <h2 className="text-lg font-bold font-display text-slate-900 dark:text-slate-100">
              Counter POS Session Paused
            </h2>
            <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
              {counterSyncError}
            </p>
            <div className="flex flex-col sm:flex-row gap-2 justify-center pt-1">
              {(stores.length > 0 || isSuperAdminUser) && (
                <button
                  type="button"
                  onClick={handleSwitchToOwnerMode}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 px-4 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer"
                >
                  {isSuperAdminUser && stores.length === 0 ? 'Open Super Admin' : 'Switch to Owner POS'}
                </button>
              )}
              <button
                type="button"
                onClick={() => void signOut(auth)}
                className="rounded-lg bg-slate-900 dark:bg-slate-100 px-4 py-2 text-xs font-semibold text-white dark:text-slate-900 cursor-pointer"
              >
                Sign Out
              </button>
            </div>
          </div>
          <OfflineIndicator />
          {exitConfirmModalNode}
        </div>
      );
    }

    if (!counterMemberReady || !counterStore) {
      return (
        <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex items-center justify-center p-4">
          <div className="flex flex-col items-center gap-3 text-center">
            <div className="w-8 h-8 rounded-full border-2 border-slate-300 dark:border-slate-700 border-t-slate-900 dark:border-t-slate-100 animate-spin" />
            <div className="text-sm font-semibold text-slate-800 dark:text-slate-200">
              Connecting to {activeCounterGrant.storeName}...
            </div>
            <div className="text-xs text-slate-500 dark:text-slate-400">
              Loading counter POS & drawer for {activeCounterGrant.employeeName}
            </div>
          </div>
        </div>
      );
    }

    if (counterStoreSub.isLocked && !isSuperAdminUser) {
      const pauseReason = counterStoreSub.isSuspended
        ? `${counterStore.name}'s workspace is currently suspended by the administrator.`
        : `${counterStore.name}'s subscription or trial has expired. Please ask the store owner to renew the plan.`;

      return (
        <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex items-center justify-center p-4">
          <div className="max-w-md w-full rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-4 text-center">
            <Monitor className="w-8 h-8 mx-auto text-amber-600 dark:text-amber-400" />
            <h2 className="text-lg font-bold font-display text-slate-900 dark:text-slate-100">
              Counter POS Access Paused
            </h2>
            <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
              {pauseReason}
            </p>
            <div className="flex flex-col sm:flex-row gap-2 justify-center pt-1">
              {(stores.length > 0 || isSuperAdminUser) && (
                <button
                  type="button"
                  onClick={handleSwitchToOwnerMode}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 px-4 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 cursor-pointer"
                >
                  {isSuperAdminUser && stores.length === 0 ? 'Open Super Admin' : 'Switch to Owner POS'}
                </button>
              )}
              <button
                type="button"
                onClick={() => void signOut(auth)}
                className="rounded-lg bg-slate-900 dark:bg-slate-100 px-4 py-2 text-xs font-semibold text-white dark:text-slate-900 cursor-pointer"
              >
                Sign Out
              </button>
            </div>
          </div>
          <OfflineIndicator />
          {exitConfirmModalNode}
        </div>
      );
    }
  }

  const isRetail = workspaceStore?.businessType === 'retail';

  const navItems: {
    id: AppTab;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    badge?: number;
  }[] = isStandaloneCounterMode
    ? [
        { id: 'billing', label: 'POS Billing', icon: ShoppingCart },
        ...(!isRetail && workspaceStore
          ? [
              { id: 'waiter' as const, label: 'Waiter Order & KOT', icon: Smartphone },
              {
                id: 'kot_queue' as const,
                label: 'Kitchen Display & KOT',
                icon: Printer,
                badge: pendingKotTickets.length + readyKotTickets.length,
              },
            ]
          : []),
        ...(isRetail ? [{ id: 'barcodes' as const, label: 'Barcode Labels', icon: Barcode }] : []),
        { id: 'sales', label: 'Sales & Bills', icon: Receipt },
        ...(activeCounterGrant?.canManageCustomers !== false
          ? [{ id: 'customers' as const, label: 'Customer Udhaar', icon: BookUser }]
          : []),
        ...(activeCounterGrant?.canManageDrawer !== false
          ? [{ id: 'cash_expenses' as const, label: 'Cash & Expenses', icon: Wallet }]
          : []),
      ]
    : [
        ...(isSuperAdminUser
          ? [{ id: 'super_admin' as const, label: 'SaaS Super Admin', icon: ShieldCheck }]
          : []),
        { id: 'billing', label: 'POS Billing', icon: ShoppingCart },
        ...(!isRetail && workspaceStore
          ? [
              { id: 'waiter' as const, label: 'Waiter Order & KOT', icon: Smartphone },
              {
                id: 'kot_queue' as const,
                label: 'Kitchen Display & KOT',
                icon: Printer,
                badge: pendingKotTickets.length + readyKotTickets.length,
              },
            ]
          : []),
        { id: 'inventory', label: 'Inventory & Stock', icon: Package },
        ...(isRetail ? [{ id: 'barcodes' as const, label: 'Barcode Labels', icon: Barcode }] : []),
        { id: 'sales', label: 'Sales & Bills', icon: Receipt },
        { id: 'customers', label: 'Customer Udhaar', icon: BookUser },
        { id: 'suppliers', label: 'Suppliers & Purchases', icon: Truck },
        { id: 'cash_expenses', label: 'Cash & Expenses', icon: Wallet },
        { id: 'employees', label: 'Employees / Staff', icon: Users },
        { id: 'analytics', label: 'Owner Analytics', icon: BarChart3 },
        { id: 'settings', label: 'Brand Settings', icon: Settings },
      ];

  const currentTabLabel = navItems.find((n) => n.id === activeTab)?.label ?? 'POS Billing';
  const isWriteRestrictedTab =
    activeTab === 'billing' ||
    activeTab === 'waiter' ||
    activeTab === 'kot_queue' ||
    activeTab === 'inventory' ||
    activeTab === 'barcodes' ||
    activeTab === 'customers' ||
    activeTab === 'suppliers' ||
    activeTab === 'cash_expenses' ||
    activeTab === 'employees';

  const renderSidebarContent = () => (
    <div className="flex flex-col h-full min-h-0">
      {/* Brand Workspace Switcher */}
      <div className="p-4 border-b border-slate-200 dark:border-slate-800 relative shrink-0">
        <div className="w-full flex items-center justify-between gap-2.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3 py-2.5">
          <button
            type="button"
            onClick={() => refreshApp()}
            title="Refresh App"
            aria-label="Refresh App"
            className="w-8 h-8 rounded-lg flex items-center justify-center text-white font-display font-bold text-xs overflow-hidden shrink-0 cursor-pointer transition-transform hover:scale-105 active:scale-95 focus:outline-none focus:ring-2 focus:ring-slate-400/50"
            style={{ backgroundColor: workspaceStore?.primaryColor ?? '#0F766E' }}
          >
            {workspaceStore?.logoDataUrl ? (
              <img
                src={workspaceStore.logoDataUrl}
                alt={workspaceStore.name}
                referrerPolicy="no-referrer"
                className="w-full h-full object-contain bg-white p-0.5"
              />
            ) : (
              (workspaceStore?.name?.slice(0, 2).toUpperCase() ?? 'BF')
            )}
          </button>
          {isStandaloneCounterMode ? (
            <div className="flex-1 min-w-0 py-0.5 px-1">
              <div className="text-sm font-bold font-display text-slate-900 dark:text-slate-100 truncate">
                {workspaceStore?.name ?? 'Counter POS'}
              </div>
              <div className="text-[11px] font-medium text-sky-700 dark:text-sky-400 truncate">
                Counter Cashier · {activeCounterGrant?.employeeName ?? 'Staff'}
              </div>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setStoreMenuOpen((v) => !v)}
              className="flex-1 flex items-center justify-between gap-2 min-w-0 text-left rounded-md py-0.5 px-1 -my-0.5 hover:bg-slate-100 dark:hover:bg-slate-800/80 transition-colors cursor-pointer"
              aria-label="Switch brand or outlet"
            >
              <div className="min-w-0">
                <div className="text-sm font-bold font-display text-slate-900 dark:text-slate-100 truncate">
                  {workspaceStore?.name ?? 'Select Store'}
                </div>
                <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                  {workspaceStore?.businessType === 'restaurant'
                    ? 'Restaurant Mode'
                    : 'Retail Shop Mode'}
                </div>
              </div>
              <ChevronDown className="w-4 h-4 text-slate-400 shrink-0" />
            </button>
          )}
        </div>

        {!isStandaloneCounterMode && storeMenuOpen && (
          <div className="absolute left-4 right-4 top-[74px] z-30 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl py-1.5">
            <div className="px-3 py-1 text-[11px] font-medium text-slate-400">Your Brands & Outlets</div>
            <div className="max-h-52 overflow-y-auto">
              {stores.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => {
                    setActiveStoreId(s.id);
                    setStoreMenuOpen(false);
                  }}
                  className={`w-full flex items-center justify-between gap-2 px-3 py-2 text-left text-xs hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer ${
                    s.id === activeStoreId
                      ? 'font-semibold text-slate-900 dark:text-slate-100 bg-slate-50 dark:bg-slate-800/70'
                      : 'text-slate-600 dark:text-slate-300'
                  }`}
                >
                  <span className="flex items-center gap-2 truncate">
                    {s.businessType === 'retail' ? (
                      <Store className="w-3.5 h-3.5 shrink-0" />
                    ) : (
                      <UtensilsCrossed className="w-3.5 h-3.5 shrink-0" />
                    )}
                    <span className="truncate">{s.name}</span>
                  </span>
                  <span
                    className="w-2.5 h-2.5 rounded-sm shrink-0"
                    style={{ backgroundColor: s.primaryColor }}
                  />
                </button>
              ))}
            </div>
            <div className="border-t border-slate-200 dark:border-slate-800 mt-1 pt-1 px-1.5">
              <button
                type="button"
                onClick={() => {
                  setStoreMenuOpen(false);
                  setCreateStoreOpen(true);
                }}
                className="w-full flex items-center gap-2 rounded-lg px-2.5 py-2 text-xs font-semibold brand-text hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add New Brand / Outlet</span>
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Primary Workspace Navigation */}
      <nav className="flex-1 min-h-0 p-3 space-y-1 overflow-y-auto" aria-label="POS sections">
        {navItems.map(({ id, label, icon: Icon, badge }) => {
          const active = activeTab === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => {
                setActiveTab(id);
                setMobileNavOpen(false);
              }}
              className={`w-full flex items-center justify-between gap-2 rounded-lg px-3 py-2.5 text-sm font-medium transition-colors whitespace-nowrap cursor-pointer ${
                active
                  ? 'brand-soft-bg brand-text font-semibold'
                  : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800/70 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              <span className="flex items-center gap-3 min-w-0">
                <Icon className="w-4 h-4 shrink-0" />
                <span className="truncate">{label}</span>
              </span>
              {typeof badge === 'number' && badge > 0 && (
                <span className="rounded-md bg-amber-500 text-white text-[11px] font-bold font-mono px-1.5 py-0.5 leading-none shrink-0">
                  {badge}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      {/* Bottom Controls */}
      <div className="p-3 border-t border-slate-200 dark:border-slate-800 space-y-2 shrink-0">
        <div className="flex items-center gap-2">
          <PWAInstallButton compact />
          <button
            type="button"
            onClick={() => setDarkMode((v) => !v)}
            className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
            aria-label="Toggle color theme"
          >
            {darkMode ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
            <span>{darkMode ? 'Light' : 'Dark'}</span>
          </button>
        </div>

        <div className="flex items-center justify-between gap-2 px-1 pt-1">
          <div className="min-w-0">
            <div className="text-xs font-medium text-slate-900 dark:text-slate-100 truncate">
              {isStandaloneCounterMode
                ? activeCounterGrant?.employeeName || user.displayName || 'Counter Cashier'
                : user.displayName || 'Store Owner'}
            </div>
            <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
              {user.email}
            </div>
          </div>
          <div className="flex items-center gap-0.5 shrink-0">
            <button
              type="button"
              onClick={() => {
                setPasswordModalOpen(true);
                setMobileNavOpen(false);
              }}
              className={`rounded-lg p-2 cursor-pointer ${
                hasPasswordProvider
                  ? 'text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800'
                  : 'text-amber-600 dark:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-950/40'
              }`}
              title={hasPasswordProvider ? 'Change login password' : 'Create login password'}
              aria-label={hasPasswordProvider ? 'Change login password' : 'Create login password'}
            >
              <KeyRound className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => {
                if (user?.uid) clearUserWarmCache(user.uid);
                void signOut(auth);
              }}
              className="rounded-lg p-2 text-slate-500 hover:text-red-600 dark:hover:text-red-400 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              title="Sign out"
              aria-label="Sign out"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen lg:h-screen lg:overflow-hidden print:block print:min-h-0 print:h-auto print:overflow-visible bg-slate-50 dark:bg-slate-950 flex w-full max-w-full overflow-x-clip">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex lg:flex-col w-64 shrink-0 h-full border-r border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 no-print">
        {renderSidebarContent()}
      </aside>

      {/* Mobile Navigation Drawer */}
      {mobileNavOpen && (
        <div className="lg:hidden fixed inset-0 z-50 bg-slate-950/60 flex no-print">
          <div className="w-72 max-w-[85vw] bg-white dark:bg-slate-900 h-full shadow-2xl relative">
            <button
              type="button"
              onClick={() => setMobileNavOpen(false)}
              className="absolute right-3 top-3 rounded-lg p-2 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 z-10"
              aria-label="Close menu"
            >
              <X className="w-4 h-4" />
            </button>
            {renderSidebarContent()}
          </div>
          <div className="flex-1" onClick={() => setMobileNavOpen(false)} />
        </div>
      )}

      {/* Main Content Shell */}
      <div className="flex-1 flex flex-col min-w-0 w-full lg:h-full lg:overflow-hidden print:h-auto print:overflow-visible overflow-x-clip no-print">
        <header className="sticky top-0 lg:static shrink-0 z-20 h-14 border-b border-slate-200 dark:border-slate-800 bg-white/95 dark:bg-slate-900/95 backdrop-blur-xs px-3 sm:px-6 flex items-center justify-between gap-2 sm:gap-4 min-w-0 no-print">
          <div className="flex items-center gap-2 sm:gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              className="lg:hidden rounded-lg p-2 -ml-1.5 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer shrink-0"
              aria-label="Open navigation"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-1.5 sm:gap-2 text-sm min-w-0">
              <button
                type="button"
                onClick={() => refreshApp()}
                title="Refresh App"
                aria-label="Refresh App"
                className="lg:hidden w-7 h-7 rounded-md flex items-center justify-center text-white font-display font-bold text-[11px] overflow-hidden shrink-0 cursor-pointer active:scale-95 transition-transform"
                style={{ backgroundColor: workspaceStore?.primaryColor ?? '#0F766E' }}
              >
                {workspaceStore?.logoDataUrl ? (
                  <img
                    src={workspaceStore.logoDataUrl}
                    alt={workspaceStore.name}
                    referrerPolicy="no-referrer"
                    className="w-full h-full object-contain bg-white p-0.5"
                  />
                ) : (
                  (workspaceStore?.name?.slice(0, 2).toUpperCase() ?? 'BF')
                )}
              </button>
              <span className="font-semibold font-display text-slate-900 dark:text-slate-100 truncate">
                {workspaceStore?.name ?? 'BazaarFlow POS'}
              </span>
              <span className="text-slate-300 dark:text-slate-700 shrink-0">/</span>
              <span className="text-slate-600 dark:text-slate-400 truncate">{currentTabLabel}</span>
            </div>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0 max-w-[58vw] sm:max-w-none overflow-x-auto">
            {!isStandaloneCounterMode && isSuperAdminUser && (
              <button
                type="button"
                onClick={() =>
                  setActiveTab((prev) => (prev === 'super_admin' ? 'billing' : 'super_admin'))
                }
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 sm:px-3 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                  activeTab === 'super_admin'
                    ? 'brand-bg border-transparent text-white'
                    : 'border-slate-300 dark:border-slate-700 bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 hover:opacity-90'
                }`}
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                <span>{activeTab === 'super_admin' ? 'Back to POS' : 'Super Admin'}</span>
              </button>
            )}
            {!isRetail && workspaceStore && recentWaiterBills.length > 0 && (
              <button
                type="button"
                onClick={() => setPrintJob({ type: 'receipt', sale: recentWaiterBills[0] })}
                className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-300 dark:border-emerald-700 bg-emerald-50 dark:bg-emerald-950/50 px-3 py-1.5 text-xs font-semibold text-emerald-800 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-950/80 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Banknote className="w-3.5 h-3.5" />
                <span>{recentWaiterBills.length} Bill Cleared</span>
              </button>
            )}
            {!isRetail && workspaceStore && readyKotTickets.length > 0 && (
              <button
                type="button"
                onClick={() => setActiveTab('kot_queue')}
                className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-300 dark:border-emerald-700 bg-emerald-50 dark:bg-emerald-950/50 px-3 py-1.5 text-xs font-semibold text-emerald-800 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-950/80 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Bell className="w-3.5 h-3.5" />
                <span>{readyKotTickets.length} Ready to Serve</span>
              </button>
            )}
            {!isRetail && workspaceStore && pendingKotTickets.length > 0 && (
              <button
                type="button"
                onClick={() => setActiveTab('kot_queue')}
                className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/50 px-3 py-1.5 text-xs font-semibold text-amber-800 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-950/80 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Bell className="w-3.5 h-3.5" />
                <span>
                  {pendingKotTickets.length} KOT Pending
                </span>
              </button>
            )}
            {isStandaloneCounterMode && (stores.length > 0 || isSuperAdminUser) && (
              <button
                type="button"
                onClick={handleSwitchToOwnerMode}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Store className="w-3.5 h-3.5" />
                <span>{isSuperAdminUser && stores.length === 0 ? 'Super Admin' : 'Owner POS'}</span>
              </button>
            )}
            {!isStandaloneCounterMode && activeCounterGrant && (
              <button
                type="button"
                onClick={() => {
                  if (typeof window !== 'undefined') {
                    window.sessionStorage.setItem('bazaarflow_login_mode', 'counter');
                  }
                  setPreferPortalMode('counter');
                  setActiveTab('billing');
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-sky-200 dark:border-sky-900/60 bg-sky-50 dark:bg-sky-950/30 px-3 py-1.5 text-xs font-semibold text-sky-700 dark:text-sky-300 hover:bg-sky-100 dark:hover:bg-sky-950/50 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Monitor className="w-3.5 h-3.5" />
                <span>Counter POS</span>
              </button>
            )}
            {activeWaiterGrant && (
              <button
                type="button"
                onClick={() => {
                  if (typeof window !== 'undefined') {
                    window.sessionStorage.setItem('bazaarflow_login_mode', 'waiter');
                  }
                  setPreferPortalMode('waiter');
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/30 px-3 py-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-950/50 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Smartphone className="w-3.5 h-3.5" />
                <span>Waiter Mobile</span>
              </button>
            )}
            {!isStandaloneCounterMode && (
              <button
                type="button"
                onClick={() => setCreateStoreOpen(true)}
                className="hidden sm:inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>New Brand</span>
              </button>
            )}
          </div>
        </header>

        <main className="flex-1 lg:overflow-y-auto px-3 py-3 sm:p-6 w-full min-w-0 overflow-x-clip no-print">
          <div className="max-w-[1600px] w-full min-w-0 mx-auto">
          {!isStandaloneCounterMode && isSuperAdminUser && activeTab === 'super_admin' ? (
            <Suspense fallback={<TabPanelLoader />}>
              <SuperAdminView currentUserEmail={user.email ?? ''} />
            </Suspense>
          ) : !isStandaloneCounterMode && !storesLoaded ? (
            <div className="py-16 text-center text-sm text-slate-500 dark:text-slate-400">
              Loading your workspaces...
            </div>
          ) : !workspaceStore ? (
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-10 text-center max-w-lg mx-auto mt-10 space-y-4">
              <h2 className="text-xl font-bold font-display text-slate-900 dark:text-slate-100">
                Set up your first shop or restaurant
              </h2>
              <p className="text-sm text-slate-600 dark:text-slate-400">
                Create a workspace with your brand name, currency, theme colors, and retail barcode or restaurant dining mode.
              </p>
              <button
                type="button"
                onClick={() => setCreateStoreOpen(true)}
                className="rounded-lg brand-bg px-5 py-2.5 text-sm font-semibold text-white cursor-pointer"
              >
                Create Brand Workspace
              </button>
            </div>
          ) : (
            <>
              {!isSuperAdminUser &&
                !isStandaloneCounterMode &&
                !workspaceStoreSub.isLocked &&
                (workspaceStoreSub.isTrial || workspaceStoreSub.isExpiringSoon) && (
                  <div
                    className={`mb-4 rounded-xl border px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs ${
                      workspaceStoreSub.isExpiringSoon
                        ? 'border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 text-amber-900 dark:text-amber-200'
                        : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300'
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <Clock
                        className={`w-3.5 h-3.5 shrink-0 ${
                          workspaceStoreSub.isExpiringSoon
                            ? 'text-amber-600 dark:text-amber-400'
                            : 'brand-text'
                        }`}
                      />
                      <span className="truncate">
                        <strong>
                          {workspaceStoreSub.isTrial
                            ? '14-Day Free Trial'
                            : workspaceStoreSub.planLabel}
                        </strong>
                        {' · '}
                        <span className="font-mono tabular-nums font-semibold">
                          {workspaceStoreSub.daysRemaining ?? 0} day
                          {workspaceStoreSub.daysRemaining === 1 ? '' : 's'} left
                        </span>
                        {' · '}
                        Ends {formatSubscriptionDate(workspaceStoreSub.expiresAtMs)}
                      </span>
                    </div>
                    <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                      Store ID: {workspaceStore.id}
                    </span>
                  </div>
                )}
              {!isRetail && recentWaiterBills.length > 0 && (
                <div className="mb-4 space-y-2">
                  {recentWaiterBills.slice(0, 3).map((bill) => (
                    <div
                      key={bill.id}
                      className="rounded-xl border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="w-8 h-8 rounded-lg bg-emerald-600 text-white flex items-center justify-center shrink-0">
                          <Banknote className="w-4 h-4" />
                        </div>
                        <div className="min-w-0">
                          <div className="text-xs font-bold text-emerald-950 dark:text-emerald-100">
                            Table {bill.tableNumber || '—'} Bill Cleared by Waiter
                            {bill.employeeName ? ` (${bill.employeeName})` : ''}
                          </div>
                          <div className="text-xs text-emerald-800 dark:text-emerald-300 truncate">
                            {formatSalePaymentLabel(bill, workspaceStore.currency)} · Total{' '}
                            <strong className="font-mono">
                              {formatMoney(bill.total, workspaceStore.currency)}
                            </strong>
                            {bill.paymentMethod === 'cash' && (
                              <>
                                {' · '}Received{' '}
                                <span className="font-mono">
                                  {formatMoney(bill.amountTendered, workspaceStore.currency)}
                                </span>
                              </>
                            )}
                            {bill.changeDue > 0 && (
                              <>
                                {' · '}Return{' '}
                                <span className="font-mono">
                                  {formatMoney(bill.changeDue, workspaceStore.currency)}
                                </span>
                              </>
                            )}
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => setPrintJob({ type: 'receipt', sale: bill })}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 px-3.5 py-2 text-xs font-semibold text-white cursor-pointer"
                        >
                          <Printer className="w-3.5 h-3.5" />
                          <span>Print Receipt</span>
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setRecentWaiterBills((prev) => prev.filter((b) => b.id !== bill.id))
                          }
                          className="inline-flex items-center gap-1 rounded-lg border border-emerald-300 dark:border-emerald-700 bg-white dark:bg-slate-900 px-3 py-2 text-xs font-semibold text-emerald-900 dark:text-emerald-200 hover:bg-emerald-100/60 dark:hover:bg-emerald-950/60 cursor-pointer"
                        >
                          <span>Done</span>
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
              {!isRetail && printQueueError && (
                <div className="mb-4 rounded-xl border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/40 px-4 py-3 flex items-start justify-between gap-3">
                  <div className="flex items-start gap-2.5 text-xs text-red-800 dark:text-red-200 min-w-0">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-red-600 dark:text-red-400" />
                    <span>{printQueueError}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setPrintQueueError(null)}
                    className="rounded-lg p-1 text-red-600 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-900/50 cursor-pointer shrink-0"
                    aria-label="Dismiss counter print warning"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}
              {!isRetail && pendingCounterPrintJobs.length > 0 && (
                <div className="mb-4 space-y-2">
                  {pendingCounterPrintJobs.slice(0, 3).map((req) => (
                    <div
                      key={req.id}
                      className="rounded-xl border border-sky-300 dark:border-sky-800 bg-sky-50 dark:bg-sky-950/40 px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="w-8 h-8 rounded-lg bg-sky-600 text-white flex items-center justify-center shrink-0">
                          <Printer className="w-4 h-4" />
                        </div>
                        <div className="min-w-0">
                          <div className="text-xs font-bold text-sky-950 dark:text-sky-100">
                            Counter Print Request from Waiter ({req.requestedByName || 'Waiter'})
                          </div>
                          <div className="text-xs text-sky-800 dark:text-sky-300 truncate">
                            {req.tableNumber ? `Table ${req.tableNumber}` : 'Order'} ·{' '}
                            {req.jobType === 'kot'
                              ? 'Kitchen KOT'
                              : req.isProforma
                              ? 'Customer Bill (Unpaid)'
                              : 'Paid Receipt'}{' '}
                            · {req.invoiceNumber} · {req.paperWidth}
                          </div>
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => setCounterAutoPrint((v) => !v)}
                          className={`rounded-lg border px-2.5 py-1.5 text-xs font-semibold cursor-pointer ${
                            counterAutoPrint
                              ? 'border-sky-400 bg-sky-600 text-white'
                              : 'border-sky-300 dark:border-sky-700 bg-white dark:bg-slate-900 text-sky-900 dark:text-sky-200'
                          }`}
                        >
                          Auto-Print: {counterAutoPrint ? 'ON' : 'OFF'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setPrintJob(buildPrintJobFromCounterQueue(req, true))}
                          className="inline-flex items-center gap-1.5 rounded-lg brand-bg px-3.5 py-2 text-xs font-semibold text-white cursor-pointer"
                        >
                          <Printer className="w-3.5 h-3.5" />
                          <span>Print Now</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleMarkCounterPrintDone(req.id)}
                          className="inline-flex items-center gap-1 rounded-lg border border-sky-300 dark:border-sky-700 bg-white dark:bg-slate-900 px-3 py-2 text-xs font-semibold text-sky-900 dark:text-sky-200 hover:bg-sky-100/60 dark:hover:bg-sky-950/60 cursor-pointer"
                        >
                          <span>Done</span>
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
              {!isRetail && pendingKotTickets.length > 0 && activeTab !== 'kot_queue' && (
                <div className="mb-4 rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-8 h-8 rounded-lg bg-amber-500 text-white flex items-center justify-center shrink-0">
                      <Bell className="w-4 h-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="text-xs font-bold text-amber-950 dark:text-amber-100">
                        New Kitchen KOT Waiting ({pendingKotTickets.length})
                      </div>
                      <div className="text-xs text-amber-800 dark:text-amber-300 truncate">
                        {pendingKotTickets[0].tableNumber
                          ? `Table ${pendingKotTickets[0].tableNumber}`
                          : 'Counter Order'}
                        {pendingKotTickets[0].employeeName
                          ? ` · Waiter: ${pendingKotTickets[0].employeeName}`
                          : ''}
                        {` · ${pendingKotTickets[0].itemCount} item${pendingKotTickets[0].itemCount === 1 ? '' : 's'}`}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => handlePrintKotTicket(pendingKotTickets[0], false)}
                      className="inline-flex items-center gap-1.5 rounded-lg brand-bg px-3.5 py-2 text-xs font-semibold text-white cursor-pointer"
                    >
                      <Printer className="w-3.5 h-3.5" />
                      <span>Print KOT Now</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setActiveTab('kot_queue')}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 dark:border-amber-700 bg-white dark:bg-slate-900 px-3 py-2 text-xs font-semibold text-amber-900 dark:text-amber-200 hover:bg-amber-100/60 dark:hover:bg-amber-950/60 cursor-pointer"
                    >
                      <span>Open Queue</span>
                    </button>
                  </div>
                </div>
              )}
              {workspaceStoreSub.isLocked && !isSuperAdminUser && isWriteRestrictedTab ? (
                <SubscriptionLockPanel
                  store={workspaceStore}
                  subscription={workspaceStoreSub}
                  onGoToSales={() => setActiveTab('sales')}
                  onGoToAnalytics={() => setActiveTab('analytics')}
                />
              ) : (
                <Suspense fallback={<TabPanelLoader />}>
                  {activeTab === 'billing' && (
                    <BillingView
                      store={workspaceStore}
                      products={products}
                      sales={sales}
                      tableSessions={tableSessions}
                      kotTickets={kotTickets}
                      customers={customers}
                      employees={employees}
                      lockedEmployee={lockedCounterEmployee}
                      canManageCustomers={
                        !isStandaloneCounterMode || activeCounterGrant?.canManageCustomers !== false
                      }
                      ownerId={workspaceOwnerId}
                      onPrintJob={setPrintJob}
                      onUpdateKitchenStatus={(kotId, nextStatus) =>
                        handleUpdateKotKitchenStatus(workspaceStore.id, kotId, nextStatus, true)
                      }
                      onGoToInventory={() => setActiveTab('inventory')}
                      onGoToEmployees={() => setActiveTab('employees')}
                    />
                  )}
                  {activeTab === 'waiter' && !isRetail && (
                    <WaiterOrderView
                      store={workspaceStore}
                      products={products}
                      tableSessions={tableSessions}
                      kotTickets={kotTickets}
                      employees={employees}
                      onPrintJob={setPrintJob}
                      onUpdateKitchenStatus={(kotId, nextStatus) =>
                        handleUpdateKotKitchenStatus(workspaceStore.id, kotId, nextStatus, true)
                      }
                    />
                  )}
                  {activeTab === 'kot_queue' && !isRetail && (
                    <KitchenKotQueueView
                      store={workspaceStore}
                      tickets={kotTickets}
                      soundEnabled={kotSoundEnabled}
                      onToggleSound={() => setKotSoundEnabled((v) => !v)}
                      autoPrintEnabled={kotAutoPrint}
                      onToggleAutoPrint={() => setKotAutoPrint((v) => !v)}
                      onPrintTicket={handlePrintKotTicket}
                      onMarkPrinted={handleMarkKotPrinted}
                      onUpdateKitchenStatus={(kotId, nextStatus) =>
                        handleUpdateKotKitchenStatus(workspaceStore.id, kotId, nextStatus, true)
                      }
                      onClearPrinted={handleClearPrintedKots}
                      allowClearHistory={!isStandaloneCounterMode}
                      onTestBell={playKitchenBellChime}
                    />
                  )}
                  {activeTab === 'inventory' && !isStandaloneCounterMode && (
                    <InventoryView
                      store={workspaceStore}
                      products={products}
                      stockLogs={stockLogs}
                      ownerId={user.uid}
                    />
                  )}
                  {activeTab === 'barcodes' && isRetail && (
                    <BarcodeStudioView
                      store={workspaceStore}
                      products={products}
                      onPrintJob={setPrintJob}
                    />
                  )}
                  {activeTab === 'sales' && (
                    <SalesHistoryView
                      store={workspaceStore}
                      sales={sales}
                      products={products}
                      employees={employees}
                      customers={customers}
                      returns={returns}
                      ownerId={workspaceOwnerId}
                      actorName={
                        lockedCounterEmployee?.name ||
                        activeCounterGrant?.employeeName ||
                        user.displayName ||
                        user.email ||
                        undefined
                      }
                      lockedEmployee={lockedCounterEmployee}
                      openShiftExpectedCash={openShiftExpectedCash}
                      queryScope={resolveStoreQueryScope({
                        storeId: workspaceStore.id,
                        ownerId: user.uid,
                        isStandaloneCounterMode,
                      })}
                      allowVoid={!isStandaloneCounterMode || Boolean(activeCounterGrant?.canVoidBills)}
                      hideProfit={isStandaloneCounterMode}
                      onPrintJob={setPrintJob}
                    />
                  )}
                  {activeTab === 'customers' &&
                    (!isStandaloneCounterMode || activeCounterGrant?.canManageCustomers !== false) && (
                      <CustomerUdhaarView
                        store={workspaceStore}
                        customers={customers}
                        customerLedger={customerLedger}
                        employees={employees}
                        lockedEmployee={lockedCounterEmployee}
                        ownerId={workspaceOwnerId}
                        queryScope={resolveStoreQueryScope({
                          storeId: workspaceStore.id,
                          ownerId: user.uid,
                          isStandaloneCounterMode,
                        })}
                        onPrintJob={setPrintJob}
                      />
                    )}
                  {activeTab === 'suppliers' && !isStandaloneCounterMode && (
                    <SuppliersAndPurchasesView
                      store={workspaceStore}
                      suppliers={suppliers}
                      purchaseBills={purchaseBills}
                      supplierPayments={supplierPayments}
                      products={products}
                      employees={employees}
                      ownerId={user.uid}
                      onPrintJob={setPrintJob}
                    />
                  )}
                  {activeTab === 'cash_expenses' &&
                    (!isStandaloneCounterMode || activeCounterGrant?.canManageDrawer !== false) && (
                      <CashAndExpensesView
                        store={workspaceStore}
                        sales={sales}
                        expenses={expenses}
                        cashShifts={cashShifts}
                        customerLedger={customerLedger}
                        supplierPayments={supplierPayments}
                        purchaseBills={purchaseBills}
                        returns={returns}
                        employees={employees}
                        lockedEmployee={lockedCounterEmployee}
                        allowDeleteExpense={!isStandaloneCounterMode}
                        hideProfit={isStandaloneCounterMode}
                        ownerId={workspaceOwnerId}
                        onPrintJob={setPrintJob}
                      />
                    )}
                  {activeTab === 'employees' && !isStandaloneCounterMode && (
                    <EmployeesView
                      store={workspaceStore}
                      employees={employees}
                      sales={sales}
                      tableSessions={tableSessions}
                      ownerId={user.uid}
                      isSuperAdmin={isSuperAdminUser}
                    />
                  )}
                  {activeTab === 'analytics' && !isStandaloneCounterMode && (
                    <AnalyticsView
                      store={workspaceStore}
                      sales={sales}
                      products={products}
                      employees={employees}
                      expenses={expenses}
                      customerLedger={customerLedger}
                      returns={returns}
                      queryScope={resolveStoreQueryScope({
                        storeId: workspaceStore.id,
                        ownerId: user.uid,
                        isStandaloneCounterMode: false,
                      })}
                      onPrintJob={setPrintJob}
                    />
                  )}
                  {activeTab === 'settings' && !isStandaloneCounterMode && (
                    <SettingsView
                      store={workspaceStore}
                      ownerId={user.uid}
                      darkMode={darkMode}
                      onToggleDarkMode={() => setDarkMode((v) => !v)}
                      userEmail={user.email}
                      hasPassword={hasPasswordProvider}
                      onOpenPasswordSetup={() => setPasswordModalOpen(true)}
                    />
                  )}
                </Suspense>
              )}
            </>
          )}
          </div>
        </main>
      </div>

      {/* Onboarding Modal (auto-opens if signed-in owner has zero stores and no waiter grant) */}
      {onboardingRequired && (
        <Suspense fallback={null}>
          <StoreOnboardingModal
            isOpen={onboardingRequired}
            canClose={stores.length > 0}
            onClose={() => setCreateStoreOpen(false)}
            onCreate={handleCreateStore}
          />
        </Suspense>
      )}

      {/* Post-Sign-In Create / Change Password Modal */}
      {passwordModalOpen && (
        <Suspense fallback={null}>
          <PasswordSetupModal
            user={user}
            isOpen={passwordModalOpen}
            hasPasswordProvider={hasPasswordProvider}
            onClose={handleClosePasswordModal}
            onPasswordSaved={() => setPasswordLinkedTick((t) => t + 1)}
          />
        </Suspense>
      )}

      {/* Unified Thermal Receipt, KOT, Barcode Sheet & Daily Z-Report Printer */}
      {workspaceStore && printJob && (
        <Suspense fallback={null}>
          <PrintModal
            job={
              printJob.type === 'receipt' && !printJob.isProforma
                ? {
                    ...printJob,
                    sale:
                      sales.find((s) => s.id === printJob.sale.id) ??
                      printJob.sale,
                  }
                : printJob.type === 'return_slip'
                ? {
                    ...printJob,
                    returnRecord:
                      returns.find((r) => r.id === printJob.returnRecord.id) ??
                      printJob.returnRecord,
                    originalSale: printJob.originalSale
                      ? sales.find((s) => s.id === printJob.originalSale!.id) ?? printJob.originalSale
                      : undefined,
                  }
                : printJob
            }
            store={workspaceStore}
            onClose={() => setPrintJob(null)}
            onMarkKotPrinted={(kotId) => void handleMarkKotPrinted(kotId)}
            onMarkCounterPrintDone={(printQueueId) => void handleMarkCounterPrintDone(printQueueId)}
          />
        </Suspense>
      )}

      <OfflineIndicator allowRulesCopy={!isStandaloneWaiterMode && !isStandaloneCounterMode} />
      {exitConfirmModalNode}
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <POSWorkspace />
    </ErrorBoundary>
  );
}
