import {
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  Timestamp,
  where,
  writeBatch,
  type DocumentReference,
} from 'firebase/firestore';
import { commitFirestoreWrite, db } from '../firebase';
import { BLUEPRINT_LIMITS, type BusinessType, type StoreConfig } from '../types';
import { getTodayDateKey } from './posHelpers';

export const BACKUP_COLLECTIONS = [
  'products',
  'customers',
  'customerLedger',
  'suppliers',
  'purchaseBills',
  'supplierPayments',
  'employees',
  'sales',
  'stockLogs',
  'expenses',
  'cashShifts',
] as const;

export type BackupCollectionName = (typeof BACKUP_COLLECTIONS)[number];

export interface SerializedDoc extends Record<string, unknown> {
  id: string;
}

export interface StoreBackupPayload {
  app: 'BazaarFlow POS';
  version: 1;
  exportedAtIso: string;
  sourceStoreId: string;
  sourceStoreName: string;
  sourceBusinessType: BusinessType;
  storeProfile: {
    name: string;
    businessType: BusinessType;
    logoDataUrl: string;
    primaryColor: string;
    accentColor: string;
    currency: string;
    taxRate: number;
    tableCount?: number;
    serviceChargeRate?: number;
    defaultDeliveryFee?: number;
    address: string;
    phone: string;
    receiptFooter: string;
    fbrEnabled?: boolean;
    fbrEnvironment?: 'sandbox' | 'production';
    fbrPosId?: string;
    fbrNtn?: string;
    fbrStrn?: string;
    fbrBranchCode?: string;
    walletEnabled?: boolean;
    walletEnvironment?: 'sandbox' | 'production';
    jazzcashEnabled?: boolean;
    jazzcashTillId?: string;
    jazzcashAccountNumber?: string;
    easypaisaEnabled?: boolean;
    easypaisaStoreId?: string;
    easypaisaAccountNumber?: string;
  };
  collections: Record<BackupCollectionName, SerializedDoc[]>;
}

export interface ParsedBackupSummary {
  backup: StoreBackupPayload;
  counts: Record<BackupCollectionName, number>;
  totalRecords: number;
}

export interface RestoreBackupResult {
  restoredCount: number;
  skippedCount: number;
  brandSettingsUpdated: boolean;
  perCollection: Record<BackupCollectionName, { restored: number; skipped: number }>;
}

interface QueuedBatchOp {
  type: 'set' | 'update';
  ref: DocumentReference;
  data: Record<string, unknown>;
}

function isTimestampLike(val: unknown): val is { toMillis: () => number } {
  return (
    typeof val === 'object' &&
    val !== null &&
    'toMillis' in val &&
    typeof (val as { toMillis?: unknown }).toMillis === 'function'
  );
}

function serializeValue(val: unknown): unknown {
  if (val instanceof Timestamp || isTimestampLike(val)) {
    return { __bfTimestampMs: val.toMillis() };
  }
  if (Array.isArray(val)) {
    return val.map((item) => serializeValue(item));
  }
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = serializeValue(v);
      }
    }
    return out;
  }
  return val;
}

function clampStr(val: unknown, maxLen: number, fallback = ''): string {
  const s = typeof val === 'string' ? val : val == null ? fallback : String(val);
  return s.slice(0, maxLen);
}

function clampNum(val: unknown, min: number, max: number, fallback = 0): number {
  const n = typeof val === 'number' ? val : Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Number(n.toFixed(2))));
}

function validDateKey(val: unknown): string {
  if (typeof val === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(val)) {
    return val;
  }
  return getTodayDateKey();
}

function isValidSafeDocId(id: unknown): id is string {
  return (
    typeof id === 'string' &&
    id.length >= 1 &&
    id.length <= 128 &&
    /^[a-zA-Z0-9_-]+$/.test(id)
  );
}

async function commitOpsInChunks(ops: QueuedBatchOp[], chunkSize = 250): Promise<void> {
  for (let i = 0; i < ops.length; i += chunkSize) {
    const chunk = ops.slice(i, i + chunkSize);
    const batch = writeBatch(db);
    for (const op of chunk) {
      if (op.type === 'set') {
        batch.set(op.ref, op.data);
      } else {
        batch.update(op.ref, op.data);
      }
    }
    await commitFirestoreWrite(() => batch.commit());
  }
}

