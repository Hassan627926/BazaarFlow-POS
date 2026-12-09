import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  DatabaseBackup,
  Download,
  FileJson,
  KeyRound,
  Monitor,
  Moon,
  Printer,
  ReceiptText,
  RotateCcw,
  ShieldCheck,
  Smartphone,
  Store,
  Sun,
  Trash2,
  Upload,
  UtensilsCrossed,
  Wallet,
} from 'lucide-react';
import { doc, serverTimestamp, updateDoc } from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../firebase';
import {
  BLUEPRINT_LIMITS,
  type FbrEnvironment,
  type StoreConfig,
  type WalletEnvironment,
} from '../types';
import {
  exportStoreBackupJson,
  parseBackupFileText,
  restoreStoreBackupJson,
  type ParsedBackupSummary,
  type RestoreBackupResult,
} from '../utils/backupRestore';
import { testFbrConnection } from '../utils/fbrClient';
import { testWalletConnection } from '../utils/walletClient';
import { compressLogoImage, CURRENCY_OPTIONS, THEME_PRESETS } from '../utils/posHelpers';
import { PWAInstallButton } from './PWAInstallButton';

interface SettingsViewProps {
  store: StoreConfig;
  ownerId: string;
  darkMode: boolean;
  onToggleDarkMode: () => void;
  userEmail?: string | null;
  hasPassword?: boolean;
  onOpenPasswordSetup?: () => void;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  store,
  ownerId,
  darkMode,
  onToggleDarkMode,
  userEmail,
  hasPassword = false,
  onOpenPasswordSetup,
}) => {
  const [name, setName] = useState(store.name);
  const [logoDataUrl, setLogoDataUrl] = useState(store.logoDataUrl);
  const [primaryColor, setPrimaryColor] = useState(store.primaryColor);
  const [accentColor, setAccentColor] = useState(store.accentColor);
  const [currency, setCurrency] = useState(store.currency);
  const [taxRate, setTaxRate] = useState(String(store.taxRate));
  const [tableCount, setTableCount] = useState(
    String(store.tableCount ?? BLUEPRINT_LIMITS.TABLE_COUNT_DEFAULT)
  );
  const [serviceChargeRate, setServiceChargeRate] = useState(
    String(store.serviceChargeRate ?? 0)
  );
  const [defaultDeliveryFee, setDefaultDeliveryFee] = useState(
    String(store.defaultDeliveryFee ?? 0)
  );
  const [address, setAddress] = useState(store.address);
  const [phone, setPhone] = useState(store.phone);
  const [receiptFooter, setReceiptFooter] = useState(store.receiptFooter);
  const [fbrEnabled, setFbrEnabled] = useState(Boolean(store.fbrEnabled));
  const [fbrEnvironment, setFbrEnvironment] = useState<FbrEnvironment>(
    store.fbrEnvironment === 'production' ? 'production' : 'sandbox'
  );
  const [fbrPosId, setFbrPosId] = useState(store.fbrPosId ?? '');
  const [fbrNtn, setFbrNtn] = useState(store.fbrNtn ?? '');
  const [fbrStrn, setFbrStrn] = useState(store.fbrStrn ?? '');
  const [fbrBranchCode, setFbrBranchCode] = useState(store.fbrBranchCode ?? '');
  const [testingFbr, setTestingFbr] = useState(false);
  const [fbrTestNotice, setFbrTestNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [walletEnabled, setWalletEnabled] = useState(Boolean(store.walletEnabled));
  const [walletEnvironment, setWalletEnvironment] = useState<WalletEnvironment>(
    store.walletEnvironment === 'production' ? 'production' : 'sandbox'
  );
  const [jazzcashEnabled, setJazzcashEnabled] = useState(Boolean(store.jazzcashEnabled));
  const [jazzcashTillId, setJazzcashTillId] = useState(store.jazzcashTillId ?? '');
  const [jazzcashAccountNumber, setJazzcashAccountNumber] = useState(
    store.jazzcashAccountNumber ?? ''
  );
  const [easypaisaEnabled, setEasypaisaEnabled] = useState(Boolean(store.easypaisaEnabled));
  const [easypaisaStoreId, setEasypaisaStoreId] = useState(store.easypaisaStoreId ?? '');
  const [easypaisaAccountNumber, setEasypaisaAccountNumber] = useState(
    store.easypaisaAccountNumber ?? ''
  );
  const [testingWallet, setTestingWallet] = useState(false);
  const [walletTestNotice, setWalletTestNotice] = useState<{ ok: boolean; text: string } | null>(
    null
  );
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Local JSON Backup & Restore state
  const backupFileInputRef = useRef<HTMLInputElement | null>(null);
  const [exportingBackup, setExportingBackup] = useState(false);
  const [backupNotice, setBackupNotice] = useState<string | null>(null);
  const [backupError, setBackupError] = useState<string | null>(null);
  const [parsedBackup, setParsedBackup] = useState<ParsedBackupSummary | null>(null);
  const [restoreBrandSettings, setRestoreBrandSettings] = useState(false);
  const [restoringBackup, setRestoringBackup] = useState(false);
  const [restoreResult, setRestoreResult] = useState<RestoreBackupResult | null>(null);

  useEffect(() => {
    setName(store.name);
    setLogoDataUrl(store.logoDataUrl);
    setPrimaryColor(store.primaryColor);
    setAccentColor(store.accentColor);
    setCurrency(store.currency);
    setTaxRate(String(store.taxRate));
    setTableCount(String(store.tableCount ?? BLUEPRINT_LIMITS.TABLE_COUNT_DEFAULT));
    setServiceChargeRate(String(store.serviceChargeRate ?? 0));
    setDefaultDeliveryFee(String(store.defaultDeliveryFee ?? 0));
    setAddress(store.address);
    setPhone(store.phone);
    setReceiptFooter(store.receiptFooter);
    setFbrEnabled(Boolean(store.fbrEnabled));
    setFbrEnvironment(store.fbrEnvironment === 'production' ? 'production' : 'sandbox');
    setFbrPosId(store.fbrPosId ?? '');
    setFbrNtn(store.fbrNtn ?? '');
    setFbrStrn(store.fbrStrn ?? '');
    setFbrBranchCode(store.fbrBranchCode ?? '');
    setWalletEnabled(Boolean(store.walletEnabled));
    setWalletEnvironment(store.walletEnvironment === 'production' ? 'production' : 'sandbox');
    setJazzcashEnabled(Boolean(store.jazzcashEnabled));
    setJazzcashTillId(store.jazzcashTillId ?? '');
    setJazzcashAccountNumber(store.jazzcashAccountNumber ?? '');
    setEasypaisaEnabled(Boolean(store.easypaisaEnabled));
    setEasypaisaStoreId(store.easypaisaStoreId ?? '');
    setEasypaisaAccountNumber(store.easypaisaAccountNumber ?? '');
  }, [store]);

  const handleLogoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setError(null);
    try {
      const compressed = await compressLogoImage(file);
      setLogoDataUrl(compressed);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to process logo image.');
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = name.trim();
    const parsedTax = Number(taxRate || 0);
    if (!cleanName) {
      setError('Brand name cannot be empty.');
      return;
    }
    if (!Number.isFinite(parsedTax) || parsedTax < 0 || parsedTax > BLUEPRINT_LIMITS.TAX_RATE_MAX) {
      setError('Tax rate must be between 0% and 50%.');
      return;
    }
    if (
      !BLUEPRINT_LIMITS.HEX_COLOR_REGEX.test(primaryColor) ||
      !BLUEPRINT_LIMITS.HEX_COLOR_REGEX.test(accentColor)
    ) {
      setError('Colors must be valid 6-digit hex values.');
      return;
    }

    const parsedTables = Math.round(Number(tableCount || BLUEPRINT_LIMITS.TABLE_COUNT_DEFAULT));
    if (
      !Number.isFinite(parsedTables) ||
      parsedTables < 1 ||
      parsedTables > BLUEPRINT_LIMITS.TABLE_COUNT_MAX
    ) {
      setError(`Table count must be between 1 and ${BLUEPRINT_LIMITS.TABLE_COUNT_MAX}.`);
      return;
    }

    const parsedServiceCharge = Number(serviceChargeRate || 0);
    if (
      !Number.isFinite(parsedServiceCharge) ||
      parsedServiceCharge < 0 ||
      parsedServiceCharge > BLUEPRINT_LIMITS.SERVICE_CHARGE_MAX
    ) {
      setError(`Dine-In service charge must be between 0% and ${BLUEPRINT_LIMITS.SERVICE_CHARGE_MAX}%.`);
      return;
    }

    const parsedDeliveryFee = Number(defaultDeliveryFee || 0);
    if (
      !Number.isFinite(parsedDeliveryFee) ||
      parsedDeliveryFee < 0 ||
      parsedDeliveryFee > BLUEPRINT_LIMITS.DELIVERY_FEE_MAX
    ) {
      setError(`Default delivery fee must be between 0 and ${BLUEPRINT_LIMITS.DELIVERY_FEE_MAX}.`);
      return;
    }

    const cleanFbrPosId = fbrPosId.trim().slice(0, BLUEPRINT_LIMITS.FBR_POS_ID_MAX);
    if (fbrEnabled && !cleanFbrPosId) {
      setError('FBR POSID is required when FBR Digital Invoicing is enabled.');
      return;
    }
    if (cleanFbrPosId && !BLUEPRINT_LIMITS.ID_REGEX.test(cleanFbrPosId)) {
      setError('FBR POSID may only contain letters, numbers, hyphens, or underscores.');
      return;
    }

    const cleanJazzTill = jazzcashTillId.trim().slice(0, BLUEPRINT_LIMITS.WALLET_TILL_ID_MAX);
    const cleanJazzAcct = jazzcashAccountNumber
      .trim()
      .slice(0, BLUEPRINT_LIMITS.WALLET_ACCOUNT_MAX);
    const cleanEasyStore = easypaisaStoreId
      .trim()
      .slice(0, BLUEPRINT_LIMITS.WALLET_TILL_ID_MAX);
    const cleanEasyAcct = easypaisaAccountNumber
      .trim()
      .slice(0, BLUEPRINT_LIMITS.WALLET_ACCOUNT_MAX);

    if (walletEnabled) {
      if (!jazzcashEnabled && !easypaisaEnabled) {
        setError('Enable JazzCash or Easypaisa (or turn off Digital Wallets).');
        return;
      }
      if (jazzcashEnabled && !cleanJazzTill && !cleanJazzAcct) {
        setError('Enter JazzCash Till ID or Mobile Account # when JazzCash is enabled.');
        return;
      }
      if (easypaisaEnabled && !cleanEasyStore && !cleanEasyAcct) {
        setError('Enter Easypaisa Store / Till ID or Mobile Account # when Easypaisa is enabled.');
        return;
      }
    }

    setSaving(true);
    setError(null);
    setSavedNotice(false);
    const path = `stores/${store.id}`;
    try {
      const updatePayload: Record<string, unknown> = {
        name: cleanName.slice(0, BLUEPRINT_LIMITS.STORE_NAME_MAX),
        logoDataUrl: logoDataUrl.slice(0, BLUEPRINT_LIMITS.LOGO_DATA_URL_MAX),
        primaryColor,
        accentColor,
        currency: currency.trim().slice(0, BLUEPRINT_LIMITS.CURRENCY_MAX) || 'PKR',
        taxRate: parsedTax,
        tableCount: parsedTables,
        address: address.trim().slice(0, BLUEPRINT_LIMITS.ADDRESS_MAX),
        phone: phone.trim().slice(0, BLUEPRINT_LIMITS.PHONE_MAX),
        receiptFooter: receiptFooter.trim().slice(0, BLUEPRINT_LIMITS.RECEIPT_FOOTER_MAX),
        fbrEnabled,
        fbrEnvironment,
        fbrPosId: cleanFbrPosId,
        fbrNtn: fbrNtn.trim().slice(0, BLUEPRINT_LIMITS.FBR_NTN_MAX),
        fbrStrn: fbrStrn.trim().slice(0, BLUEPRINT_LIMITS.FBR_STRN_MAX),
        fbrBranchCode: fbrBranchCode.trim().slice(0, BLUEPRINT_LIMITS.FBR_BRANCH_MAX),
        walletEnabled,
        walletEnvironment,
        jazzcashEnabled,
        jazzcashTillId: cleanJazzTill,
        jazzcashAccountNumber: cleanJazzAcct,
        easypaisaEnabled,
        easypaisaStoreId: cleanEasyStore,
        easypaisaAccountNumber: cleanEasyAcct,
        updatedAt: serverTimestamp(),
      };
      if (store.businessType === 'restaurant') {
        updatePayload.serviceChargeRate = Number(parsedServiceCharge.toFixed(2));
        updatePayload.defaultDeliveryFee = Number(parsedDeliveryFee.toFixed(2));
      }
      await updateDoc(doc(db, 'stores', store.id), updatePayload);
      setSavedNotice(true);
      window.setTimeout(() => setSavedNotice(false), 2600);
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err ?? '');
      if (rawMsg.toLowerCase().includes('permission')) {
        setError(
          'Firestore permission denied: please copy the full latest firestore.rules and click Publish in Firebase Console → Firestore Database → Rules.'
        );
      } else {
        setError(rawMsg || 'Unable to save store settings.');
      }
      try {
        handleFirestoreError(err, OperationType.UPDATE, path);
      } catch {
        // Logged & surfaced in SettingsView error banner
      }
    } finally {
      setSaving(false);
    }
  };

  const handleTestFbrConnection = async () => {
    const cleanPosId = fbrPosId.trim().slice(0, BLUEPRINT_LIMITS.FBR_POS_ID_MAX);
    if (!cleanPosId) {
      setFbrTestNotice({
        ok: false,
        text: 'Enter your FBR POSID first (e.g. 900101 for Sandbox testing).',
      });
      return;
    }
    setTestingFbr(true);
    setFbrTestNotice(null);
    try {
      const res = await testFbrConnection({
        storeId: store.id,
        environment: fbrEnvironment,
        posId: cleanPosId,
      });
      setFbrTestNotice({
        ok: res.ok,
        text:
          res.message ||
          res.error ||
          (res.ok ? 'FBR IMS connection verified.' : 'FBR check failed.'),
      });
    } catch (err) {
      setFbrTestNotice({
        ok: false,
        text:
          err instanceof Error
            ? err.message
            : 'Unable to reach POS backend API to verify FBR readiness.',
      });
    } finally {
      setTestingFbr(false);
    }
  };

  const handleTestWalletConnection = async () => {
    setTestingWallet(true);
    setWalletTestNotice(null);
    try {
      const res = await testWalletConnection({
        storeId: store.id,
        environment: walletEnvironment,
        jazzcashEnabled,
        jazzcashTillId: jazzcashTillId.trim().slice(0, BLUEPRINT_LIMITS.WALLET_TILL_ID_MAX),
        jazzcashAccountNumber: jazzcashAccountNumber
          .trim()
          .slice(0, BLUEPRINT_LIMITS.WALLET_ACCOUNT_MAX),
        easypaisaEnabled,
        easypaisaStoreId: easypaisaStoreId.trim().slice(0, BLUEPRINT_LIMITS.WALLET_TILL_ID_MAX),
        easypaisaAccountNumber: easypaisaAccountNumber
          .trim()
          .slice(0, BLUEPRINT_LIMITS.WALLET_ACCOUNT_MAX),
      });
      setWalletTestNotice({
        ok: res.ok,
        text:
          res.message ||
          res.error ||
          (res.ok ? 'Digital wallet setup verified.' : 'Digital wallet check failed.'),
      });
    } catch (err) {
      setWalletTestNotice({
        ok: false,
        text:
          err instanceof Error
            ? err.message
            : 'Unable to reach POS backend API to verify digital wallet readiness.',
      });
    } finally {
      setTestingWallet(false);
    }
  };

  const handleDownloadBackup = async () => {
    setExportingBackup(true);
    setBackupError(null);
    setBackupNotice(null);
    setRestoreResult(null);
    try {
      const res = await exportStoreBackupJson(store, ownerId);
      setBackupNotice(
        `Backup downloaded (${res.filename}) — ${res.totalRecords.toLocaleString()} records saved.`
      );
    } catch (err) {
      setBackupError(
        err instanceof Error ? err.message : 'Could not export backup JSON right now.'
      );
    } finally {
      setExportingBackup(false);
    }
  };

  const handleBackupFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setBackupError(null);
    setBackupNotice(null);
    setRestoreResult(null);
    try {
      const text = await file.text();
      const summary = parseBackupFileText(text);
      setParsedBackup(summary);
      setRestoreBrandSettings(false);
    } catch (err) {
      setParsedBackup(null);
      setBackupError(err instanceof Error ? err.message : 'Unable to read backup file.');
    }
  };

  const handleConfirmRestore = async () => {
    if (!parsedBackup) return;
    setRestoringBackup(true);
    setBackupError(null);
    setBackupNotice(null);
    try {
      const res = await restoreStoreBackupJson({
        backup: parsedBackup.backup,
        targetStore: store,
        ownerId,
        restoreBrandSettings,
      });
      setRestoreResult(res);
      setParsedBackup(null);
      setBackupNotice(
        `Restore complete: ${res.restoredCount.toLocaleString()} records restored (${res.skippedCount.toLocaleString()} already existed or skipped).`
      );
    } catch (err) {
      setBackupError(
        err instanceof Error
          ? err.message
          : 'Restore failed. Ensure you are connected or signed in as the Store Owner.'
      );
    } finally {
      setRestoringBackup(false);
    }
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      <form onSubmit={handleSave} className="lg:col-span-8 space-y-6">
        {/* Brand Identity & Receipt Details */}
        <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-base font-bold font-display text-slate-900 dark:text-slate-100">
                Brand Identity & Receipt Details
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Customize your {store.businessType === 'restaurant' ? 'restaurant' : 'shop'} name, logo, tax rate, and receipt details.
              </p>
            </div>
            <div className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/70 px-3 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200 shrink-0">
              {store.businessType === 'restaurant' ? (
                <>
                  <UtensilsCrossed className="w-3.5 h-3.5" />
                  <span>Restaurant / Cafe</span>
                </>
              ) : (
                <>
                  <Store className="w-3.5 h-3.5" />
                  <span>Retail / Shop</span>
                </>
              )}
            </div>
          </div>

          {/* Logo Upload */}
          <div className="flex flex-wrap items-center gap-4 pt-1">
            <div className="w-16 h-16 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 flex items-center justify-center overflow-hidden shrink-0">
              {logoDataUrl ? (
                <img
                  src={logoDataUrl}
                  alt="Brand logo preview"
                  referrerPolicy="no-referrer"
                  className="w-full h-full object-contain p-1"
                />
              ) : (
                <span className="text-lg font-bold font-display text-slate-400">
                  {name.slice(0, 2).toUpperCase() || 'BF'}
                </span>
              )}
            </div>
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <label className="inline-flex items-center gap-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3.5 py-2 text-xs font-medium text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer">
                  <Upload className="w-3.5 h-3.5" />
                  <span>Upload Brand Logo</span>
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/svg+xml"
                    onChange={(e) => void handleLogoUpload(e)}
                    className="hidden"
                  />
                </label>
                {logoDataUrl && (
                  <button
                    type="button"
                    onClick={() => setLogoDataUrl('')}
                    className="inline-flex items-center gap-1 rounded-lg px-2.5 py-2 text-xs text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Remove</span>
                  </button>
                )}
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Displayed in the POS sidebar and printed on top of thermal bills & Z-Reports.
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="sm:col-span-2">
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Brand / Outlet Name
              </label>
              <input
                type="text"
                required
                maxLength={BLUEPRINT_LIMITS.STORE_NAME_MAX}
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-slate-100"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Currency
              </label>
              <select
                value={currency}
                onChange={(e) => setCurrency(e.target.value)}
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-slate-100"
              >
                {CURRENCY_OPTIONS.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Default Tax Rate (%)
              </label>
              <input
                type="number"
                min="0"
                max="50"
                step="0.5"
                value={taxRate}
                onChange={(e) => setTaxRate(e.target.value)}
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2 text-sm font-mono tabular-nums text-slate-900 dark:text-slate-100"
              />
            </div>

            {store.businessType === 'restaurant' && (
              <>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Dine-In Tables Count (1 – {BLUEPRINT_LIMITS.TABLE_COUNT_MAX})
                  </label>
                  <input
                    type="number"
                    min="1"
                    max={BLUEPRINT_LIMITS.TABLE_COUNT_MAX}
                    step="1"
                    value={tableCount}
                    onChange={(e) => setTableCount(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2 text-sm font-mono tabular-nums text-slate-900 dark:text-slate-100"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Dine-In Service Charge (%)
                  </label>
                  <input
                    type="number"
                    min="0"
                    max={BLUEPRINT_LIMITS.SERVICE_CHARGE_MAX}
                    step="0.5"
                    value={serviceChargeRate}
                    onChange={(e) => setServiceChargeRate(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2 text-sm font-mono tabular-nums text-slate-900 dark:text-slate-100"
                  />
                </div>

                <div className="sm:col-span-2">
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Default Delivery Fee ({currency})
                  </label>
                  <input
                    type="number"
                    min="0"
                    max={BLUEPRINT_LIMITS.DELIVERY_FEE_MAX}
                    step="10"
                    value={defaultDeliveryFee}
                    onChange={(e) => setDefaultDeliveryFee(e.target.value)}
                    className="w-full sm:w-56 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2 text-sm font-mono tabular-nums text-slate-900 dark:text-slate-100"
                  />
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                    Auto-filled on Delivery orders (can still be adjusted or set to 0 per bill).
                  </p>
                </div>
              </>
            )}

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Contact Phone
              </label>
              <input
                type="text"
                maxLength={BLUEPRINT_LIMITS.PHONE_MAX}
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-slate-100"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Shop / Restaurant Address
              </label>
              <input
                type="text"
                maxLength={BLUEPRINT_LIMITS.ADDRESS_MAX}
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-slate-100"
              />
            </div>

            <div className="sm:col-span-2">
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Receipt Footer Note
              </label>
              <input
                type="text"
                maxLength={BLUEPRINT_LIMITS.RECEIPT_FOOTER_MAX}
                value={receiptFooter}
                onChange={(e) => setReceiptFooter(e.target.value)}
                placeholder="Thank you for shopping with us! Exchange within 7 days with receipt."
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-slate-100"
              />
            </div>
          </div>
        </section>

        {/* FBR Digital Invoicing (IMS - Pakistan) */}
        <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-base font-bold font-display text-slate-900 dark:text-slate-100 flex items-center gap-2">
                <ReceiptText className="w-4 h-4 brand-text" />
                <span>FBR Digital Invoicing (IMS)</span>
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Automatically fiscalize completed POS bills through the backend server and print official FBR Invoice Numbers &amp; QR Codes on receipts and PDFs.
              </p>
            </div>

            <label className="inline-flex items-center gap-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 cursor-pointer">
              <input
                type="checkbox"
                checked={fbrEnabled}
                onChange={(e) => {
                  setFbrEnabled(e.target.checked);
                  setFbrTestNotice(null);
                }}
                className="h-4 w-4 rounded border-slate-300 text-teal-600 focus:ring-teal-500"
              />
              <span className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                {fbrEnabled ? 'FBR Enabled' : 'Enable FBR'}
              </span>
            </label>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                FBR Environment
              </label>
              <select
                value={fbrEnvironment}
                onChange={(e) => {
                  setFbrEnvironment(e.target.value === 'production' ? 'production' : 'sandbox');
                  setFbrTestNotice(null);
                }}
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-slate-100"
              >
                <option value="sandbox">Sandbox / Testing (Simulated or PRAL Test)</option>
                <option value="production">Production (Live FBR IMS)</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                FBR POSID {fbrEnabled ? '*' : '(Optional)'}
              </label>
              <input
                type="text"
                maxLength={BLUEPRINT_LIMITS.FBR_POS_ID_MAX}
                value={fbrPosId}
                onChange={(e) => {
                  setFbrPosId(e.target.value);
                  setFbrTestNotice(null);
                }}
                placeholder="e.g. 900101"
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2 text-sm font-mono text-slate-900 dark:text-slate-100"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Business NTN / CNIC
              </label>
              <input
                type="text"
                maxLength={BLUEPRINT_LIMITS.FBR_NTN_MAX}
                value={fbrNtn}
                onChange={(e) => setFbrNtn(e.target.value)}
                placeholder="e.g. 1234567-8"
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2 text-sm font-mono text-slate-900 dark:text-slate-100"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                STRN (Sales Tax Reg #)
              </label>
              <input
                type="text"
                maxLength={BLUEPRINT_LIMITS.FBR_STRN_MAX}
                value={fbrStrn}
                onChange={(e) => setFbrStrn(e.target.value)}
                placeholder="Optional STRN"
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2 text-sm font-mono text-slate-900 dark:text-slate-100"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Branch / Counter Code
              </label>
              <input
                type="text"
                maxLength={BLUEPRINT_LIMITS.FBR_BRANCH_MAX}
                value={fbrBranchCode}
                onChange={(e) => setFbrBranchCode(e.target.value)}
                placeholder="e.g. MAIN-01"
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2 text-sm font-mono text-slate-900 dark:text-slate-100"
              />
            </div>

            <div className="flex items-end">
              <button
                type="button"
                disabled={testingFbr}
                onClick={() => void handleTestFbrConnection()}
                className="w-full sm:w-auto rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-4 py-2 text-xs font-semibold text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-60 cursor-pointer"
              >
                {testingFbr ? 'Checking Backend...' : 'Test FBR Readiness'}
              </button>
            </div>
          </div>

          {fbrTestNotice && (
            <div
              className={`rounded-lg border px-3.5 py-2.5 text-xs ${
                fbrTestNotice.ok
                  ? 'border-emerald-200 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/35 text-emerald-800 dark:text-emerald-200'
                  : 'border-amber-200 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/35 text-amber-800 dark:text-amber-200'
              }`}
            >
              {fbrTestNotice.text}
            </div>
          )}

          <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
            Security note: Private FBR IMS Bearer tokens (<code className="font-mono">FBR_IMS_TOKEN</code>) stay strictly inside your backend server <code className="font-mono">.env</code> and are never saved in the browser or Firestore.
          </p>
        </section>

        {/* JazzCash & Easypaisa Digital Payments (Pakistan Mobile Wallets & QR) */}
        <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-base font-bold font-display text-slate-900 dark:text-slate-100 flex items-center gap-2">
                <Wallet className="w-4 h-4 brand-text" />
                <span>JazzCash &amp; Easypaisa Digital Wallets</span>
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Show scannable counter QR codes &amp; track JazzCash / Easypaisa transaction references on POS bills, PDFs, and WhatsApp receipts.
              </p>
            </div>

            <label className="inline-flex items-center gap-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-3 py-2 cursor-pointer">
              <input
                type="checkbox"
                checked={walletEnabled}
                onChange={(e) => {
                  setWalletEnabled(e.target.checked);
                  setWalletTestNotice(null);
                }}
                className="h-4 w-4 rounded border-slate-300 text-teal-600 focus:ring-teal-500"
              />
              <span className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                {walletEnabled ? 'Wallets Enabled' : 'Enable Wallets'}
              </span>
            </label>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="sm:col-span-2">
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                Payment Mode
              </label>
              <select
                value={walletEnvironment}
                onChange={(e) => {
                  setWalletEnvironment(e.target.value === 'production' ? 'production' : 'sandbox');
                  setWalletTestNotice(null);
                }}
                className="w-full sm:w-80 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3.5 py-2 text-sm text-slate-900 dark:text-slate-100"
              >
                <option value="sandbox">Sandbox / Testing (Simulate Customer Paid)</option>
                <option value="production">Production (Counter Till QR / Live Gateway)</option>
              </select>
            </div>

            {/* JazzCash Box */}
            <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 p-4 space-y-3">
              <label className="flex items-center justify-between gap-2 cursor-pointer">
                <span className="text-xs font-bold text-slate-900 dark:text-slate-100">
                  JazzCash
                </span>
                <input
                  type="checkbox"
                  checked={jazzcashEnabled}
                  onChange={(e) => {
                    setJazzcashEnabled(e.target.checked);
                    setWalletTestNotice(null);
                  }}
                  className="h-4 w-4 rounded border-slate-300 text-teal-600 focus:ring-teal-500"
                />
              </label>

              <div>
                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                  JazzCash Till ID / Merchant ID
                </label>
                <input
                  type="text"
                  maxLength={BLUEPRINT_LIMITS.WALLET_TILL_ID_MAX}
                  value={jazzcashTillId}
                  onChange={(e) => {
                    setJazzcashTillId(e.target.value);
                    setWalletTestNotice(null);
                  }}
                  placeholder="e.g. TILL-987654"
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100"
                />
              </div>

              <div>
                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                  JazzCash Account / Mobile #
                </label>
                <input
                  type="text"
                  maxLength={BLUEPRINT_LIMITS.WALLET_ACCOUNT_MAX}
                  value={jazzcashAccountNumber}
                  onChange={(e) => {
                    setJazzcashAccountNumber(e.target.value);
                    setWalletTestNotice(null);
                  }}
                  placeholder="e.g. 03001234567"
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100"
                />
              </div>
            </div>

            {/* Easypaisa Box */}
            <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 p-4 space-y-3">
              <label className="flex items-center justify-between gap-2 cursor-pointer">
                <span className="text-xs font-bold text-slate-900 dark:text-slate-100">
                  Easypaisa
                </span>
                <input
                  type="checkbox"
                  checked={easypaisaEnabled}
                  onChange={(e) => {
                    setEasypaisaEnabled(e.target.checked);
                    setWalletTestNotice(null);
                  }}
                  className="h-4 w-4 rounded border-slate-300 text-teal-600 focus:ring-teal-500"
                />
              </label>

              <div>
                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                  Easypaisa Store / Till ID
                </label>
                <input
                  type="text"
                  maxLength={BLUEPRINT_LIMITS.WALLET_TILL_ID_MAX}
                  value={easypaisaStoreId}
                  onChange={(e) => {
                    setEasypaisaStoreId(e.target.value);
                    setWalletTestNotice(null);
                  }}
                  placeholder="e.g. EP-STORE-101"
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100"
                />
              </div>

              <div>
                <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
                  Easypaisa Account / Mobile #
                </label>
                <input
                  type="text"
                  maxLength={BLUEPRINT_LIMITS.WALLET_ACCOUNT_MAX}
                  value={easypaisaAccountNumber}
                  onChange={(e) => {
                    setEasypaisaAccountNumber(e.target.value);
                    setWalletTestNotice(null);
                  }}
                  placeholder="e.g. 03451234567"
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100"
                />
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              disabled={testingWallet}
              onClick={() => void handleTestWalletConnection()}
              className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-4 py-2 text-xs font-semibold text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-60 cursor-pointer"
            >
              {testingWallet ? 'Checking Backend...' : 'Test Wallet Gateway'}
            </button>
          </div>

          {walletTestNotice && (
            <div
              className={`rounded-lg border px-3.5 py-2.5 text-xs ${
                walletTestNotice.ok
                  ? 'border-emerald-200 dark:border-emerald-900 bg-emerald-50 dark:bg-emerald-950/35 text-emerald-800 dark:text-emerald-200'
                  : 'border-amber-200 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/35 text-amber-800 dark:text-amber-200'
              }`}
            >
              {walletTestNotice.text}
            </div>
          )}

          <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
            Security note: Merchant gateway passwords &amp; HMAC Integrity Salt / Hash Keys stay strictly inside your backend server <code className="font-mono">.env</code> and are never saved in Firestore or the browser.
          </p>
        </section>

        {/* Color Theme Customization */}
        <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-bold font-display text-slate-900 dark:text-slate-100">
                Color Theme & Appearance
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Match the POS interface to your brand palette.
              </p>
            </div>

            <button
              type="button"
              onClick={onToggleDarkMode}
              className="inline-flex items-center gap-2 rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
            >
              {darkMode ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
              <span>{darkMode ? 'Switch to Light Mode' : 'Switch to Dark Mode'}</span>
            </button>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
            {THEME_PRESETS.map((preset) => {
              const active = primaryColor.toLowerCase() === preset.primaryColor.toLowerCase();
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => {
                    setPrimaryColor(preset.primaryColor);
                    setAccentColor(preset.accentColor);
                  }}
                  className={`flex items-center gap-2.5 rounded-lg border px-3 py-2.5 text-left transition-colors cursor-pointer ${
                    active
                      ? 'border-slate-900 dark:border-slate-100 bg-slate-50 dark:bg-slate-800'
                      : 'border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/40'
                  }`}
                >
                  <span
                    className="w-5 h-5 rounded-md shrink-0"
                    style={{ backgroundColor: preset.primaryColor }}
                  />
                  <span className="text-xs font-medium text-slate-800 dark:text-slate-200 truncate">
                    {preset.name}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-1">
            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                Primary Brand Color
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="color"
                  value={primaryColor}
                  onChange={(e) => setPrimaryColor(e.target.value)}
                  className="h-10 w-12 rounded border border-slate-200 dark:border-slate-700 cursor-pointer bg-transparent"
                />
                <input
                  type="text"
                  value={primaryColor}
                  onChange={(e) => setPrimaryColor(e.target.value)}
                  className="flex-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs font-mono uppercase text-slate-900 dark:text-slate-100"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5">
                Secondary Accent Color
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="color"
                  value={accentColor}
                  onChange={(e) => setAccentColor(e.target.value)}
                  className="h-10 w-12 rounded border border-slate-200 dark:border-slate-700 cursor-pointer bg-transparent"
                />
                <input
                  type="text"
                  value={accentColor}
                  onChange={(e) => setAccentColor(e.target.value)}
                  className="flex-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs font-mono uppercase text-slate-900 dark:text-slate-100"
                />
              </div>
            </div>
          </div>

          {error && (
            <div className="rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 px-3.5 py-2.5 text-xs text-red-700 dark:text-red-300">
              {error}
            </div>
          )}

          <div className="flex items-center justify-between gap-3 pt-2">
            <div>
              {savedNotice && (
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-400">
                  <Check className="w-4 h-4" />
                  Brand settings saved & applied live
                </span>
              )}
            </div>
            <button
              type="submit"
              disabled={saving}
              className="rounded-lg px-5 py-2.5 text-xs font-semibold text-white transition-opacity disabled:opacity-60 cursor-pointer"
              style={{ backgroundColor: primaryColor }}
            >
              {saving ? 'Saving Settings...' : 'Save Brand Settings'}
            </button>
          </div>
        </section>
      </form>

      {/* Right Column: Live Receipt Header Preview & Windows/Android Deployment Card */}
      <div className="lg:col-span-4 space-y-5">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3">
          <div className="text-xs font-semibold text-slate-700 dark:text-slate-300">
            Live Brand & Receipt Preview
          </div>
          <div className="rounded-lg border border-slate-200 bg-white text-slate-950 p-4 text-center font-mono text-xs">
            {logoDataUrl && (
              <img
                src={logoDataUrl}
                alt="Receipt logo preview"
                referrerPolicy="no-referrer"
                className="mx-auto mb-2 max-h-12 object-contain"
              />
            )}
            <div className="text-sm font-bold font-display">{name || 'Your Brand Name'}</div>
            {address && <div className="text-[11px] text-slate-600 mt-0.5">{address}</div>}
            {phone && <div className="text-[11px] text-slate-600">Tel: {phone}</div>}
            {fbrEnabled && (fbrNtn || fbrPosId) && (
              <div className="text-[10px] text-slate-600 mt-0.5">
                {[fbrNtn ? `NTN: ${fbrNtn}` : '', fbrPosId ? `POSID: ${fbrPosId}` : '']
                  .filter(Boolean)
                  .join(' · ')}
              </div>
            )}
            <div className="my-3 border-t border-dashed border-slate-300" />
            <div
              className="w-full rounded py-1.5 text-[11px] font-sans font-semibold text-white"
              style={{ backgroundColor: primaryColor }}
            >
              Primary POS Action Button
            </div>
            {fbrEnabled && (
              <div className="mt-2.5 pt-2 border-t border-dashed border-slate-300 text-[10px] text-slate-600">
                FBR {fbrEnvironment === 'sandbox' ? 'Sandbox' : 'POS'} Fiscal Invoice &amp; QR Enabled
              </div>
            )}
            {walletEnabled && (jazzcashEnabled || easypaisaEnabled) && (
              <div className="mt-1.5 text-[10px] text-slate-600">
                Accepted:{' '}
                {[jazzcashEnabled ? 'JazzCash' : '', easypaisaEnabled ? 'Easypaisa' : '']
                  .filter(Boolean)
                  .join(' · ')}
              </div>
            )}
            <div className="mt-3 text-[10px] text-slate-500">
              {receiptFooter || 'Thank you for your business!'}
            </div>
          </div>
        </div>

        {/* 1-Click Local Data Backup & Restore (JSON) */}
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-bold font-display text-slate-900 dark:text-slate-100">
              <DatabaseBackup className="w-4 h-4 brand-text shrink-0" />
              <span>Local Backup &amp; Restore (JSON)</span>
            </div>
            <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
              1-Click Export
            </span>
          </div>

          <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
            Download a complete snapshot of <strong>{store.name}</strong> (items, customers &amp; Udhaar, suppliers, bills, staff, drawer shifts &amp; expenses) to keep offline on your PC or restore missing records anytime.
          </p>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-1 gap-2">
            <button
              type="button"
              disabled={exportingBackup || restoringBackup}
              onClick={() => void handleDownloadBackup()}
              className="w-full inline-flex items-center justify-center gap-2 rounded-lg brand-bg px-4 py-2 text-xs font-semibold text-white disabled:opacity-60 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5 shrink-0" />
              <span>{exportingBackup ? 'Exporting JSON...' : 'Download Full JSON Backup'}</span>
            </button>

            <button
              type="button"
              disabled={exportingBackup || restoringBackup}
              onClick={() => backupFileInputRef.current?.click()}
              className="w-full inline-flex items-center justify-center gap-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/70 px-4 py-2 text-xs font-semibold text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-60 cursor-pointer"
            >
              <FileJson className="w-3.5 h-3.5 shrink-0" />
              <span>Restore from Backup File</span>
            </button>
            <input
              ref={backupFileInputRef}
              type="file"
              accept="application/json,.json"
              onChange={(e) => void handleBackupFileSelected(e)}
              className="hidden"
            />
          </div>

          {backupError && (
            <div className="rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 px-3 py-2 text-xs text-red-700 dark:text-red-300">
              {backupError}
            </div>
          )}

          {backupNotice && (
            <div className="rounded-lg border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/40 px-3 py-2 text-xs font-medium text-emerald-800 dark:text-emerald-300">
              {backupNotice}
            </div>
          )}

          {parsedBackup && (
            <div className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 p-3.5 space-y-3 text-xs">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="font-bold text-slate-900 dark:text-slate-100">
                    Backup Preview: {parsedBackup.backup.sourceStoreName}
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">
                    Exported {new Date(parsedBackup.backup.exportedAtIso).toLocaleString()} ·{' '}
                    {parsedBackup.totalRecords.toLocaleString()} total records
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setParsedBackup(null)}
                  className="text-[11px] text-slate-500 hover:text-slate-800 dark:hover:text-slate-200 cursor-pointer"
                >
                  Cancel
                </button>
              </div>

              <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] font-mono text-slate-700 dark:text-slate-300 border-y border-slate-200 dark:border-slate-800 py-2">
                <span>Products: {parsedBackup.counts.products}</span>
                <span>Sales: {parsedBackup.counts.sales}</span>
                <span>Customers: {parsedBackup.counts.customers}</span>
                <span>Udhaar Ledger: {parsedBackup.counts.customerLedger}</span>
                <span>Suppliers: {parsedBackup.counts.suppliers}</span>
                <span>Purchase Bills: {parsedBackup.counts.purchaseBills}</span>
                <span>Expenses: {parsedBackup.counts.expenses}</span>
                <span>Cash Shifts: {parsedBackup.counts.cashShifts}</span>
                <span>Staff: {parsedBackup.counts.employees}</span>
                <span>Stock Logs: {parsedBackup.counts.stockLogs}</span>
              </div>

              <label className="flex items-start gap-2 text-[11px] text-slate-700 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={restoreBrandSettings}
                  onChange={(e) => setRestoreBrandSettings(e.target.checked)}
                  className="mt-0.5 rounded border-slate-300"
                />
                <span>Also restore Brand Name, Currency, Tax &amp; Receipt Settings</span>
              </label>

              <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                Safe merge mode: existing records in this store are kept untouched; only missing records are restored.
              </p>

              <button
                type="button"
                disabled={restoringBackup}
                onClick={() => void handleConfirmRestore()}
                className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg bg-slate-900 dark:bg-slate-100 px-3.5 py-2 text-xs font-semibold text-white dark:text-slate-900 hover:opacity-90 disabled:opacity-60 cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>
                  {restoringBackup
                    ? 'Restoring Records...'
                    : `Restore Missing Records (${parsedBackup.totalRecords})`}
                </span>
              </button>
            </div>
          )}

          {restoreResult && (
            <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3 text-[11px] text-slate-600 dark:text-slate-300 space-y-1">
              <div className="font-semibold text-slate-900 dark:text-slate-100">
                Restore Summary
              </div>
              <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 font-mono">
                <span>Products: +{restoreResult.perCollection.products.restored}</span>
                <span>Sales: +{restoreResult.perCollection.sales.restored}</span>
                <span>Customers: +{restoreResult.perCollection.customers.restored}</span>
                <span>Suppliers: +{restoreResult.perCollection.suppliers.restored}</span>
                <span>Expenses: +{restoreResult.perCollection.expenses.restored}</span>
                <span>Shifts: +{restoreResult.perCollection.cashShifts.restored}</span>
              </div>
            </div>
          )}
        </div>

        {onOpenPasswordSetup && userEmail && (
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-bold font-display text-slate-900 dark:text-slate-100">
                <KeyRound className="w-4 h-4 brand-text" />
                <span>Email & Password Login</span>
              </div>
              {hasPassword && (
                <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-400">
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>Active</span>
                </span>
              )}
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
              {hasPassword
                ? `Email & password sign-in is enabled for ${userEmail}. You can update your password anytime.`
                : `Create a password for ${userEmail} so next time you can sign in directly with email and password without Google popup.`}
            </p>
            <button
              type="button"
              onClick={onOpenPasswordSetup}
              className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/70 px-4 py-2 text-xs font-semibold text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            >
              <KeyRound className="w-3.5 h-3.5" />
              <span>{hasPassword ? 'Change Password' : 'Create a Password'}</span>
            </button>
          </div>
        )}

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
          <div>
            <h3 className="text-sm font-bold font-display text-slate-900 dark:text-slate-100">
              Windows, Android & Future iOS
            </h3>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
              Install BazaarFlow POS directly as a standalone app on Windows PCs and Android tablets—no macOS needed. iOS Safari Add-to-Home-Screen is already bundled for later rollout.
            </p>
          </div>

          <div className="space-y-2.5 text-xs text-slate-600 dark:text-slate-400">
            <div className="flex items-start gap-2">
              <Monitor className="w-4 h-4 shrink-0 text-slate-400 mt-0.5" />
              <span>Windows: Install via Chrome or Edge for fullscreen counter billing and USB barcode scanners.</span>
            </div>
            <div className="flex items-start gap-2">
              <Smartphone className="w-4 h-4 shrink-0 text-slate-400 mt-0.5" />
              <span>Android: Install via Chrome for touch-optimized mobile POS and offline cache.</span>
            </div>
            <div className="flex items-start gap-2">
              <Printer className="w-4 h-4 shrink-0 text-slate-400 mt-0.5" />
              <span>Printers: Works with standard 58mm / 80mm thermal receipt & label printers via OS print dialog.</span>
            </div>
          </div>

          <div className="pt-1">
            <PWAInstallButton />
          </div>
        </div>
      </div>
    </div>
  );
};
