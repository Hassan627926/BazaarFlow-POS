import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  Edit3,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  MessageCircle,
  Monitor,
  Phone,
  Plus,
  Search,
  ShieldCheck,
  Smartphone,
  Trash2,
  UserCheck,
  UserPlus,
  UserX,
  Users,
  X,
} from 'lucide-react';
import {
  collection,
  doc,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  where,
  writeBatch,
} from 'firebase/firestore';
import {
  db,
  handleFirestoreError,
  OperationType,
  provisionStaffAuthAccount,
} from '../firebase';
import {
  BLUEPRINT_LIMITS,
  type CounterAccess,
  type Employee,
  type Sale,
  type StoreConfig,
  type TableSession,
  type WaiterAccess,
} from '../types';
import { formatMoney, generateSafeId } from '../utils/posHelpers';
import { useBackHandler } from '../hooks/useBackNavigation';
import { evaluateStoreSubscription } from '../utils/subscription';

interface EmployeesViewProps {
  store: StoreConfig;
  employees: Employee[];
  sales: Sale[];
  tableSessions: TableSession[];
  ownerId: string;
  isSuperAdmin?: boolean;
}

const RESTAURANT_ROLES = ['Waiter', 'Cashier', 'Order Taker', 'Delivery Rider', 'Manager', 'Chef'];
const RETAIL_ROLES = ['Sales Staff', 'Cashier', 'Store Keeper', 'Manager', 'Delivery Rider'];
const SHIFT_OPTIONS = ['Full Day', 'Morning', 'Evening', 'Night'];
const NEW_ROLE_OPTION = '__custom_role__';

function formatWhatsAppPhone(rawPhone: string): string {
  const digits = rawPhone.replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('00')) return digits.slice(2);
  if (digits.startsWith('03') && digits.length === 11) return `92${digits.slice(1)}`;
  return digits;
}