export async function exportStoreBackupJson(
  store: StoreConfig,
  ownerId: string
): Promise<{ filename: string; totalRecords: number; counts: Record<BackupCollectionName, number> }> {
  const storeSnap = await getDoc(doc(db, 'stores', store.id));
  const rawStore = (storeSnap.exists() ? storeSnap.data() : store) as Partial<StoreConfig>;

  const collectionsData = {} as Record<BackupCollectionName, SerializedDoc[]>;
  const counts = {} as Record<BackupCollectionName, number>;
  let totalRecords = 0;

  await Promise.all(
    BACKUP_COLLECTIONS.map(async (colName) => {
      const q = query(
        collection(db, 'stores', store.id, colName),
        where('ownerId', '==', ownerId)
      );
      const snap = await getDocs(q);
      const docs: SerializedDoc[] = snap.docs.map((d) => {
        const serialized = serializeValue(d.data()) as Record<string, unknown>;
        return {
          ...serialized,
          id: d.id,
        };
      });
      collectionsData[colName] = docs;
      counts[colName] = docs.length;
      totalRecords += docs.length;
    })
  );

  const payload: StoreBackupPayload = {
    app: 'BazaarFlow POS',
    version: 1,
    exportedAtIso: new Date().toISOString(),
    sourceStoreId: store.id,
    sourceStoreName: rawStore.name || store.name,
    sourceBusinessType: rawStore.businessType || store.businessType,
    storeProfile: {
      name: rawStore.name || store.name,
      businessType: rawStore.businessType || store.businessType,
      logoDataUrl: rawStore.logoDataUrl ?? store.logoDataUrl ?? '',
      primaryColor: rawStore.primaryColor || store.primaryColor,
      accentColor: rawStore.accentColor || store.accentColor,
      currency: rawStore.currency || store.currency,
      taxRate: Number(rawStore.taxRate ?? store.taxRate ?? 0),
      ...(typeof (rawStore.tableCount ?? store.tableCount) === 'number'
        ? { tableCount: Number(rawStore.tableCount ?? store.tableCount) }
        : {}),
      ...(typeof (rawStore.serviceChargeRate ?? store.serviceChargeRate) === 'number'
        ? { serviceChargeRate: Number(rawStore.serviceChargeRate ?? store.serviceChargeRate) }
        : {}),
      ...(typeof (rawStore.defaultDeliveryFee ?? store.defaultDeliveryFee) === 'number'
        ? { defaultDeliveryFee: Number(rawStore.defaultDeliveryFee ?? store.defaultDeliveryFee) }
        : {}),
      address: rawStore.address ?? store.address ?? '',
      phone: rawStore.phone ?? store.phone ?? '',
      receiptFooter: rawStore.receiptFooter ?? store.receiptFooter ?? '',
      ...(typeof (rawStore.fbrEnabled ?? store.fbrEnabled) === 'boolean'
        ? { fbrEnabled: Boolean(rawStore.fbrEnabled ?? store.fbrEnabled) }
        : {}),
      ...(rawStore.fbrEnvironment === 'production' || rawStore.fbrEnvironment === 'sandbox'
        ? { fbrEnvironment: rawStore.fbrEnvironment }
        : store.fbrEnvironment
        ? { fbrEnvironment: store.fbrEnvironment }
        : {}),
      ...(typeof (rawStore.fbrPosId ?? store.fbrPosId) === 'string' && (rawStore.fbrPosId ?? store.fbrPosId)
        ? { fbrPosId: String(rawStore.fbrPosId ?? store.fbrPosId) }
        : {}),
      ...(typeof (rawStore.fbrNtn ?? store.fbrNtn) === 'string' && (rawStore.fbrNtn ?? store.fbrNtn)
        ? { fbrNtn: String(rawStore.fbrNtn ?? store.fbrNtn) }
        : {}),
      ...(typeof (rawStore.fbrStrn ?? store.fbrStrn) === 'string' && (rawStore.fbrStrn ?? store.fbrStrn)
        ? { fbrStrn: String(rawStore.fbrStrn ?? store.fbrStrn) }
        : {}),
      ...(typeof (rawStore.fbrBranchCode ?? store.fbrBranchCode) === 'string' &&
      (rawStore.fbrBranchCode ?? store.fbrBranchCode)
        ? { fbrBranchCode: String(rawStore.fbrBranchCode ?? store.fbrBranchCode) }
        : {}),
      ...(typeof (rawStore.walletEnabled ?? store.walletEnabled) === 'boolean'
        ? { walletEnabled: Boolean(rawStore.walletEnabled ?? store.walletEnabled) }
        : {}),
      ...(rawStore.walletEnvironment === 'production' || rawStore.walletEnvironment === 'sandbox'
        ? { walletEnvironment: rawStore.walletEnvironment }
        : store.walletEnvironment
        ? { walletEnvironment: store.walletEnvironment }
        : {}),
      ...(typeof (rawStore.jazzcashEnabled ?? store.jazzcashEnabled) === 'boolean'
        ? { jazzcashEnabled: Boolean(rawStore.jazzcashEnabled ?? store.jazzcashEnabled) }
        : {}),
      ...(typeof (rawStore.jazzcashTillId ?? store.jazzcashTillId) === 'string' &&
      (rawStore.jazzcashTillId ?? store.jazzcashTillId)
        ? { jazzcashTillId: String(rawStore.jazzcashTillId ?? store.jazzcashTillId) }
        : {}),
      ...(typeof (rawStore.jazzcashAccountNumber ?? store.jazzcashAccountNumber) === 'string' &&
      (rawStore.jazzcashAccountNumber ?? store.jazzcashAccountNumber)
        ? {
            jazzcashAccountNumber: String(
              rawStore.jazzcashAccountNumber ?? store.jazzcashAccountNumber
            ),
          }
        : {}),
      ...(typeof (rawStore.easypaisaEnabled ?? store.easypaisaEnabled) === 'boolean'
        ? { easypaisaEnabled: Boolean(rawStore.easypaisaEnabled ?? store.easypaisaEnabled) }
        : {}),
      ...(typeof (rawStore.easypaisaStoreId ?? store.easypaisaStoreId) === 'string' &&
      (rawStore.easypaisaStoreId ?? store.easypaisaStoreId)
        ? { easypaisaStoreId: String(rawStore.easypaisaStoreId ?? store.easypaisaStoreId) }
        : {}),
      ...(typeof (rawStore.easypaisaAccountNumber ?? store.easypaisaAccountNumber) === 'string' &&
      (rawStore.easypaisaAccountNumber ?? store.easypaisaAccountNumber)
        ? {
            easypaisaAccountNumber: String(
              rawStore.easypaisaAccountNumber ?? store.easypaisaAccountNumber
            ),
          }
        : {}),
    },
    collections: collectionsData,
  };

  const jsonStr = JSON.stringify(payload, null, 2);
  const blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8;' });
  const slug =
    store.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'store';
  const filename = `bazaarflow-backup-${slug}-${getTodayDateKey()}.json`;

  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);

  return { filename, totalRecords, counts };
}

export function parseBackupFileText(rawText: string): ParsedBackupSummary {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error('Invalid JSON file. Please choose a valid BazaarFlow POS backup (.json) file.');
  }

  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('Backup file format is invalid.');
  }

  const candidate = parsed as Partial<StoreBackupPayload>;
  if (candidate.app !== 'BazaarFlow POS' || candidate.version !== 1 || !candidate.collections) {
    throw new Error('This file is not a recognized BazaarFlow POS v1 backup.');
  }

  const counts = {} as Record<BackupCollectionName, number>;
  const normalizedCollections = {} as Record<BackupCollectionName, SerializedDoc[]>;
  let totalRecords = 0;

  for (const colName of BACKUP_COLLECTIONS) {
    const rawList = (candidate.collections as Record<string, unknown>)[colName];
    const list = Array.isArray(rawList)
      ? rawList.filter(
          (item): item is SerializedDoc =>
            typeof item === 'object' &&
            item !== null &&
            isValidSafeDocId((item as { id?: unknown }).id)
        )
      : [];
    normalizedCollections[colName] = list;
    counts[colName] = list.length;
    totalRecords += list.length;
  }

  const backup: StoreBackupPayload = {
    app: 'BazaarFlow POS',
    version: 1,
    exportedAtIso:
      typeof candidate.exportedAtIso === 'string' ? candidate.exportedAtIso : new Date().toISOString(),
    sourceStoreId: typeof candidate.sourceStoreId === 'string' ? candidate.sourceStoreId : '',
    sourceStoreName:
      typeof candidate.sourceStoreName === 'string' && candidate.sourceStoreName.trim()
        ? candidate.sourceStoreName
        : 'Unknown Brand',
    sourceBusinessType:
      candidate.sourceBusinessType === 'restaurant' ? 'restaurant' : 'retail',
    storeProfile: {
      name:
        typeof candidate.storeProfile?.name === 'string' && candidate.storeProfile.name.trim()
          ? candidate.storeProfile.name
          : candidate.sourceStoreName || 'Restored Brand',
      businessType:
        candidate.storeProfile?.businessType === 'restaurant' ? 'restaurant' : 'retail',
      logoDataUrl:
        typeof candidate.storeProfile?.logoDataUrl === 'string'
          ? candidate.storeProfile.logoDataUrl
          : '',
      primaryColor:
        typeof candidate.storeProfile?.primaryColor === 'string' &&
        BLUEPRINT_LIMITS.HEX_COLOR_REGEX.test(candidate.storeProfile.primaryColor)
          ? candidate.storeProfile.primaryColor
          : '#0F766E',
      accentColor:
        typeof candidate.storeProfile?.accentColor === 'string' &&
        BLUEPRINT_LIMITS.HEX_COLOR_REGEX.test(candidate.storeProfile.accentColor)
          ? candidate.storeProfile.accentColor
          : '#14B8A6',
      currency:
        typeof candidate.storeProfile?.currency === 'string' && candidate.storeProfile.currency.trim()
          ? candidate.storeProfile.currency
          : 'PKR',
      taxRate: clampNum(candidate.storeProfile?.taxRate, 0, BLUEPRINT_LIMITS.TAX_RATE_MAX, 0),
      ...(typeof candidate.storeProfile?.tableCount === 'number'
        ? {
            tableCount: Math.round(
              clampNum(
                candidate.storeProfile.tableCount,
                1,
                BLUEPRINT_LIMITS.TABLE_COUNT_MAX,
                BLUEPRINT_LIMITS.TABLE_COUNT_DEFAULT
              )
            ),
          }
        : {}),
      ...(typeof candidate.storeProfile?.serviceChargeRate === 'number'
        ? {
            serviceChargeRate: clampNum(
              candidate.storeProfile.serviceChargeRate,
              0,
              BLUEPRINT_LIMITS.SERVICE_CHARGE_MAX,
              0
            ),
          }
        : {}),
      ...(typeof candidate.storeProfile?.defaultDeliveryFee === 'number'
        ? {
            defaultDeliveryFee: clampNum(
              candidate.storeProfile.defaultDeliveryFee,
              0,
              BLUEPRINT_LIMITS.DELIVERY_FEE_MAX,
              0
            ),
          }
        : {}),
      address: typeof candidate.storeProfile?.address === 'string' ? candidate.storeProfile.address : '',
      phone: typeof candidate.storeProfile?.phone === 'string' ? candidate.storeProfile.phone : '',
      receiptFooter:
        typeof candidate.storeProfile?.receiptFooter === 'string'
          ? candidate.storeProfile.receiptFooter
          : '',
      ...(typeof candidate.storeProfile?.fbrEnabled === 'boolean'
        ? { fbrEnabled: candidate.storeProfile.fbrEnabled }
        : {}),
      ...(candidate.storeProfile?.fbrEnvironment === 'production' ||
      candidate.storeProfile?.fbrEnvironment === 'sandbox'
        ? { fbrEnvironment: candidate.storeProfile.fbrEnvironment }
        : {}),
      ...(typeof candidate.storeProfile?.fbrPosId === 'string'
        ? { fbrPosId: candidate.storeProfile.fbrPosId }
        : {}),
      ...(typeof candidate.storeProfile?.fbrNtn === 'string'
        ? { fbrNtn: candidate.storeProfile.fbrNtn }
        : {}),
      ...(typeof candidate.storeProfile?.fbrStrn === 'string'
        ? { fbrStrn: candidate.storeProfile.fbrStrn }
        : {}),
      ...(typeof candidate.storeProfile?.fbrBranchCode === 'string'
        ? { fbrBranchCode: candidate.storeProfile.fbrBranchCode }
        : {}),
    },
    collections: normalizedCollections,
  };

  return { backup, counts, totalRecords };
}

export async function restoreStoreBackupJson(params: {
  backup: StoreBackupPayload;
  targetStore: StoreConfig;
  ownerId: string;
  restoreBrandSettings?: boolean;
}): Promise<RestoreBackupResult> {
  const { backup, targetStore, ownerId, restoreBrandSettings = false } = params;
  const storeId = targetStore.id;
  const isRetailTarget = targetStore.businessType === 'retail';

  const perCollection = {} as Record<BackupCollectionName, { restored: number; skipped: number }>;
  const existingIdsByCol = {} as Record<BackupCollectionName, Set<string>>;
  let existingOpenShiftCount = 0;

  await Promise.all(
    BACKUP_COLLECTIONS.map(async (colName) => {
      const q = query(collection(db, 'stores', storeId, colName), where('ownerId', '==', ownerId));
      const snap = await getDocs(q);
      const idSet = new Set<string>();
      snap.docs.forEach((d) => {
        idSet.add(d.id);
        if (colName === 'cashShifts' && d.data().status === 'open') {
          existingOpenShiftCount += 1;
        }
      });
      existingIdsByCol[colName] = idSet;
      perCollection[colName] = { restored: 0, skipped: 0 };
    })
  );

  const phase1Ops: QueuedBatchOp[] = [];
  const phase2Ops: QueuedBatchOp[] = [];
  const phase3Ops: QueuedBatchOp[] = [];

  // Optional Tier-1 brand/receipt settings restore (never alters subscription or businessType)
  let brandSettingsUpdated = false;
  if (restoreBrandSettings) {
    const p = backup.storeProfile;
    const brandUpdate: Record<string, unknown> = {
      name: clampStr(p.name, BLUEPRINT_LIMITS.STORE_NAME_MAX, targetStore.name) || targetStore.name,
      primaryColor: BLUEPRINT_LIMITS.HEX_COLOR_REGEX.test(p.primaryColor)
        ? p.primaryColor
        : targetStore.primaryColor,
      accentColor: BLUEPRINT_LIMITS.HEX_COLOR_REGEX.test(p.accentColor)
        ? p.accentColor
        : targetStore.accentColor,
      currency: clampStr(p.currency, BLUEPRINT_LIMITS.CURRENCY_MAX, targetStore.currency) || 'PKR',
      taxRate: clampNum(p.taxRate, 0, BLUEPRINT_LIMITS.TAX_RATE_MAX, targetStore.taxRate),
      address: clampStr(p.address, BLUEPRINT_LIMITS.ADDRESS_MAX),
      phone: clampStr(p.phone, BLUEPRINT_LIMITS.PHONE_MAX),
      receiptFooter: clampStr(p.receiptFooter, BLUEPRINT_LIMITS.RECEIPT_FOOTER_MAX),
      ...(typeof p.fbrEnabled === 'boolean' ? { fbrEnabled: p.fbrEnabled } : {}),
      ...(p.fbrEnvironment === 'production' || p.fbrEnvironment === 'sandbox'
        ? { fbrEnvironment: p.fbrEnvironment }
        : {}),
      ...(typeof p.fbrPosId === 'string'
        ? { fbrPosId: clampStr(p.fbrPosId, BLUEPRINT_LIMITS.FBR_POS_ID_MAX) }
        : {}),
      ...(typeof p.fbrNtn === 'string'
        ? { fbrNtn: clampStr(p.fbrNtn, BLUEPRINT_LIMITS.FBR_NTN_MAX) }
        : {}),
      ...(typeof p.fbrStrn === 'string'
        ? { fbrStrn: clampStr(p.fbrStrn, BLUEPRINT_LIMITS.FBR_STRN_MAX) }
        : {}),
      ...(typeof p.fbrBranchCode === 'string'
        ? { fbrBranchCode: clampStr(p.fbrBranchCode, BLUEPRINT_LIMITS.FBR_BRANCH_MAX) }
        : {}),
      ...(typeof p.walletEnabled === 'boolean' ? { walletEnabled: p.walletEnabled } : {}),
      ...(p.walletEnvironment === 'production' || p.walletEnvironment === 'sandbox'
        ? { walletEnvironment: p.walletEnvironment }
        : {}),
      ...(typeof p.jazzcashEnabled === 'boolean' ? { jazzcashEnabled: p.jazzcashEnabled } : {}),
      ...(typeof p.jazzcashTillId === 'string'
        ? { jazzcashTillId: clampStr(p.jazzcashTillId, BLUEPRINT_LIMITS.WALLET_TILL_ID_MAX) }
        : {}),
      ...(typeof p.jazzcashAccountNumber === 'string'
        ? {
            jazzcashAccountNumber: clampStr(
              p.jazzcashAccountNumber,
              BLUEPRINT_LIMITS.WALLET_ACCOUNT_MAX
            ),
          }
        : {}),
      ...(typeof p.easypaisaEnabled === 'boolean'
        ? { easypaisaEnabled: p.easypaisaEnabled }
        : {}),
      ...(typeof p.easypaisaStoreId === 'string'
        ? { easypaisaStoreId: clampStr(p.easypaisaStoreId, BLUEPRINT_LIMITS.WALLET_TILL_ID_MAX) }
        : {}),
      ...(typeof p.easypaisaAccountNumber === 'string'
        ? {
            easypaisaAccountNumber: clampStr(
              p.easypaisaAccountNumber,
              BLUEPRINT_LIMITS.WALLET_ACCOUNT_MAX
            ),
          }
        : {}),
      updatedAt: serverTimestamp(),
    };
    if (!isRetailTarget) {
      if (typeof p.tableCount === 'number') {
        brandUpdate.tableCount = Math.round(
          clampNum(p.tableCount, 1, BLUEPRINT_LIMITS.TABLE_COUNT_MAX, BLUEPRINT_LIMITS.TABLE_COUNT_DEFAULT)
        );
      }
      if (typeof p.serviceChargeRate === 'number') {
        brandUpdate.serviceChargeRate = clampNum(
          p.serviceChargeRate,
          0,
          BLUEPRINT_LIMITS.SERVICE_CHARGE_MAX,
          0
        );
      }
      if (typeof p.defaultDeliveryFee === 'number') {
        brandUpdate.defaultDeliveryFee = clampNum(
          p.defaultDeliveryFee,
          0,
          BLUEPRINT_LIMITS.DELIVERY_FEE_MAX,
          0
        );
      }
    }
    phase1Ops.push({
      type: 'update',
      ref: doc(db, 'stores', storeId),
      data: brandUpdate,
    });
    brandSettingsUpdated = true;
  }

  // Track available suppliers for purchaseBills `existsAfter` security rule check
  const availableSupplierIds = new Set<string>(existingIdsByCol.suppliers);

  // ── Phase 1: Suppliers ──
  for (const raw of backup.collections.suppliers) {
    if (existingIdsByCol.suppliers.has(raw.id)) {
      perCollection.suppliers.skipped += 1;
      continue;
    }
    const cleanName = clampStr(raw.name, BLUEPRINT_LIMITS.SUPPLIER_NAME_MAX).trim();
    if (!cleanName) {
      perCollection.suppliers.skipped += 1;
      continue;
    }
    availableSupplierIds.add(raw.id);
    const data: Record<string, unknown> = {
      ownerId,
      storeId,
      name: cleanName,
      contactPerson: clampStr(raw.contactPerson, BLUEPRINT_LIMITS.EMPLOYEE_NAME_MAX),
      phone: clampStr(raw.phone, BLUEPRINT_LIMITS.PHONE_MAX),
      address: clampStr(raw.address, BLUEPRINT_LIMITS.CUSTOMER_ADDRESS_MAX),
      payableBalance: clampNum(raw.payableBalance, 0, 100000000, 0),
      totalPurchased: clampNum(raw.totalPurchased, 0, 100000000, 0),
      totalPaid: clampNum(raw.totalPaid, 0, 100000000, 0),
      billCount: Math.round(clampNum(raw.billCount, 0, 1000000, 0)),
      active: typeof raw.active === 'boolean' ? raw.active : true,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (typeof raw.notes === 'string' && raw.notes) {
      data.notes = clampStr(raw.notes, BLUEPRINT_LIMITS.LEDGER_NOTE_MAX);
    }
    phase1Ops.push({
      type: 'set',
      ref: doc(db, 'stores', storeId, 'suppliers', raw.id),
      data,
    });
    perCollection.suppliers.restored += 1;
  }

  // ── Phase 1: Products ──
  for (const raw of backup.collections.products) {
    if (existingIdsByCol.products.has(raw.id)) {
      perCollection.products.skipped += 1;
      continue;
    }
    const cleanName = clampStr(raw.name, BLUEPRINT_LIMITS.PRODUCT_NAME_MAX).trim();
    const cleanCat = clampStr(raw.category, BLUEPRINT_LIMITS.CATEGORY_MAX, 'General').trim() || 'General';
    const cleanUnit = clampStr(raw.unit, BLUEPRINT_LIMITS.UNIT_MAX, 'pcs').trim() || 'pcs';
    if (!cleanName) {
      perCollection.products.skipped += 1;
      continue;
    }
    const data: Record<string, unknown> = {
      ownerId,
      storeId,
      name: cleanName,
      sku: clampStr(raw.sku, BLUEPRINT_LIMITS.SKU_MAX),
      barcode: isRetailTarget ? clampStr(raw.barcode, BLUEPRINT_LIMITS.BARCODE_MAX) : '',
      category: cleanCat,
      costPrice: clampNum(raw.costPrice, 0, 100000000, 0),
      sellingPrice: clampNum(raw.sellingPrice, 0, 100000000, 0),
      stock: clampNum(raw.stock, 0, 10000000, 0),
      minStock: clampNum(raw.minStock, 0, 1000000, 0),
      unit: cleanUnit,
      active: typeof raw.active === 'boolean' ? raw.active : true,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (typeof raw.trackStock === 'boolean') {
      data.trackStock = raw.trackStock;
    }
    if (Array.isArray(raw.variants) && raw.variants.length <= BLUEPRINT_LIMITS.VARIANTS_MAX) {
      const validVariants = raw.variants
        .filter((v): v is Record<string, unknown> => Boolean(v && typeof v === 'object'))
        .map((v, idx) => {
          const vId =
            isValidSafeDocId(v.id) ? String(v.id) : `var_restored_${idx}`;
          const vName = clampStr(v.name, BLUEPRINT_LIMITS.VARIANT_NAME_MAX).trim();
          const vPrice = clampNum(v.price, 0, 100000000, 0);
          const vCost = clampNum(v.costPrice, 0, 100000000, 0);
          const vSku = clampStr(v.sku, BLUEPRINT_LIMITS.SKU_MAX).trim();
          const vBarcode = isRetailTarget
            ? clampStr(v.barcode, BLUEPRINT_LIMITS.BARCODE_MAX).trim()
            : '';
          const cleanedVar: Record<string, unknown> = {
            id: vId,
            name: vName || `Variant ${idx + 1}`,
            price: vPrice,
            costPrice: vCost,
          };
          if (vSku) cleanedVar.sku = vSku;
          if (vBarcode) cleanedVar.barcode = vBarcode;
          if (typeof v.stock === 'number' && Number.isFinite(v.stock)) {
            cleanedVar.stock = clampNum(v.stock, 0, 10000000, 0);
          }
          if (typeof v.minStock === 'number' && Number.isFinite(v.minStock)) {
            cleanedVar.minStock = clampNum(v.minStock, 0, 1000000, 0);
          }
          return cleanedVar;
        });
      if (validVariants.length > 0) {
        data.variants = validVariants;
      }
    }
    phase1Ops.push({
      type: 'set',
      ref: doc(db, 'stores', storeId, 'products', raw.id),
      data,
    });
    perCollection.products.restored += 1;
  }

  // ── Phase 1: Customers ──
  for (const raw of backup.collections.customers) {
    if (existingIdsByCol.customers.has(raw.id)) {
      perCollection.customers.skipped += 1;
      continue;
    }
    const cleanName = clampStr(raw.name, BLUEPRINT_LIMITS.CUSTOMER_NAME_MAX).trim();
    const cleanPhone = clampStr(raw.phone, BLUEPRINT_LIMITS.PHONE_MAX, '0000').trim() || '0000';
    const rawDigits =
      typeof raw.phoneDigits === 'string' && /^[0-9]+$/.test(raw.phoneDigits)
        ? raw.phoneDigits
        : cleanPhone.replace(/\D/g, '');
    const cleanPhoneDigits = (rawDigits.length >= 4 ? rawDigits : '0000').slice(0, 24);
    if (!cleanName) {
      perCollection.customers.skipped += 1;
      continue;
    }
    const data: Record<string, unknown> = {
      ownerId,
      storeId,
      name: cleanName,
      phone: cleanPhone,
      phoneDigits: cleanPhoneDigits,
      address: clampStr(raw.address, BLUEPRINT_LIMITS.CUSTOMER_ADDRESS_MAX),
      orderCount: Math.round(clampNum(raw.orderCount, 0, 1000000, 0)),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (typeof raw.creditBalance === 'number') {
      data.creditBalance = clampNum(raw.creditBalance, 0, 100000000, 0);
    }
    if (typeof raw.totalCreditIssued === 'number') {
      data.totalCreditIssued = clampNum(raw.totalCreditIssued, 0, 100000000, 0);
    }
    if (typeof raw.totalCreditPaid === 'number') {
      data.totalCreditPaid = clampNum(raw.totalCreditPaid, 0, 100000000, 0);
    }
    if (typeof raw.creditLimit === 'number') {
      data.creditLimit = clampNum(raw.creditLimit, 0, 100000000, 0);
    }
    if (typeof raw.notes === 'string' && raw.notes) {
      data.notes = clampStr(raw.notes, BLUEPRINT_LIMITS.LEDGER_NOTE_MAX);
    }
    phase1Ops.push({
      type: 'set',
      ref: doc(db, 'stores', storeId, 'customers', raw.id),
      data,
    });
    perCollection.customers.restored += 1;
  }

  // ── Phase 1: Employees (portal flags cleared safely for restored missing staff) ──
  for (const raw of backup.collections.employees) {
    if (existingIdsByCol.employees.has(raw.id)) {
      perCollection.employees.skipped += 1;
      continue;
    }
    const cleanName = clampStr(raw.name, BLUEPRINT_LIMITS.EMPLOYEE_NAME_MAX).trim();
    const cleanRole = clampStr(raw.role, BLUEPRINT_LIMITS.EMPLOYEE_ROLE_MAX, 'Staff').trim() || 'Staff';
    if (!cleanName) {
      perCollection.employees.skipped += 1;
      continue;
    }
    const data: Record<string, unknown> = {
      ownerId,
      storeId,
      name: cleanName,
      role: cleanRole,
      phone: clampStr(raw.phone, BLUEPRINT_LIMITS.PHONE_MAX),
      cnic: clampStr(raw.cnic, BLUEPRINT_LIMITS.EMPLOYEE_CNIC_MAX),
      shift: clampStr(raw.shift, BLUEPRINT_LIMITS.EMPLOYEE_SHIFT_MAX),
      notes: clampStr(raw.notes, BLUEPRINT_LIMITS.EMPLOYEE_NOTES_MAX),
      mobileAccess: false,
      counterAccess: false,
      active: typeof raw.active === 'boolean' ? raw.active : true,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    phase1Ops.push({
      type: 'set',
      ref: doc(db, 'stores', storeId, 'employees', raw.id),
      data,
    });
    perCollection.employees.restored += 1;
  }

  // ── Phase 1: Expenses ──
  for (const raw of backup.collections.expenses) {
    if (existingIdsByCol.expenses.has(raw.id)) {
      perCollection.expenses.skipped += 1;
      continue;
    }
    const cleanTitle = clampStr(raw.title, BLUEPRINT_LIMITS.EXPENSE_TITLE_MAX).trim();
    const cleanCat =
      clampStr(raw.category, BLUEPRINT_LIMITS.EXPENSE_CATEGORY_MAX, 'Other Expense').trim() ||
      'Other Expense';
    const amt = clampNum(raw.amount, 0.01, 100000000, 0);
    if (!cleanTitle || amt <= 0) {
      perCollection.expenses.skipped += 1;
      continue;
    }
    const pm =
      raw.paymentMethod === 'card' || raw.paymentMethod === 'bank_qr' ? raw.paymentMethod : 'cash';
    const data: Record<string, unknown> = {
      ownerId,
      storeId,
      dateKey: validDateKey(raw.dateKey),
      category: cleanCat,
      title: cleanTitle,
      amount: amt,
      paymentMethod: pm,
      note: clampStr(raw.note, BLUEPRINT_LIMITS.EXPENSE_NOTE_MAX),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (typeof raw.paidTo === 'string' && raw.paidTo) {
      data.paidTo = clampStr(raw.paidTo, BLUEPRINT_LIMITS.EXPENSE_PAID_TO_MAX);
    }
    if (typeof raw.employeeId === 'string' && raw.employeeId) {
      data.employeeId = clampStr(raw.employeeId, 128);
    }
    if (typeof raw.employeeName === 'string' && raw.employeeName) {
      data.employeeName = clampStr(raw.employeeName, BLUEPRINT_LIMITS.EMPLOYEE_NAME_MAX);
    }
    phase1Ops.push({
      type: 'set',
      ref: doc(db, 'stores', storeId, 'expenses', raw.id),
      data,
    });
    perCollection.expenses.restored += 1;
  }

  // ── Phase 2: Sales (create as 'completed', then Phase 3 transitions originally 'voided' ones) ──
  for (const raw of backup.collections.sales) {
    if (existingIdsByCol.sales.has(raw.id)) {
      perCollection.sales.skipped += 1;
      continue;
    }
    const items = Array.isArray(raw.items)
      ? raw.items.filter((i) => i && typeof i === 'object').slice(0, BLUEPRINT_LIMITS.SALE_ITEMS_MAX)
      : [];
    const invoiceNumber = clampStr(raw.invoiceNumber, BLUEPRINT_LIMITS.INVOICE_MAX).trim();
    if (!invoiceNumber || items.length === 0) {
      perCollection.sales.skipped += 1;
      continue;
    }
    const pm = ['cash', 'card', 'bank_qr', 'split', 'credit'].includes(String(raw.paymentMethod))
      ? String(raw.paymentMethod)
      : 'cash';
    const ot = ['retail', 'dine_in', 'takeaway', 'delivery'].includes(String(raw.orderType))
      ? String(raw.orderType)
      : isRetailTarget
      ? 'retail'
      : 'dine_in';

    const data: Record<string, unknown> = {
      ownerId,
      storeId,
      invoiceNumber,
      dateKey: validDateKey(raw.dateKey),
      items,
      itemCount: Math.max(1, Math.round(clampNum(raw.itemCount, 1, 10000, items.length))),
      subtotal: clampNum(raw.subtotal, 0, 100000000, 0),
      discount: clampNum(raw.discount, 0, 100000000, 0),
      taxRate: clampNum(raw.taxRate, 0, BLUEPRINT_LIMITS.TAX_RATE_MAX, 0),
      taxAmount: clampNum(raw.taxAmount, 0, 100000000, 0),
      total: clampNum(raw.total, 0, 100000000, 0),
      totalCost: clampNum(raw.totalCost, 0, 100000000, 0),
      profit: clampNum(raw.profit, -100000000, 100000000, 0),
      paymentMethod: pm,
      amountTendered: clampNum(raw.amountTendered, 0, 100000000, 0),
      changeDue: clampNum(raw.changeDue, 0, 100000000, 0),
      orderType: ot,
      tableNumber: clampStr(raw.tableNumber, BLUEPRINT_LIMITS.TABLE_MAX),
      customerName: clampStr(raw.customerName, BLUEPRINT_LIMITS.CUSTOMER_NAME_MAX),
      status: 'completed',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (typeof raw.serviceChargeRate === 'number') {
      data.serviceChargeRate = clampNum(
        raw.serviceChargeRate,
        0,
        BLUEPRINT_LIMITS.SERVICE_CHARGE_MAX,
        0
      );
    }
    if (typeof raw.serviceChargeAmount === 'number') {
      data.serviceChargeAmount = clampNum(raw.serviceChargeAmount, 0, 10000000, 0);
    }
    if (typeof raw.deliveryFee === 'number') {
      data.deliveryFee = clampNum(raw.deliveryFee, 0, BLUEPRINT_LIMITS.DELIVERY_FEE_MAX, 0);
    }
    if (typeof raw.tokenNumber === 'number' && raw.tokenNumber >= 1 && raw.tokenNumber <= 99999) {
      data.tokenNumber = Math.round(raw.tokenNumber);
    }
    if (raw.paymentSplit && typeof raw.paymentSplit === 'object') {
      const ps = raw.paymentSplit as Record<string, unknown>;
      const cleanSplit: Record<string, number> = {};
      if (typeof ps.cash === 'number') cleanSplit.cash = clampNum(ps.cash, 0, 100000000, 0);
      if (typeof ps.card === 'number') cleanSplit.card = clampNum(ps.card, 0, 100000000, 0);
      if (typeof ps.bank_qr === 'number') {
        cleanSplit.bank_qr = clampNum(ps.bank_qr, 0, 100000000, 0);
      }
      data.paymentSplit = cleanSplit;
    }
    if (typeof raw.creditPaidAmount === 'number') {
      data.creditPaidAmount = clampNum(raw.creditPaidAmount, 0, 100000000, 0);
    }
    if (typeof raw.creditBalanceAdded === 'number') {
      data.creditBalanceAdded = clampNum(raw.creditBalanceAdded, 0, 100000000, 0);
    }
    if (
      raw.creditInitialMethod === 'cash' ||
      raw.creditInitialMethod === 'card' ||
      raw.creditInitialMethod === 'bank_qr'
    ) {
      data.creditInitialMethod = raw.creditInitialMethod;
    }
    if (typeof raw.customerId === 'string' && raw.customerId) {
      data.customerId = clampStr(raw.customerId, 128);
    }
    if (typeof raw.customerPhone === 'string' && raw.customerPhone) {
      data.customerPhone = clampStr(raw.customerPhone, BLUEPRINT_LIMITS.PHONE_MAX);
    }
    if (typeof raw.customerAddress === 'string' && raw.customerAddress) {
      data.customerAddress = clampStr(raw.customerAddress, BLUEPRINT_LIMITS.CUSTOMER_ADDRESS_MAX);
    }
    if (typeof raw.employeeId === 'string' && raw.employeeId) {
      data.employeeId = clampStr(raw.employeeId, 128);
    }
    if (typeof raw.employeeName === 'string' && raw.employeeName) {
      data.employeeName = clampStr(raw.employeeName, BLUEPRINT_LIMITS.EMPLOYEE_NAME_MAX);
    }
    if (raw.settledBy === 'counter' || raw.settledBy === 'waiter_mobile') {
      data.settledBy = raw.settledBy;
    }
    if (
      raw.fbrStatus === 'not_required' ||
      raw.fbrStatus === 'pending' ||
      raw.fbrStatus === 'verified' ||
      raw.fbrStatus === 'failed'
    ) {
      data.fbrStatus = raw.fbrStatus;
    }
    if (typeof raw.fbrInvoiceNumber === 'string' && raw.fbrInvoiceNumber) {
      data.fbrInvoiceNumber = clampStr(raw.fbrInvoiceNumber, BLUEPRINT_LIMITS.FBR_INVOICE_MAX);
    }
    if (typeof raw.fbrQrData === 'string' && raw.fbrQrData) {
      data.fbrQrData = clampStr(raw.fbrQrData, BLUEPRINT_LIMITS.FBR_QR_MAX);
    }
    if (raw.fbrEnvironment === 'sandbox' || raw.fbrEnvironment === 'production') {
      data.fbrEnvironment = raw.fbrEnvironment;
    }
    if (typeof raw.fbrError === 'string' && raw.fbrError) {
      data.fbrError = clampStr(raw.fbrError, BLUEPRINT_LIMITS.FBR_ERROR_MAX);
    }
    if (typeof raw.fbrReportedAt === 'string' && raw.fbrReportedAt) {
      data.fbrReportedAt = clampStr(raw.fbrReportedAt, BLUEPRINT_LIMITS.FBR_REPORTED_AT_MAX);
    }
    if (
      raw.digitalProvider === 'jazzcash' ||
      raw.digitalProvider === 'easypaisa' ||
      raw.digitalProvider === 'bank_qr'
    ) {
      data.digitalProvider = raw.digitalProvider;
    }
    if (typeof raw.digitalTxnRef === 'string' && raw.digitalTxnRef) {
      data.digitalTxnRef = clampStr(raw.digitalTxnRef, BLUEPRINT_LIMITS.DIGITAL_TXN_REF_MAX);
    }
    if (
      raw.digitalPaymentStatus === 'pending' ||
      raw.digitalPaymentStatus === 'paid' ||
      raw.digitalPaymentStatus === 'failed'
    ) {
      data.digitalPaymentStatus = raw.digitalPaymentStatus;
    }
    if (typeof raw.digitalPayerMobile === 'string' && raw.digitalPayerMobile) {
      data.digitalPayerMobile = clampStr(raw.digitalPayerMobile, BLUEPRINT_LIMITS.DIGITAL_MOBILE_MAX);
    }
    if (typeof raw.digitalPaidAt === 'string' && raw.digitalPaidAt) {
      data.digitalPaidAt = clampStr(raw.digitalPaidAt, BLUEPRINT_LIMITS.DIGITAL_PAID_AT_MAX);
    }

    const saleRef = doc(db, 'stores', storeId, 'sales', raw.id);
    phase2Ops.push({ type: 'set', ref: saleRef, data });
    if (raw.status === 'voided') {
      phase3Ops.push({
        type: 'update',
        ref: saleRef,
        data: { status: 'voided', updatedAt: serverTimestamp() },
      });
    }
    perCollection.sales.restored += 1;
  }

  // ── Phase 2: Cash Shifts (create as 'open', then Phase 3 closes originally 'closed' shifts) ──
  for (const raw of backup.collections.cashShifts) {
    if (existingIdsByCol.cashShifts.has(raw.id)) {
      perCollection.cashShifts.skipped += 1;
      continue;
    }
    const isOriginallyClosed = raw.status === 'closed';
    if (!isOriginallyClosed && existingOpenShiftCount > 0) {
      perCollection.cashShifts.skipped += 1;
      continue;
    }
    if (!isOriginallyClosed) {
      existingOpenShiftCount += 1;
    }

    const openedBy =
      clampStr(raw.openedBy, BLUEPRINT_LIMITS.SHIFT_STAFF_MAX, 'Owner / Counter').trim() ||
      'Owner / Counter';
    const openingCash = clampNum(raw.openingCash, 0, 100000000, 0);
    const cashSalesTotal = clampNum(raw.cashSalesTotal, 0, 100000000, 0);
    const cashRecoveriesTotal = clampNum(raw.cashRecoveriesTotal, 0, 100000000, 0);
    const cashExpensesTotal = clampNum(raw.cashExpensesTotal, 0, 100000000, 0);
    const cashSupplierPaidTotal = clampNum(raw.cashSupplierPaidTotal, 0, 100000000, 0);
    const cashInAdjustments = clampNum(raw.cashInAdjustments, 0, 100000000, 0);
    const cashOutAdjustments = clampNum(raw.cashOutAdjustments, 0, 100000000, 0);
    const expectedClosingCash = clampNum(raw.expectedClosingCash, -100000000, 100000000, openingCash);
    const actualClosingCash = clampNum(raw.actualClosingCash, 0, 100000000, 0);
    const difference = clampNum(raw.difference, -100000000, 100000000, 0);
    const notes = clampStr(raw.notes, BLUEPRINT_LIMITS.SHIFT_NOTE_MAX);

    const shiftRef = doc(db, 'stores', storeId, 'cashShifts', raw.id);
    const openPayload: Record<string, unknown> = {
      ownerId,
      storeId,
      dateKey: validDateKey(raw.dateKey),
      status: 'open',
      openedBy,
      openingCash,
      cashSalesTotal: isOriginallyClosed ? 0 : cashSalesTotal,
      cashRecoveriesTotal: isOriginallyClosed ? 0 : cashRecoveriesTotal,
      cashExpensesTotal: isOriginallyClosed ? 0 : cashExpensesTotal,
      cashSupplierPaidTotal: isOriginallyClosed ? 0 : cashSupplierPaidTotal,
      cashInAdjustments,
      cashOutAdjustments,
      expectedClosingCash: isOriginallyClosed ? openingCash : expectedClosingCash,
      actualClosingCash: isOriginallyClosed ? 0 : actualClosingCash,
      difference: 0,
      notes,
      openedAt: serverTimestamp(),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    phase2Ops.push({ type: 'set', ref: shiftRef, data: openPayload });

    if (isOriginallyClosed) {
      phase3Ops.push({
        type: 'update',
        ref: shiftRef,
        data: {
          status: 'closed',
          closedBy: clampStr(raw.closedBy, BLUEPRINT_LIMITS.SHIFT_STAFF_MAX, openedBy) || openedBy,
          cashSalesTotal,
          cashRecoveriesTotal,
          cashExpensesTotal,
          cashSupplierPaidTotal,
          cashInAdjustments,
          cashOutAdjustments,
          expectedClosingCash,
          actualClosingCash,
          difference,
          notes,
          closedAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        },
      });
    }
    perCollection.cashShifts.restored += 1;
  }

  // ── Phase 2: Purchase Bills ──
  for (const raw of backup.collections.purchaseBills) {
    if (existingIdsByCol.purchaseBills.has(raw.id)) {
      perCollection.purchaseBills.skipped += 1;
      continue;
    }
    const supplierId = typeof raw.supplierId === 'string' ? raw.supplierId : '';
    const supplierName = clampStr(raw.supplierName, BLUEPRINT_LIMITS.SUPPLIER_NAME_MAX).trim();
    const billNumber = clampStr(raw.billNumber, BLUEPRINT_LIMITS.BILL_NUMBER_MAX).trim();
    const items = Array.isArray(raw.items)
      ? raw.items.filter((i) => i && typeof i === 'object').slice(0, BLUEPRINT_LIMITS.SALE_ITEMS_MAX)
      : [];
    if (!supplierId || !availableSupplierIds.has(supplierId) || !supplierName || !billNumber || items.length === 0) {
      perCollection.purchaseBills.skipped += 1;
      continue;
    }

    const pm = ['cash', 'card', 'bank_qr', 'credit'].includes(String(raw.paymentMethod))
      ? String(raw.paymentMethod)
      : 'cash';
    const data: Record<string, unknown> = {
      ownerId,
      storeId,
      billNumber,
      dateKey: validDateKey(raw.dateKey),
      supplierId,
      supplierName,
      items,
      itemCount: Math.max(1, Math.round(clampNum(raw.itemCount, 1, 10000, items.length))),
      subtotal: clampNum(raw.subtotal, 0, 100000000, 0),
      discount: clampNum(raw.discount, 0, 100000000, 0),
      otherCharges: clampNum(raw.otherCharges, 0, 100000000, 0),
      total: clampNum(raw.total, 0, 100000000, 0),
      paidAmount: clampNum(raw.paidAmount, 0, 100000000, 0),
      balanceDue: clampNum(raw.balanceDue, 0, 100000000, 0),
      paymentMethod: pm,
      stockSynced: typeof raw.stockSynced === 'boolean' ? raw.stockSynced : true,
      note: clampStr(raw.note, BLUEPRINT_LIMITS.LEDGER_NOTE_MAX),
      status: 'recorded',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (typeof raw.supplierPhone === 'string' && raw.supplierPhone) {
      data.supplierPhone = clampStr(raw.supplierPhone, BLUEPRINT_LIMITS.PHONE_MAX);
    }
    if (
      raw.initialPaymentMethod === 'cash' ||
      raw.initialPaymentMethod === 'card' ||
      raw.initialPaymentMethod === 'bank_qr'
    ) {
      data.initialPaymentMethod = raw.initialPaymentMethod;
    }

    const billRef = doc(db, 'stores', storeId, 'purchaseBills', raw.id);
    phase2Ops.push({ type: 'set', ref: billRef, data });
    if (raw.status === 'voided') {
      phase3Ops.push({
        type: 'update',
        ref: billRef,
        data: { status: 'voided', updatedAt: serverTimestamp() },
      });
    }
    perCollection.purchaseBills.restored += 1;
  }

  // ── Phase 2: Stock Logs ──
  for (const raw of backup.collections.stockLogs) {
    if (existingIdsByCol.stockLogs.has(raw.id)) {
      perCollection.stockLogs.skipped += 1;
      continue;
    }
    const productId = isValidSafeDocId(raw.productId) ? raw.productId : '';
    const productName = clampStr(raw.productName, BLUEPRINT_LIMITS.PRODUCT_NAME_MAX).trim();
    if (!productId || !productName) {
      perCollection.stockLogs.skipped += 1;
      continue;
    }
    const reason = [
      'restock',
      'sale',
      'void_restore',
      'return_restore',
      'damage',
      'adjustment',
    ].includes(String(raw.reason))
      ? String(raw.reason)
      : 'adjustment';
    const logPayload: Record<string, unknown> = {
      ownerId,
      storeId,
      productId,
      productName,
      change: clampNum(raw.change, -10000000, 10000000, 0),
      previousStock: clampNum(raw.previousStock, 0, 10000000, 0),
      newStock: clampNum(raw.newStock, 0, 10000000, 0),
      reason,
      note: clampStr(raw.note, BLUEPRINT_LIMITS.STOCK_NOTE_MAX),
      createdAt: serverTimestamp(),
    };
    if (isValidSafeDocId(raw.variantId)) {
      logPayload.variantId = String(raw.variantId);
    }
    if (typeof raw.variantName === 'string' && raw.variantName.trim()) {
      logPayload.variantName = clampStr(raw.variantName, BLUEPRINT_LIMITS.VARIANT_NAME_MAX);
    }
    phase2Ops.push({
      type: 'set',
      ref: doc(db, 'stores', storeId, 'stockLogs', raw.id),
      data: logPayload,
    });
    perCollection.stockLogs.restored += 1;
  }

  // ── Phase 2: Customer Ledger ──
  for (const raw of backup.collections.customerLedger) {
    if (existingIdsByCol.customerLedger.has(raw.id)) {
      perCollection.customerLedger.skipped += 1;
      continue;
    }
    const customerId = isValidSafeDocId(raw.customerId) ? raw.customerId : '';
    const customerName = clampStr(raw.customerName, BLUEPRINT_LIMITS.CUSTOMER_NAME_MAX).trim();
    const customerPhone =
      clampStr(raw.customerPhone, BLUEPRINT_LIMITS.PHONE_MAX, '0000').trim() || '0000';
    const amt = clampNum(raw.amount, 0.01, 100000000, 0);
    if (!customerId || !customerName || amt <= 0) {
      perCollection.customerLedger.skipped += 1;
      continue;
    }
    const entryType = ['credit_sale', 'payment', 'opening_balance', 'adjustment'].includes(
      String(raw.type)
    )
      ? String(raw.type)
      : 'adjustment';
    const data: Record<string, unknown> = {
      ownerId,
      storeId,
      customerId,
      customerName,
      customerPhone,
      dateKey: validDateKey(raw.dateKey),
      type: entryType,
      amount: amt,
      balanceAfter: clampNum(raw.balanceAfter, 0, 100000000, 0),
      note: clampStr(raw.note, BLUEPRINT_LIMITS.LEDGER_NOTE_MAX),
      createdAt: serverTimestamp(),
    };
    if (
      raw.paymentMethod === 'cash' ||
      raw.paymentMethod === 'card' ||
      raw.paymentMethod === 'bank_qr'
    ) {
      data.paymentMethod = raw.paymentMethod;
    }
    if (typeof raw.saleId === 'string' && raw.saleId) {
      data.saleId = clampStr(raw.saleId, 128);
    }
    if (typeof raw.invoiceNumber === 'string' && raw.invoiceNumber) {
      data.invoiceNumber = clampStr(raw.invoiceNumber, BLUEPRINT_LIMITS.INVOICE_MAX);
    }
    if (typeof raw.employeeId === 'string' && raw.employeeId) {
      data.employeeId = clampStr(raw.employeeId, 128);
    }
    if (typeof raw.employeeName === 'string' && raw.employeeName) {
      data.employeeName = clampStr(raw.employeeName, BLUEPRINT_LIMITS.EMPLOYEE_NAME_MAX);
    }
    phase2Ops.push({
      type: 'set',
      ref: doc(db, 'stores', storeId, 'customerLedger', raw.id),
      data,
    });
    perCollection.customerLedger.restored += 1;
  }

  // ── Phase 2: Supplier Payments ──
  for (const raw of backup.collections.supplierPayments) {
    if (existingIdsByCol.supplierPayments.has(raw.id)) {
      perCollection.supplierPayments.skipped += 1;
      continue;
    }
    const supplierId = isValidSafeDocId(raw.supplierId) ? raw.supplierId : '';
    const supplierName = clampStr(raw.supplierName, BLUEPRINT_LIMITS.SUPPLIER_NAME_MAX).trim();
    const amt = clampNum(raw.amount, 0.01, 100000000, 0);
    if (!supplierId || !supplierName || amt <= 0) {
      perCollection.supplierPayments.skipped += 1;
      continue;
    }
    const payType = ['purchase_bill', 'payment', 'opening_balance', 'adjustment'].includes(
      String(raw.type)
    )
      ? String(raw.type)
      : 'adjustment';
    const data: Record<string, unknown> = {
      ownerId,
      storeId,
      supplierId,
      supplierName,
      dateKey: validDateKey(raw.dateKey),
      type: payType,
      amount: amt,
      balanceAfter: clampNum(raw.balanceAfter, 0, 100000000, 0),
      note: clampStr(raw.note, BLUEPRINT_LIMITS.LEDGER_NOTE_MAX),
      createdAt: serverTimestamp(),
    };
    if (
      raw.paymentMethod === 'cash' ||
      raw.paymentMethod === 'card' ||
      raw.paymentMethod === 'bank_qr'
    ) {
      data.paymentMethod = raw.paymentMethod;
    }
    if (typeof raw.billId === 'string' && raw.billId) {
      data.billId = clampStr(raw.billId, 128);
    }
    if (typeof raw.billNumber === 'string' && raw.billNumber) {
      data.billNumber = clampStr(raw.billNumber, BLUEPRINT_LIMITS.BILL_NUMBER_MAX);
    }
    if (typeof raw.employeeId === 'string' && raw.employeeId) {
      data.employeeId = clampStr(raw.employeeId, 128);
    }
    if (typeof raw.employeeName === 'string' && raw.employeeName) {
      data.employeeName = clampStr(raw.employeeName, BLUEPRINT_LIMITS.EMPLOYEE_NAME_MAX);
    }
    phase2Ops.push({
      type: 'set',
      ref: doc(db, 'stores', storeId, 'supplierPayments', raw.id),
      data,
    });
    perCollection.supplierPayments.restored += 1;
  }

  // Commit sequentially: Phase 1 -> Phase 2 -> Phase 3
  if (phase1Ops.length > 0) await commitOpsInChunks(phase1Ops, 250);
  if (phase2Ops.length > 0) await commitOpsInChunks(phase2Ops, 250);
  if (phase3Ops.length > 0) await commitOpsInChunks(phase3Ops, 250);

  let restoredCount = 0;
  let skippedCount = 0;
  for (const colName of BACKUP_COLLECTIONS) {
    restoredCount += perCollection[colName].restored;
    skippedCount += perCollection[colName].skipped;
  }

  return {
    restoredCount,
    skippedCount,
    brandSettingsUpdated,
    perCollection,
  };
}