export const EmployeesView: React.FC<EmployeesViewProps> = ({
  store,
  employees,
  sales,
  tableSessions,
  ownerId,
  isSuperAdmin = false,
}) => {
  const isRetail = store.businessType === 'retail';
  const presetRoles = isRetail ? RETAIL_ROLES : RESTAURANT_ROLES;
  const storeSub = useMemo(() => evaluateStoreSubscription(store), [store]);

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'inactive'>('all');
  const [modalOpen, setModalOpen] = useState(false);
  const [editingEmployee, setEditingEmployee] = useState<Employee | null>(null);

  useBackHandler(modalOpen, () => setModalOpen(false), 82);

  const [name, setName] = useState('');
  const [roleChoice, setRoleChoice] = useState<string>(presetRoles[0]);
  const [customRole, setCustomRole] = useState('');
  const [phone, setPhone] = useState('');
  const [cnic, setCnic] = useState('');
  const [shift, setShift] = useState('Full Day');
  const [notes, setNotes] = useState('');
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [showLoginPassword, setShowLoginPassword] = useState(false);

  // Portal login mode (Waiter Mobile OR Counter POS Cashier)
  const [portalMode, setPortalMode] = useState<'none' | 'waiter' | 'counter'>('none');

  // Waiter permissions
  const [canEditOrders, setCanEditOrders] = useState(true);
  const [canPrintKot, setCanPrintKot] = useState(true);
  const [canViewPrices, setCanViewPrices] = useState(true);
  const [canSettleBills, setCanSettleBills] = useState(true);

  // Counter / Cashier permissions
  const [canVoidBills, setCanVoidBills] = useState(false);
  const [canManageDrawer, setCanManageDrawer] = useState(true);
  const [canManageCustomers, setCanManageCustomers] = useState(true);

  const [active, setActive] = useState(true);

  const [waiterAccessMap, setWaiterAccessMap] = useState<Map<string, WaiterAccess>>(new Map());
  const [waiterMemberUidSet, setWaiterMemberUidSet] = useState<Set<string>>(new Set());
  const [counterAccessMap, setCounterAccessMap] = useState<Map<string, CounterAccess>>(new Map());
  const [counterMemberUidSet, setCounterMemberUidSet] = useState<Set<string>>(new Set());

  const [copiedWaiterLink, setCopiedWaiterLink] = useState(false);
  const [copiedCounterLink, setCopiedCounterLink] = useState(false);
  const [createdCredentials, setCreatedCredentials] = useState<{
    portalType: 'waiter' | 'counter';
    name: string;
    email: string;
    password: string;
    phone: string;
    alreadyExisted: boolean;
  } | null>(null);
  const [copiedCreds, setCopiedCreds] = useState(false);

  const [saving, setSaving] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [quotaError, setQuotaError] = useState<string | null>(null);

  const waiterAppUrl = useMemo(() => {
    if (typeof window === 'undefined') return '/?mode=waiter';
    return `${window.location.origin}/?mode=waiter`;
  }, []);

  const counterAppUrl = useMemo(() => {
    if (typeof window === 'undefined') return '/?mode=counter';
    return `${window.location.origin}/?mode=counter`;
  }, []);

  // Track owner's /waiterAccess grants & /waiterMembers (restaurant)
  useEffect(() => {
    if (isRetail || !ownerId) {
      setWaiterAccessMap(new Map());
      setWaiterMemberUidSet(new Set());
      return;
    }
    const q = query(collection(db, 'waiterAccess'), where('ownerId', '==', ownerId), limit(150));
    const unsubAccess = onSnapshot(
      q,
      (snap) => {
        const next = new Map<string, WaiterAccess>();
        snap.docs.forEach((d) => {
          const data = d.data() as Omit<WaiterAccess, 'id'>;
          if (data.storeId === store.id) {
            next.set(d.id, { id: d.id, ...data });
          }
        });
        setWaiterAccessMap(next);
      },
      () => {
        // Non-blocking fallback
      }
    );

    const membersQuery = query(
      collection(db, 'stores', store.id, 'waiterMembers'),
      where('ownerId', '==', ownerId),
      limit(150)
    );
    const unsubMembers = onSnapshot(
      membersQuery,
      (snap) => {
        const uids = new Set<string>();
        snap.docs.forEach((d) => uids.add(d.id));
        setWaiterMemberUidSet(uids);
      },
      () => {
        // Non-blocking fallback
      }
    );

    return () => {
      unsubAccess();
      unsubMembers();
    };
  }, [isRetail, ownerId, store.id]);

  // Track owner's /counterAccess grants & /counterMembers (both retail & restaurant)
  useEffect(() => {
    if (!ownerId) {
      setCounterAccessMap(new Map());
      setCounterMemberUidSet(new Set());
      return;
    }
    const q = query(collection(db, 'counterAccess'), where('ownerId', '==', ownerId), limit(150));
    const unsubAccess = onSnapshot(
      q,
      (snap) => {
        const next = new Map<string, CounterAccess>();
        snap.docs.forEach((d) => {
          const data = d.data() as Omit<CounterAccess, 'id'>;
          if (data.storeId === store.id) {
            next.set(d.id, { id: d.id, ...data });
          }
        });
        setCounterAccessMap(next);
      },
      () => {
        // Non-blocking fallback
      }
    );

    const membersQuery = query(
      collection(db, 'stores', store.id, 'counterMembers'),
      where('ownerId', '==', ownerId),
      limit(150)
    );
    const unsubMembers = onSnapshot(
      membersQuery,
      (snap) => {
        const uids = new Set<string>();
        snap.docs.forEach((d) => uids.add(d.id));
        setCounterMemberUidSet(uids);
      },
      () => {
        // Non-blocking fallback
      }
    );

    return () => {
      unsubAccess();
      unsubMembers();
    };
  }, [ownerId, store.id]);

  const handleCopyWaiterLink = async () => {
    try {
      await navigator.clipboard.writeText(waiterAppUrl);
      setCopiedWaiterLink(true);
      window.setTimeout(() => setCopiedWaiterLink(false), 2200);
    } catch {
      // Ignore clipboard failures
    }
  };

  const handleCopyCounterLink = async () => {
    try {
      await navigator.clipboard.writeText(counterAppUrl);
      setCopiedCounterLink(true);
      window.setTimeout(() => setCopiedCounterLink(false), 2200);
    } catch {
      // Ignore clipboard failures
    }
  };

  const buildWhatsAppInviteHref = (
    portalType: 'waiter' | 'counter',
    emp: { name: string; phone: string; loginEmail?: string },
    password?: string
  ) => {
    const waPhone = formatWhatsAppPhone(emp.phone);
    const link = portalType === 'counter' ? counterAppUrl : waiterAppUrl;
    const roleTitle = portalType === 'counter' ? 'Counter POS (Cashier)' : 'Waiter Mobile App';
    const tabTitle = portalType === 'counter' ? 'Counter POS' : 'Waiter Mobile';
    const actionDesc =
      portalType === 'counter'
        ? 'billing, cash drawer aur bills handle karein.'
        : 'direct table orders aur KOT print karein.';

    const lines = [
      `Assalam-o-Alaikum ${emp.name}!`,
      `${store.name} ka ${roleTitle} account active kar diya gaya hai.`,
      '',
      `1. App Link: ${link}`,
      `2. Login Email: ${emp.loginEmail || ''}`,
      ...(password ? [`3. Password: ${password}`] : []),
      '',
      password
        ? `Link open karein, "${tabTitle}" tab mein upar di gayi Email aur Password se sign in karein, aur ${actionDesc}`
        : `Link open karein, "${tabTitle}" tab mein is email se sign in karein, aur ${actionDesc}`,
    ];
    const encoded = encodeURIComponent(lines.join('\n'));
    return waPhone ? `https://wa.me/${waPhone}?text=${encoded}` : `https://wa.me/?text=${encoded}`;
  };

  const handleCopyCredentials = async () => {
    if (!createdCredentials) return;
    const isCounter = createdCredentials.portalType === 'counter';
    const text = [
      `${store.name} — ${isCounter ? 'Counter POS Cashier Login' : 'Waiter Mobile Login'}`,
      `Link: ${isCounter ? counterAppUrl : waiterAppUrl}`,
      `Email: ${createdCredentials.email}`,
      ...(createdCredentials.password ? [`Password: ${createdCredentials.password}`] : []),
    ].join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopiedCreds(true);
      window.setTimeout(() => setCopiedCreds(false), 2200);
    } catch {
      // Ignore clipboard failures
    }
  };

  const existingRoles = useMemo(() => {
    const set = new Set<string>(presetRoles);
    employees.forEach((e) => {
      if (e.role.trim()) set.add(e.role.trim());
    });
    return Array.from(set);
  }, [employees, presetRoles]);

  // Compute accountability metrics per employee across all sales and currently open tables
  const employeeStats = useMemo(() => {
    const map = new Map<
      string,
      {
        completedOrders: number;
        voidedOrders: number;
        revenue: number;
        discounts: number;
        activeTables: string[];
      }
    >();

    const ensure = (id: string) => {
      let cur = map.get(id);
      if (!cur) {
        cur = { completedOrders: 0, voidedOrders: 0, revenue: 0, discounts: 0, activeTables: [] };
        map.set(id, cur);
      }
      return cur;
    };

    for (const s of sales) {
      if (!s.employeeId) continue;
      const st = ensure(s.employeeId);
      if (s.status === 'voided') {
        st.voidedOrders += 1;
      } else {
        st.completedOrders += 1;
        st.revenue += s.total;
        st.discounts += s.discount;
      }
    }

    for (const t of tableSessions) {
      if (!t.employeeId) continue;
      const st = ensure(t.employeeId);
      st.activeTables.push(t.tableNumber);
    }

    return map;
  }, [sales, tableSessions]);

  const summary = useMemo(() => {
    const total = employees.length;
    const activeCount = employees.filter((e) => e.active).length;
    const attributedSales = sales.filter((s) => !!s.employeeId && s.status === 'completed').length;
    const attributedVoids = sales.filter((s) => !!s.employeeId && s.status === 'voided').length;
    const mobileEnabledCount = employees.filter(
      (e) => e.active && e.mobileAccess && Boolean(e.loginEmail)
    ).length;
    const counterEnabledCount = employees.filter(
      (e) => e.active && e.counterAccess && Boolean(e.loginEmail)
    ).length;
    return {
      total,
      activeCount,
      attributedSales,
      attributedVoids,
      mobileEnabledCount,
      counterEnabledCount,
    };
  }, [employees, sales]);

  const filteredEmployees = useMemo(() => {
    const q = search.trim().toLowerCase();
    return employees.filter((emp) => {
      if (statusFilter === 'active' && !emp.active) return false;
      if (statusFilter === 'inactive' && emp.active) return false;
      if (!q) return true;
      return (
        emp.name.toLowerCase().includes(q) ||
        emp.role.toLowerCase().includes(q) ||
        emp.phone.toLowerCase().includes(q) ||
        emp.cnic.toLowerCase().includes(q) ||
        (emp.loginEmail ?? '').toLowerCase().includes(q)
      );
    });
  }, [employees, search, statusFilter]);

  const openAddModal = (presetPortal: 'none' | 'waiter' | 'counter' = 'none') => {
    setEditingEmployee(null);
    setName('');
    setCustomRole('');
    setPhone('');
    setCnic('');
    setShift('Full Day');
    setNotes('');
    setLoginEmail('');
    setLoginPassword('');
    setShowLoginPassword(false);

    const canAddWaiterSlot =
      isSuperAdmin ||
      (storeSub.allowWaiterApp && summary.mobileEnabledCount < storeSub.maxWaiters);
    const canAddCounterSlot =
      isSuperAdmin || summary.counterEnabledCount < storeSub.maxCounters;

    let initialMode: 'none' | 'waiter' | 'counter' = 'none';
    if (presetPortal === 'waiter' && !isRetail && canAddWaiterSlot) {
      initialMode = 'waiter';
    } else if (presetPortal === 'counter' && canAddCounterSlot) {
      initialMode = 'counter';
    }
    setPortalMode(initialMode);
    setRoleChoice(initialMode === 'counter' ? 'Cashier' : presetRoles[0]);

    setCanEditOrders(true);
    setCanPrintKot(true);
    setCanViewPrices(true);
    setCanSettleBills(true);

    setCanVoidBills(false);
    setCanManageDrawer(true);
    setCanManageCustomers(true);

    setActive(true);
    setFormError(null);
    setQuotaError(null);
    setModalOpen(true);
  };

  const openEditModal = (emp: Employee) => {
    setEditingEmployee(emp);
    setName(emp.name);
    if (existingRoles.includes(emp.role)) {
      setRoleChoice(emp.role);
      setCustomRole('');
    } else {
      setRoleChoice(NEW_ROLE_OPTION);
      setCustomRole(emp.role);
    }
    setPhone(emp.phone);
    setCnic(emp.cnic);
    setShift(emp.shift || 'Full Day');
    setNotes(emp.notes);
    setLoginEmail(emp.loginEmail ?? '');
    setLoginPassword('');
    setShowLoginPassword(false);

    if (emp.counterAccess) {
      setPortalMode('counter');
    } else if (!isRetail && emp.mobileAccess) {
      setPortalMode('waiter');
    } else {
      setPortalMode('none');
    }

    setCanEditOrders(emp.canEditOrders !== false);
    setCanPrintKot(emp.canPrintKot !== false);
    setCanViewPrices(emp.canViewPrices !== false);
    setCanSettleBills(emp.canSettleBills !== false);

    setCanVoidBills(Boolean(emp.canVoidBills));
    setCanManageDrawer(emp.canManageDrawer !== false);
    setCanManageCustomers(emp.canManageCustomers !== false);

    setActive(emp.active);
    setFormError(null);
    setModalOpen(true);
  };

  const handleSaveEmployee = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = name.trim().slice(0, BLUEPRINT_LIMITS.EMPLOYEE_NAME_MAX);
    const resolvedRole = (roleChoice === NEW_ROLE_OPTION ? customRole : roleChoice)
      .trim()
      .slice(0, BLUEPRINT_LIMITS.EMPLOYEE_ROLE_MAX);
    const cleanEmail = loginEmail
      .trim()
      .toLowerCase()
      .slice(0, BLUEPRINT_LIMITS.EMPLOYEE_EMAIL_MAX);
    const cleanPassword = loginPassword;
    const enableMobile = !isRetail && portalMode === 'waiter';
    const enableCounter = portalMode === 'counter';
    const needsLogin = enableMobile || enableCounter;

    if (!cleanName) {
      setFormError('Employee name is required.');
      return;
    }
    if (!resolvedRole) {
      setFormError('Please select or enter a role.');
      return;
    }
    if (needsLogin && (cleanEmail.length < 3 || !cleanEmail.includes('@'))) {
      setFormError(
        `Please enter a valid login email address for ${
          enableCounter ? 'Counter POS Access' : 'Waiter Mobile Access'
        }.`
      );
      return;
    }
    if (needsLogin && cleanPassword && cleanPassword.length < 6) {
      setFormError('Staff login password must be at least 6 characters.');
      return;
    }

    // Check Waiter quota
    const wasCountingAsWaiter = Boolean(
      editingEmployee &&
        editingEmployee.active &&
        editingEmployee.mobileAccess &&
        editingEmployee.loginEmail
    );
    const willCountAsWaiter = Boolean(active && enableMobile && cleanEmail);
    if (!isSuperAdmin && willCountAsWaiter) {
      if (!storeSub.allowWaiterApp) {
        setFormError(
          `Waiter Mobile App is not included in your ${storeSub.planLabel} plan. Upgrade to Online POS or Multi-Counter to enable mobile waiters.`
        );
        return;
      }
      if (!wasCountingAsWaiter && summary.mobileEnabledCount >= storeSub.maxWaiters) {
        setFormError(
          `Waiter Mobile limit reached (${summary.mobileEnabledCount} / ${storeSub.maxWaiters} active on ${storeSub.planLabel}). Pause an existing waiter or upgrade your plan.`
        );
        return;
      }
    }

    // Check Counter / Cashier quota
    const wasCountingAsCounter = Boolean(
      editingEmployee &&
        editingEmployee.active &&
        editingEmployee.counterAccess &&
        editingEmployee.loginEmail
    );
    const willCountAsCounter = Boolean(active && enableCounter && cleanEmail);
    if (!isSuperAdmin && willCountAsCounter) {
      if (!wasCountingAsCounter && summary.counterEnabledCount >= storeSub.maxCounters) {
        setFormError(
          `Counter Cashier limit reached (${summary.counterEnabledCount} / ${storeSub.maxCounters} active on ${storeSub.planLabel}). Pause an existing cashier or upgrade to Multi-Counter.`
        );
        return;
      }
    }

    setSaving(true);
    setFormError(null);

    const empId = editingEmployee ? editingEmployee.id : generateSafeId('emp');
    const accessId = `${store.id}_${empId}`;
    const empPath = `stores/${store.id}/employees/${empId}`;
    const existingWaiterGrant = waiterAccessMap.get(accessId);
    const existingCounterGrant = counterAccessMap.get(accessId);

    const sameEmailAsExisting = editingEmployee?.loginEmail?.trim().toLowerCase() === cleanEmail;
    let resolvedWaiterUid = sameEmailAsExisting
      ? editingEmployee?.waiterUid || existingWaiterGrant?.waiterUid || ''
      : '';
    let resolvedCounterUid = sameEmailAsExisting
      ? editingEmployee?.counterUid || existingCounterGrant?.counterUid || ''
      : '';

    let accountCreatedNow = false;
    let accountAlreadyExisted = false;

    try {
      // Provision Email/Password auth account directly using secondary Firebase app so Owner stays signed in
      if (needsLogin && cleanEmail && cleanPassword) {
        try {
          const provisionRes = await provisionStaffAuthAccount(
            cleanEmail,
            cleanPassword,
            cleanName
          );
          if (provisionRes.status === 'created') {
            if (enableCounter) {
              resolvedCounterUid = provisionRes.uid;
            } else {
              resolvedWaiterUid = provisionRes.uid;
            }
            accountCreatedNow = true;
          } else {
            accountAlreadyExisted = true;
          }
        } catch (authErr: unknown) {
          const code =
            typeof authErr === 'object' && authErr !== null && 'code' in authErr
              ? String((authErr as { code?: unknown }).code ?? '')
              : '';
          if (code === 'auth/operation-not-allowed') {
            setFormError(
              'Email/Password sign-in is disabled in Firebase Console. Enable Email/Password under Authentication → Sign-in method, then try again.'
            );
          } else if (code === 'auth/weak-password') {
            setFormError('Password is too weak. Please use at least 6 characters.');
          } else if (code === 'auth/invalid-email') {
            setFormError('Invalid staff email address format.');
          } else {
            setFormError(
              authErr instanceof Error ? authErr.message : 'Unable to create staff login account.'
            );
          }
          setSaving(false);
          return;
        }
      }

      const payload = {
        name: cleanName,
        role: resolvedRole,
        phone: phone.trim().slice(0, BLUEPRINT_LIMITS.PHONE_MAX),
        cnic: cnic.trim().slice(0, BLUEPRINT_LIMITS.EMPLOYEE_CNIC_MAX),
        shift: shift.trim().slice(0, BLUEPRINT_LIMITS.EMPLOYEE_SHIFT_MAX),
        notes: notes.trim().slice(0, BLUEPRINT_LIMITS.EMPLOYEE_NOTES_MAX),
        loginEmail: cleanEmail,
        waiterUid: enableMobile ? resolvedWaiterUid : '',
        mobileAccess: enableMobile,
        canEditOrders: enableMobile ? canEditOrders : true,
        canPrintKot: enableMobile ? canPrintKot : true,
        canViewPrices: enableMobile ? canViewPrices : true,
        canSettleBills: enableMobile ? canSettleBills : true,
        counterUid: enableCounter ? resolvedCounterUid : '',
        counterAccess: enableCounter,
        canVoidBills: enableCounter ? canVoidBills : false,
        canManageDrawer: enableCounter ? canManageDrawer : true,
        canManageCustomers: enableCounter ? canManageCustomers : true,
        active,
      };

      const batch = writeBatch(db);
      const empRef = doc(db, 'stores', store.id, 'employees', empId);

      if (editingEmployee) {
        batch.update(empRef, {
          ...payload,
          updatedAt: serverTimestamp(),
        });
      } else {
        batch.set(empRef, {
          ownerId,
          storeId: store.id,
          ...payload,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      // 1. Sync /waiterAccess & /waiterMembers (restaurant)
      if (!isRetail) {
        const waiterAccessRef = doc(db, 'waiterAccess', accessId);
        const waiterGrantActive = active && enableMobile;

        if (enableMobile && cleanEmail) {
          if (existingWaiterGrant) {
            batch.update(waiterAccessRef, {
              storeName: store.name.slice(0, BLUEPRINT_LIMITS.STORE_NAME_MAX),
              employeeName: cleanName,
              role: resolvedRole,
              waiterEmail: cleanEmail,
              waiterUid: resolvedWaiterUid,
              canEditOrders,
              canPrintKot,
              canViewPrices,
              canSettleBills,
              active: waiterGrantActive,
              updatedAt: serverTimestamp(),
            });
          } else {
            batch.set(waiterAccessRef, {
              ownerId,
              storeId: store.id,
              storeName: store.name.slice(0, BLUEPRINT_LIMITS.STORE_NAME_MAX),
              employeeId: empId,
              employeeName: cleanName,
              role: resolvedRole,
              waiterEmail: cleanEmail,
              waiterUid: resolvedWaiterUid,
              canEditOrders,
              canPrintKot,
              canViewPrices,
              canSettleBills,
              active: waiterGrantActive,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          }

          if (resolvedWaiterUid) {
            const memberRef = doc(db, 'stores', store.id, 'waiterMembers', resolvedWaiterUid);
            if (waiterMemberUidSet.has(resolvedWaiterUid)) {
              batch.update(memberRef, {
                accessId,
                employeeId: empId,
                employeeName: cleanName,
                waiterEmail: cleanEmail,
                active: waiterGrantActive,
                updatedAt: serverTimestamp(),
              });
            } else {
              batch.set(memberRef, {
                ownerId,
                storeId: store.id,
                accessId,
                employeeId: empId,
                employeeName: cleanName,
                waiterUid: resolvedWaiterUid,
                waiterEmail: cleanEmail,
                active: waiterGrantActive,
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
              });
            }
          }
        } else if (existingWaiterGrant) {
          batch.update(waiterAccessRef, {
            active: false,
            updatedAt: serverTimestamp(),
          });
          const prevUid = existingWaiterGrant.waiterUid || editingEmployee?.waiterUid || '';
          if (prevUid && waiterMemberUidSet.has(prevUid)) {
            batch.update(doc(db, 'stores', store.id, 'waiterMembers', prevUid), {
              active: false,
              updatedAt: serverTimestamp(),
            });
          }
        }
      }

      // 2. Sync /counterAccess & /counterMembers (retail & restaurant)
      const counterAccessRef = doc(db, 'counterAccess', accessId);
      const counterGrantActive = active && enableCounter;

      if (enableCounter && cleanEmail) {
        if (existingCounterGrant) {
          batch.update(counterAccessRef, {
            storeName: store.name.slice(0, BLUEPRINT_LIMITS.STORE_NAME_MAX),
            businessType: store.businessType,
            employeeName: cleanName,
            role: resolvedRole,
            counterEmail: cleanEmail,
            counterUid: resolvedCounterUid,
            canVoidBills,
            canManageDrawer,
            canManageCustomers,
            active: counterGrantActive,
            updatedAt: serverTimestamp(),
          });
        } else {
          batch.set(counterAccessRef, {
            ownerId,
            storeId: store.id,
            storeName: store.name.slice(0, BLUEPRINT_LIMITS.STORE_NAME_MAX),
            businessType: store.businessType,
            employeeId: empId,
            employeeName: cleanName,
            role: resolvedRole,
            counterEmail: cleanEmail,
            counterUid: resolvedCounterUid,
            canVoidBills,
            canManageDrawer,
            canManageCustomers,
            active: counterGrantActive,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }

        if (resolvedCounterUid) {
          const memberRef = doc(db, 'stores', store.id, 'counterMembers', resolvedCounterUid);
          if (counterMemberUidSet.has(resolvedCounterUid)) {
            batch.update(memberRef, {
              accessId,
              employeeId: empId,
              employeeName: cleanName,
              counterEmail: cleanEmail,
              active: counterGrantActive,
              updatedAt: serverTimestamp(),
            });
          } else {
            batch.set(memberRef, {
              ownerId,
              storeId: store.id,
              accessId,
              employeeId: empId,
              employeeName: cleanName,
              counterUid: resolvedCounterUid,
              counterEmail: cleanEmail,
              active: counterGrantActive,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          }
        }
      } else if (existingCounterGrant) {
        batch.update(counterAccessRef, {
          active: false,
          updatedAt: serverTimestamp(),
        });
        const prevUid = existingCounterGrant.counterUid || editingEmployee?.counterUid || '';
        if (prevUid && counterMemberUidSet.has(prevUid)) {
          batch.update(doc(db, 'stores', store.id, 'counterMembers', prevUid), {
            active: false,
            updatedAt: serverTimestamp(),
          });
        }
      }

      await batch.commit();
      setModalOpen(false);

      if ((enableMobile || enableCounter) && (accountCreatedNow || accountAlreadyExisted)) {
        setCreatedCredentials({
          portalType: enableCounter ? 'counter' : 'waiter',
          name: cleanName,
          email: cleanEmail,
          password: accountCreatedNow ? cleanPassword : '',
          phone: phone.trim(),
          alreadyExisted: accountAlreadyExisted,
        });
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to save employee.');
      handleFirestoreError(
        err,
        editingEmployee ? OperationType.UPDATE : OperationType.CREATE,
        empPath
      );
    } finally {
      setSaving(false);
    }
  };

  const handleToggleActive = async (emp: Employee) => {
    const nextActive = !emp.active;
    if (nextActive && !isRetail && emp.mobileAccess && emp.loginEmail && !isSuperAdmin) {
      if (!storeSub.allowWaiterApp) {
        setQuotaError(
          `Waiter Mobile App is disabled on your ${storeSub.planLabel} plan. Edit ${emp.name} and turn off Mobile Access or upgrade your plan.`
        );
        return;
      }
      if (summary.mobileEnabledCount >= storeSub.maxWaiters) {
        setQuotaError(
          `Waiter Mobile limit reached (${summary.mobileEnabledCount} / ${storeSub.maxWaiters} active). Pause another waiter before reactivating ${emp.name}.`
        );
        return;
      }
    }
    if (nextActive && emp.counterAccess && emp.loginEmail && !isSuperAdmin) {
      if (summary.counterEnabledCount >= storeSub.maxCounters) {
        setQuotaError(
          `Counter Cashier limit reached (${summary.counterEnabledCount} / ${storeSub.maxCounters} active). Pause another cashier or upgrade to Multi-Counter before reactivating ${emp.name}.`
        );
        return;
      }
    }

    setQuotaError(null);
    setTogglingId(emp.id);
    const accessId = `${store.id}_${emp.id}`;
    const existingWaiterGrant = waiterAccessMap.get(accessId);
    const existingCounterGrant = counterAccessMap.get(accessId);
    const waiterUid = emp.waiterUid || existingWaiterGrant?.waiterUid || '';
    const counterUid = emp.counterUid || existingCounterGrant?.counterUid || '';
    const path = `stores/${store.id}/employees/${emp.id}`;
    try {
      const batch = writeBatch(db);
      batch.update(doc(db, 'stores', store.id, 'employees', emp.id), {
        active: nextActive,
        updatedAt: serverTimestamp(),
      });
      if (!isRetail && existingWaiterGrant) {
        const grantActive = nextActive && Boolean(emp.mobileAccess);
        batch.update(doc(db, 'waiterAccess', accessId), {
          active: grantActive,
          updatedAt: serverTimestamp(),
        });
        if (waiterUid && waiterMemberUidSet.has(waiterUid)) {
          batch.update(doc(db, 'stores', store.id, 'waiterMembers', waiterUid), {
            active: grantActive,
            updatedAt: serverTimestamp(),
          });
        }
      }
      if (existingCounterGrant) {
        const grantActive = nextActive && Boolean(emp.counterAccess);
        batch.update(doc(db, 'counterAccess', accessId), {
          active: grantActive,
          updatedAt: serverTimestamp(),
        });
        if (counterUid && counterMemberUidSet.has(counterUid)) {
          batch.update(doc(db, 'stores', store.id, 'counterMembers', counterUid), {
            active: grantActive,
            updatedAt: serverTimestamp(),
          });
        }
      }
      await batch.commit();
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, path);
    } finally {
      setTogglingId(null);
    }
  };

  const handleDeleteEmployee = async (emp: Employee) => {
    setDeletingId(emp.id);
    const accessId = `${store.id}_${emp.id}`;
    const existingWaiterGrant = waiterAccessMap.get(accessId);
    const existingCounterGrant = counterAccessMap.get(accessId);
    const waiterUid = emp.waiterUid || existingWaiterGrant?.waiterUid || '';
    const counterUid = emp.counterUid || existingCounterGrant?.counterUid || '';
    const path = `stores/${store.id}/employees/${emp.id}`;
    try {
      const batch = writeBatch(db);
      batch.delete(doc(db, 'stores', store.id, 'employees', emp.id));
      if (!isRetail && existingWaiterGrant) {
        batch.delete(doc(db, 'waiterAccess', accessId));
      }
      if (!isRetail && waiterUid && waiterMemberUidSet.has(waiterUid)) {
        batch.delete(doc(db, 'stores', store.id, 'waiterMembers', waiterUid));
      }
      if (existingCounterGrant) {
        batch.delete(doc(db, 'counterAccess', accessId));
      }
      if (counterUid && counterMemberUidSet.has(counterUid)) {
        batch.delete(doc(db, 'stores', store.id, 'counterMembers', counterUid));
      }
      await batch.commit();
      setConfirmDeleteId(null);
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, path);
    } finally {
      setDeletingId(null);
    }
  };

  const editingCurrentUid =
    portalMode === 'counter' ? editingEmployee?.counterUid : editingEmployee?.waiterUid;

  return (
    <div className="space-y-5">
      {/* Staff Accountability KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">Total Staff</div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
            {summary.total}
          </div>
        </div>
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">Active on Duty</div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-emerald-700 dark:text-emerald-400">
            {summary.activeCount}
          </div>
        </div>
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">Tracked Orders</div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
            {summary.attributedSales}
          </div>
        </div>
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">Voided Bills (Tracked)</div>
          <div
            className={`mt-1 text-2xl font-bold font-mono tabular-nums ${
              summary.attributedVoids > 0
                ? 'text-red-600 dark:text-red-400'
                : 'text-slate-900 dark:text-slate-100'
            }`}
          >
            {summary.attributedVoids}
          </div>
        </div>
      </div>

      {/* Counter / Cashier POS Logins Bar (Both Retail & Restaurant) */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          <div className="w-9 h-9 rounded-lg bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-400 flex items-center justify-center shrink-0 mt-0.5">
            <Monitor className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm font-bold font-display text-slate-900 dark:text-slate-100">
                Counter / Cashier POS Logins
              </h3>
              <span className="text-[11px] font-mono tabular-nums text-indigo-700 dark:text-indigo-400 font-semibold">
                {summary.counterEnabledCount} / {isSuperAdmin ? 'Unlimited' : storeSub.maxCounters} active · {storeSub.planShortLabel}
              </span>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 leading-relaxed">
              Give counter cashiers their own Email &amp; Password to bill customers, print receipts, manage Cash Drawer, and receive Udhaar for <strong>{store.name}</strong> — while blocking Profit Reports, Suppliers, Purchase Costs, Staff &amp; Brand Settings.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={!isSuperAdmin && summary.counterEnabledCount >= storeSub.maxCounters}
            onClick={() => openAddModal('counter')}
            className="inline-flex items-center gap-1.5 rounded-lg brand-bg px-3 py-2 text-xs font-semibold text-white whitespace-nowrap disabled:opacity-50 cursor-pointer"
          >
            <UserPlus className="w-3.5 h-3.5" />
            <span>Create Cashier Login</span>
          </button>
          <button
            type="button"
            onClick={() => void handleCopyCounterLink()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap cursor-pointer"
          >
            {copiedCounterLink ? (
              <>
                <Check className="w-3.5 h-3.5 text-emerald-600" />
                <span className="text-emerald-700 dark:text-emerald-400">Counter Link Copied</span>
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5" />
                <span>Copy Counter Link</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* Waiter Mobile App Access Bar (Restaurant Mode Only) */}
      {!isRetail && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4 flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="flex items-start gap-3 min-w-0">
            <div className="w-9 h-9 rounded-lg brand-soft-bg brand-text flex items-center justify-center shrink-0 mt-0.5">
              <Smartphone className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-bold font-display text-slate-900 dark:text-slate-100">
                  Waiter Mobile App Accounts
                </h3>
                <span className="text-[11px] font-mono tabular-nums text-emerald-700 dark:text-emerald-400 font-semibold">
                  {summary.mobileEnabledCount} / {isSuperAdmin ? 'Unlimited' : storeSub.maxWaiters} active · {storeSub.planShortLabel}
                </span>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 leading-relaxed">
                {storeSub.allowWaiterApp || isSuperAdmin
                  ? <>Create each waiter&apos;s login Email &amp; Password right here inside your restaurant. Waiters only see <strong>{store.name}</strong>&apos;s tables &amp; menu with the permissions you allow — never your sales, profits, or settings.</>
                  : <>Waiter Mobile App is disabled on your <strong>{storeSub.planLabel}</strong> plan. Contact your provider to upgrade to Online POS or Multi-Counter.</>}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={!isSuperAdmin && (!storeSub.allowWaiterApp || summary.mobileEnabledCount >= storeSub.maxWaiters)}
              onClick={() => openAddModal('waiter')}
              className="inline-flex items-center gap-1.5 rounded-lg brand-bg px-3 py-2 text-xs font-semibold text-white whitespace-nowrap disabled:opacity-50 cursor-pointer"
            >
              <UserPlus className="w-3.5 h-3.5" />
              <span>Create Waiter Account</span>
            </button>
            <button
              type="button"
              onClick={() => void handleCopyWaiterLink()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap cursor-pointer"
            >
              {copiedWaiterLink ? (
                <>
                  <Check className="w-3.5 h-3.5 text-emerald-600" />
                  <span className="text-emerald-700 dark:text-emerald-400">Link Copied</span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" />
                  <span>Copy Waiter Link</span>
                </>
              )}
            </button>
          </div>
        </div>
      )}

      {quotaError && (
        <div className="rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-4 py-3 flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5 text-xs text-amber-900 dark:text-amber-200">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
            <span>{quotaError}</span>
          </div>
          <button
            type="button"
            onClick={() => setQuotaError(null)}
            className="rounded-lg p-1 text-amber-700 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-900/50 cursor-pointer"
            aria-label="Dismiss limit notice"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Newly Provisioned Staff Login Credentials Banner */}
      {createdCredentials && (
        <div className="rounded-xl border border-emerald-200 dark:border-emerald-900/70 bg-emerald-50 dark:bg-emerald-950/35 p-4 space-y-3">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-2.5">
              <KeyRound className="w-4 h-4 text-emerald-700 dark:text-emerald-400 mt-0.5 shrink-0" />
              <div className="space-y-1">
                <div className="text-sm font-bold text-emerald-950 dark:text-emerald-200">
                  {createdCredentials.alreadyExisted
                    ? `${createdCredentials.portalType === 'counter' ? 'Counter POS' : 'Waiter'} Access Linked for ${createdCredentials.name}`
                    : `${createdCredentials.portalType === 'counter' ? 'Counter POS Cashier' : 'Waiter'} Account Created for ${createdCredentials.name}`}
                </div>
                <p className="text-xs text-emerald-900/80 dark:text-emerald-300/90 leading-relaxed">
                  {createdCredentials.alreadyExisted
                    ? `This email already had an existing account and is now linked directly to ${store.name}. Ask them to open the ${
                        createdCredentials.portalType === 'counter' ? 'Counter POS' : 'Waiter Mobile'
                      } link and sign in with their existing password or Google account.`
                    : `Share these login details with ${createdCredentials.name}. When they sign in on ${
                        createdCredentials.portalType === 'counter' ? 'Counter POS' : 'Waiter Mobile'
                      }, ${store.name}'s live counter workspace will open directly.`}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setCreatedCredentials(null)}
              className="rounded-lg p-1 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-100 dark:hover:bg-emerald-900/50 cursor-pointer"
              aria-label="Dismiss credentials banner"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 rounded-lg bg-white/85 dark:bg-slate-900/80 border border-emerald-200/80 dark:border-emerald-900/60 p-3 text-xs font-mono">
            <div className="min-w-0">
              <div className="text-[10px] font-sans text-slate-500">
                {createdCredentials.portalType === 'counter' ? 'Counter POS Link' : 'Waiter App Link'}
              </div>
              <div className="truncate text-slate-900 dark:text-slate-100">
                {createdCredentials.portalType === 'counter' ? counterAppUrl : waiterAppUrl}
              </div>
            </div>
            <div className="min-w-0">
              <div className="text-[10px] font-sans text-slate-500">Login Email</div>
              <div className="truncate text-slate-900 dark:text-slate-100">
                {createdCredentials.email}
              </div>
            </div>
            <div className="min-w-0">
              <div className="text-[10px] font-sans text-slate-500">Password</div>
              <div className="truncate text-slate-900 dark:text-slate-100">
                {createdCredentials.password || '(Existing account password)'}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void handleCopyCredentials()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-300 dark:border-emerald-800 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-semibold text-emerald-800 dark:text-emerald-300 cursor-pointer"
            >
              {copiedCreds ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedCreds ? 'Copied Details' : 'Copy Login Details'}</span>
            </button>
            <a
              href={buildWhatsAppInviteHref(
                createdCredentials.portalType,
                {
                  name: createdCredentials.name,
                  phone: createdCredentials.phone,
                  loginEmail: createdCredentials.email,
                },
                createdCredentials.password
              )}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white"
            >
              <MessageCircle className="w-3.5 h-3.5" />
              <span>Send on WhatsApp</span>
            </a>
          </div>
        </div>
      )}

      {/* Staff Directory Card */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 p-4 border-b border-slate-200 dark:border-slate-800">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search name, role, phone, CNIC..."
                className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 pl-8 pr-3 py-1.5 text-xs text-slate-900 dark:text-slate-100"
              />
            </div>

            <div className="flex items-center gap-1 p-1 rounded-lg bg-slate-100 dark:bg-slate-800">
              {(
                [
                  { id: 'all', label: 'All' },
                  { id: 'active', label: 'Active' },
                  { id: 'inactive', label: 'Inactive' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setStatusFilter(tab.id)}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md cursor-pointer ${
                    statusFilter === tab.id
                      ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-slate-100 shadow-xs'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          <button
            type="button"
            onClick={() => openAddModal('none')}
            className="inline-flex items-center gap-1.5 rounded-lg brand-bg px-3.5 py-2 text-xs font-semibold text-white whitespace-nowrap cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add Employee</span>
          </button>
        </div>

        {employees.length === 0 ? (
          <div className="p-12 text-center space-y-3">
            <Users className="w-8 h-8 mx-auto text-slate-300 dark:text-slate-600" />
            <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              No employees added yet
            </h3>
            <p className="text-sm text-slate-500 dark:text-slate-400 max-w-md mx-auto">
              Add your cashiers, waiters, or sales staff here. You can give cashiers their own Counter POS login or assign staff to every bill for accountability.
            </p>
            <button
              type="button"
              onClick={() => openAddModal('counter')}
              className="inline-flex items-center gap-1.5 rounded-lg brand-bg px-4 py-2.5 text-sm font-semibold text-white cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>Create First Cashier / Staff</span>
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400 bg-slate-50/80 dark:bg-slate-950/40">
                  <th className="py-3 px-4">Employee</th>
                  <th className="py-3 px-4">Contact & CNIC</th>
                  <th className="py-3 px-4">Shift</th>
                  <th className="py-3 px-4">Status &amp; Portal</th>
                  <th className="py-3 px-4 text-right">Orders</th>
                  <th className="py-3 px-4 text-right">Sales Total</th>
                  <th className="py-3 px-4 text-right">Voided</th>
                  <th className="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                {filteredEmployees.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="py-8 text-center text-sm text-slate-500 dark:text-slate-400">
                      No employees match your search filter.
                    </td>
                  </tr>
                ) : (
                  filteredEmployees.map((emp) => {
                    const stats = employeeStats.get(emp.id) ?? {
                      completedOrders: 0,
                      voidedOrders: 0,
                      revenue: 0,
                      discounts: 0,
                      activeTables: [],
                    };
                    const isCounter = Boolean(emp.counterAccess && emp.loginEmail);
                    const isWaiter = !isRetail && Boolean(emp.mobileAccess && emp.loginEmail);

                    return (
                      <tr
                        key={emp.id}
                        className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                      >
                        <td className="py-3 px-4">
                          <div className="font-semibold text-slate-900 dark:text-slate-100">
                            {emp.name}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400">
                            {emp.role}
                            {stats.activeTables.length > 0 && (
                              <span className="text-amber-700 dark:text-amber-400 font-medium">
                                {' '}
                                · Active: T-{stats.activeTables.join(', T-')}
                              </span>
                            )}
                          </div>
                          {emp.notes && (
                            <div className="text-[11px] text-slate-400 truncate max-w-[220px]">
                              {emp.notes}
                            </div>
                          )}
                        </td>
                        <td className="py-3 px-4 font-mono text-slate-600 dark:text-slate-300">
                          {emp.phone ? (
                            <div className="inline-flex items-center gap-1">
                              <Phone className="w-3 h-3 text-slate-400" />
                              <span>{emp.phone}</span>
                            </div>
                          ) : (
                            <span className="text-slate-400">—</span>
                          )}
                          {emp.cnic && (
                            <div className="text-[11px] text-slate-500 dark:text-slate-400">
                              ID: {emp.cnic}
                            </div>
                          )}
                        </td>
                        <td className="py-3 px-4 text-slate-600 dark:text-slate-300">
                          {emp.shift || 'Full Day'}
                        </td>
                        <td className="py-3 px-4">
                          <div className="flex flex-col items-start gap-1">
                            <button
                              type="button"
                              disabled={togglingId === emp.id}
                              onClick={() => void handleToggleActive(emp)}
                              className={`inline-flex items-center gap-1 font-medium cursor-pointer ${
                                emp.active
                                  ? 'text-emerald-700 dark:text-emerald-400'
                                  : 'text-slate-400 dark:text-slate-500'
                              }`}
                              title="Click to toggle active/inactive"
                            >
                              {emp.active ? (
                                <UserCheck className="w-3.5 h-3.5" />
                              ) : (
                                <UserX className="w-3.5 h-3.5" />
                              )}
                              <span>{emp.active ? 'Active' : 'Inactive'}</span>
                            </button>

                            {isCounter && (
                              <div className="flex flex-col">
                                <span
                                  className={`inline-flex items-center gap-1 text-[11px] font-medium ${
                                    emp.active
                                      ? 'text-indigo-700 dark:text-indigo-400'
                                      : 'text-slate-400 dark:text-slate-500'
                                  }`}
                                >
                                  <Monitor className="w-3 h-3" />
                                  <span>{emp.active ? 'Counter POS ON' : 'Counter Paused'}</span>
                                </span>
                                <span className="text-[10px] font-mono text-slate-400 truncate max-w-[175px]">
                                  {emp.loginEmail}
                                </span>
                                <span className="text-[10px] text-slate-500 dark:text-slate-400">
                                  {[
                                    'Bills',
                                    emp.canManageDrawer !== false ? 'Drawer' : null,
                                    emp.canManageCustomers !== false ? 'Udhaar' : null,
                                    emp.canVoidBills ? 'Void' : null,
                                  ]
                                    .filter(Boolean)
                                    .join(' · ')}
                                </span>
                              </div>
                            )}

                            {isWaiter && (
                              <div className="flex flex-col">
                                <span
                                  className={`inline-flex items-center gap-1 text-[11px] font-medium ${
                                    emp.active
                                      ? 'text-teal-700 dark:text-teal-400'
                                      : 'text-slate-400 dark:text-slate-500'
                                  }`}
                                >
                                  <Smartphone className="w-3 h-3" />
                                  <span>{emp.active ? 'Waiter App ON' : 'Waiter Paused'}</span>
                                </span>
                                <span className="text-[10px] font-mono text-slate-400 truncate max-w-[175px]">
                                  {emp.loginEmail}
                                </span>
                                <span className="text-[10px] text-slate-500 dark:text-slate-400">
                                  {[
                                    'Orders',
                                    emp.canEditOrders !== false ? 'Edit' : null,
                                    emp.canPrintKot !== false ? 'KOT' : null,
                                    emp.canViewPrices !== false ? 'Prices' : null,
                                  ]
                                    .filter(Boolean)
                                    .join(' · ')}
                                </span>
                              </div>
                            )}
                          </div>
                        </td>
                        <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-800 dark:text-slate-200">
                          {stats.completedOrders}
                        </td>
                        <td className="py-3 px-4 text-right font-mono tabular-nums font-semibold text-slate-900 dark:text-slate-100">
                          {formatMoney(stats.revenue, store.currency)}
                        </td>
                        <td className="py-3 px-4 text-right font-mono tabular-nums">
                          {stats.voidedOrders > 0 ? (
                            <span className="inline-flex items-center gap-1 text-red-600 dark:text-red-400 font-semibold">
                              <AlertTriangle className="w-3 h-3" />
                              <span>{stats.voidedOrders}</span>
                            </span>
                          ) : (
                            <span className="text-slate-400">0</span>
                          )}
                        </td>
                        <td className="py-3 px-4 text-right">
                          {confirmDeleteId === emp.id ? (
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                disabled={deletingId === emp.id}
                                onClick={() => void handleDeleteEmployee(emp)}
                                className="rounded-md bg-red-600 px-2 py-1 text-[11px] font-semibold text-white cursor-pointer"
                              >
                                {deletingId === emp.id ? '...' : 'Confirm'}
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(null)}
                                className="text-[11px] text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 px-1.5 py-1 cursor-pointer"
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <div className="inline-flex items-center gap-1">
                              {emp.active && isCounter && (
                                <a
                                  href={buildWhatsAppInviteHref('counter', emp)}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-semibold text-indigo-700 dark:text-indigo-400 bg-indigo-50 dark:bg-indigo-950/40 hover:bg-indigo-100 dark:hover:bg-indigo-950/70 transition-colors"
                                  title="Send Counter POS login invite on WhatsApp"
                                >
                                  <MessageCircle className="w-3.5 h-3.5" />
                                  <span className="hidden sm:inline">Invite</span>
                                </a>
                              )}
                              {emp.active && isWaiter && (
                                <a
                                  href={buildWhatsAppInviteHref('waiter', emp)}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950/40 hover:bg-emerald-100 dark:hover:bg-emerald-950/70 transition-colors"
                                  title="Send Waiter Mobile App invite on WhatsApp"
                                >
                                  <MessageCircle className="w-3.5 h-3.5" />
                                  <span className="hidden sm:inline">Invite</span>
                                </a>
                              )}
                              <button
                                type="button"
                                onClick={() => openEditModal(emp)}
                                className="rounded-lg p-1.5 text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                                title="Edit employee"
                              >
                                <Edit3 className="w-4 h-4" />
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(emp.id)}
                                className="rounded-lg p-1.5 text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 cursor-pointer"
                                title="Delete employee"
                              >
                                <Trash2 className="w-4 h-4" />
                              </button>
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Add / Edit Employee Modal */}
      {modalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 p-4 overflow-y-auto"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 shadow-2xl my-auto space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-base font-bold font-display text-slate-900 dark:text-slate-100">
                  {editingEmployee ? 'Edit Employee' : 'Add New Employee'}
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Active employees appear in Billing and can be given Counter or Waiter login access.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={(e) => void handleSaveEmployee(e)} className="space-y-3.5">
              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Employee Full Name *
                </label>
                <input
                  type="text"
                  required
                  maxLength={BLUEPRINT_LIMITS.EMPLOYEE_NAME_MAX}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g., Ali Khan"
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Role / Position *
                  </label>
                  <select
                    value={roleChoice}
                    onChange={(e) => setRoleChoice(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                  >
                    {existingRoles.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                    <option value={NEW_ROLE_OPTION}>+ Custom Role...</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Shift
                  </label>
                  <select
                    value={shift}
                    onChange={(e) => setShift(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                  >
                    {SHIFT_OPTIONS.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {roleChoice === NEW_ROLE_OPTION && (
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Custom Role Name *
                  </label>
                  <input
                    type="text"
                    required
                    maxLength={BLUEPRINT_LIMITS.EMPLOYEE_ROLE_MAX}
                    value={customRole}
                    onChange={(e) => setCustomRole(e.target.value)}
                    placeholder="e.g., Floor Supervisor"
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                  />
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Phone Number (Optional)
                  </label>
                  <input
                    type="tel"
                    maxLength={BLUEPRINT_LIMITS.PHONE_MAX}
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    placeholder="0300-1234567"
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm font-mono text-slate-900 dark:text-slate-100"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    CNIC / Staff ID (Optional)
                  </label>
                  <input
                    type="text"
                    maxLength={BLUEPRINT_LIMITS.EMPLOYEE_CNIC_MAX}
                    value={cnic}
                    onChange={(e) => setCnic(e.target.value)}
                    placeholder="35202-1234567-1"
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm font-mono text-slate-900 dark:text-slate-100"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Notes / Address (Optional)
                </label>
                <input
                  type="text"
                  maxLength={BLUEPRINT_LIMITS.EMPLOYEE_NOTES_MAX}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="Salary note, joining date, or home address..."
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                />
              </div>

              {/* Portal Login Access Switcher */}
              <div className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950/60 p-3.5 space-y-3">
                <div>
                  <div className="text-xs font-semibold text-slate-800 dark:text-slate-200 mb-1.5">
                    Staff Login Portal Access
                  </div>
                  <div className={`grid gap-1 p-1 rounded-lg bg-slate-200/80 dark:bg-slate-800 ${isRetail ? 'grid-cols-2' : 'grid-cols-3'}`}>
                    <button
                      type="button"
                      onClick={() => setPortalMode('none')}
                      className={`rounded-md py-1.5 text-[11px] font-semibold transition-colors cursor-pointer ${
                        portalMode === 'none'
                          ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                          : 'text-slate-600 dark:text-slate-400'
                      }`}
                    >
                      No Login
                    </button>
                    <button
                      type="button"
                      onClick={() => setPortalMode('counter')}
                      className={`rounded-md py-1.5 text-[11px] font-semibold transition-colors cursor-pointer ${
                        portalMode === 'counter'
                          ? 'bg-white dark:bg-slate-900 text-indigo-700 dark:text-indigo-300 shadow-xs'
                          : 'text-slate-600 dark:text-slate-400'
                      }`}
                    >
                      Counter POS
                    </button>
                    {!isRetail && (
                      <button
                        type="button"
                        onClick={() => setPortalMode('waiter')}
                        className={`rounded-md py-1.5 text-[11px] font-semibold transition-colors cursor-pointer ${
                          portalMode === 'waiter'
                            ? 'bg-white dark:bg-slate-900 text-teal-700 dark:text-teal-300 shadow-xs'
                            : 'text-slate-600 dark:text-slate-400'
                        }`}
                      >
                        Waiter Mobile
                      </button>
                    )}
                  </div>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1.5">
                    {portalMode === 'counter'
                      ? `Creates/links a Cashier Counter POS login under ${store.name}.`
                      : portalMode === 'waiter'
                        ? `Creates/links a Waiter Mobile login under ${store.name}.`
                        : 'Staff appears in Billing dropdowns only (no separate sign-in account).'}
                  </p>
                </div>

                {portalMode !== 'none' && (
                  <div className="space-y-3 pt-2 border-t border-slate-200 dark:border-slate-800">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                        {portalMode === 'counter' ? 'Cashier Login Email *' : 'Waiter Login Email *'}
                      </label>
                      <input
                        type="email"
                        required
                        maxLength={BLUEPRINT_LIMITS.EMPLOYEE_EMAIL_MAX}
                        value={loginEmail}
                        onChange={(e) => setLoginEmail(e.target.value)}
                        placeholder={
                          portalMode === 'counter' ? 'cashier@gmail.com' : 'ali.waiter@gmail.com'
                        }
                        className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2 text-sm font-mono text-slate-900 dark:text-slate-100"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                        {editingCurrentUid
                          ? 'Login Password (Leave blank to keep existing)'
                          : 'Create Password (6+ characters)'}
                      </label>
                      <div className="relative">
                        <Lock className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                        <input
                          type={showLoginPassword ? 'text' : 'password'}
                          minLength={6}
                          value={loginPassword}
                          onChange={(e) => setLoginPassword(e.target.value)}
                          placeholder={
                            editingCurrentUid
                              ? 'Already created — leave blank'
                              : portalMode === 'counter'
                                ? 'Set password e.g. counter123'
                                : 'Set password e.g. waiter123'
                          }
                          className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 pl-8 pr-9 py-2 text-sm text-slate-900 dark:text-slate-100"
                        />
                        <button
                          type="button"
                          onClick={() => setShowLoginPassword((v) => !v)}
                          className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                          aria-label={showLoginPassword ? 'Hide password' : 'Show password'}
                        >
                          {showLoginPassword ? (
                            <EyeOff className="w-4 h-4" />
                          ) : (
                            <Eye className="w-4 h-4" />
                          )}
                        </button>
                      </div>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                        Creates the staff login directly inside your Owner console without logging you out. Leave blank only if linking an existing Google account.
                      </p>
                    </div>

                    {portalMode === 'counter' ? (
                      <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3 space-y-2">
                        <div className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-700 dark:text-slate-300">
                          <ShieldCheck className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
                          <span>Counter Permissions for This Cashier</span>
                        </div>
                        <label className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                          <input type="checkbox" checked disabled className="rounded border-slate-300" />
                          <span>
                            POS Billing, Thermal Receipts{isRetail ? ', Barcode Labels' : ', Kitchen Display & KOT'} &amp; View Bills
                          </span>
                        </label>
                        <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={canManageDrawer}
                            onChange={(e) => setCanManageDrawer(e.target.checked)}
                            className="rounded border-slate-300"
                          />
                          <span>Open / Close Cash Drawer &amp; Record Daily Expenses</span>
                        </label>
                        <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={canManageCustomers}
                            onChange={(e) => setCanManageCustomers(e.target.checked)}
                            className="rounded border-slate-300"
                          />
                          <span>Manage Customer Udhaar &amp; Receive Wasooli Payments</span>
                        </label>
                        <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={canVoidBills}
                            onChange={(e) => setCanVoidBills(e.target.checked)}
                            className="rounded border-slate-300"
                          />
                          <span>Allow Voiding Completed Bills &amp; Restoring Stock</span>
                        </label>
                        <p className="text-[10px] text-slate-400 pt-0.5">
                          Gross Profit reports, Purchase Bills, Suppliers, Staff PII, Backup/Restore, and Brand Settings are always hidden &amp; blocked.
                        </p>
                      </div>
                    ) : (
                      <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3 space-y-2">
                        <div className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-700 dark:text-slate-300">
                          <ShieldCheck className="w-3.5 h-3.5 brand-text" />
                          <span>Restaurant Access Allowed for This Waiter</span>
                        </div>
                        <label className="flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                          <input type="checkbox" checked disabled className="rounded border-slate-300" />
                          <span>View Live Tables, Menu &amp; Place New / Add-On Orders</span>
                        </label>
                        <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={canEditOrders}
                            onChange={(e) => setCanEditOrders(e.target.checked)}
                            className="rounded border-slate-300"
                          />
                          <span>Edit or Cancel Items on Occupied Tables</span>
                        </label>
                        <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={canPrintKot}
                            onChange={(e) => setCanPrintKot(e.target.checked)}
                            className="rounded border-slate-300"
                          />
                          <span>Print &amp; Reprint Kitchen Order Tickets (KOT)</span>
                        </label>
                        <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={canViewPrices}
                            onChange={(e) => setCanViewPrices(e.target.checked)}
                            className="rounded border-slate-300"
                          />
                          <span>View Menu Item Prices &amp; Table Subtotals</span>
                        </label>
                        <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={canSettleBills}
                            onChange={(e) => setCanSettleBills(e.target.checked)}
                            className="rounded border-slate-300"
                          />
                          <span>Collect Cash &amp; Complete Table Bills (Alert Counter)</span>
                        </label>
                        <p className="text-[10px] text-slate-400 pt-0.5">
                          Sales reports, profit, cost prices, inventory edits, and store settings are always blocked for waiters.
                        </p>
                      </div>
                    )}
                  </div>
                )}
              </div>

              <label className="flex items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={active}
                  onChange={(e) => setActive(e.target.checked)}
                  className="rounded border-slate-300"
                />
                <span>Active employee (show in Billing dropdown)</span>
              </label>

              {formError && (
                <div className="rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 px-3 py-2 text-xs text-red-700 dark:text-red-300">
                  {formError}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 px-4 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="rounded-lg brand-bg px-4 py-2 text-xs font-semibold text-white disabled:opacity-50 cursor-pointer"
                >
                  {saving ? 'Saving...' : editingEmployee ? 'Update Employee' : 'Save Employee'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
