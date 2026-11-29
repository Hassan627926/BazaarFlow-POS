import React, { useState } from 'react';
import {
  Check,
  Copy,
  Download,
  Laptop,
  Printer,
  ShieldCheck,
  Smartphone,
  Store,
  UtensilsCrossed,
  WifiOff,
  X,
} from 'lucide-react';
import heroCounterImg from '../assets/images/hero_pos_counter_1795957492953.jpg';
import waiterMobileImg from '../assets/images/waiter_mobile_kot_1795957493083.jpg';
import { useBackHandler } from '../hooks/useBackNavigation';
import { usePWAInstall } from '../hooks/usePWAInstall';
import type { PlanTier } from '../types';
import { DEFAULT_TRIAL_DAYS, PLAN_PRESETS } from '../utils/subscription';

interface PublicStorefrontSectionsProps {
  onStartTrial: (planTier?: PlanTier) => void;
  onSwitchToWaiterLogin: () => void;
}

const COMMERCIAL_PLAN_ORDER: PlanTier[] = [
  'offline_starter',
  'online_standard',
  'multi_counter',
  'enterprise',
];

const PLAN_HIGHLIGHTS: Record<PlanTier, string[]> = {
  trial: [],
  offline_starter: [
    '1 Billing Counter (Windows / Tablet)',
    'Offline-first IndexedDB sales & inventory',
    '58mm & 80mm thermal receipt printing',
    'Barcode generator & CSV export',
  ],
  online_standard: [
    '1 Billing Counter + Live Cloud Sync',
    'Up to 5 Waiter Mobile ordering logins',
    'Live Kitchen KOT Display & ready bell',
    'Remote waiter-to-counter print queue',
  ],
  multi_counter: [
    'Up to 3 Billing Counters synced live',
    'Up to 15 Waiter Mobile ordering logins',
    'Multi-brand retail & restaurant switching',
    'Owner analytics, profit margins & stock logs',
  ],
  enterprise: [
    'Up to 10 Counters & 50 Waiter logins',
    'Centralized multi-outlet owner console',
    'Priority WhatsApp & remote setup support',
    'Custom tax, service & delivery rules',
  ],
};

export const PublicStorefrontSections: React.FC<PublicStorefrontSectionsProps> = ({
  onStartTrial,
  onSwitchToWaiterLogin,
}) => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [billingCycle, setBillingCycle] = useState<'monthly' | 'annual'>('monthly');
  const [installModalPlatform, setInstallModalPlatform] = useState<
    'windows' | 'android' | 'ios' | null
  >(null);
  const [copiedWaiterUrl, setCopiedWaiterUrl] = useState(false);
  const [heroImgFailed, setHeroImgFailed] = useState(false);
  const [waiterImgFailed, setWaiterImgFailed] = useState(false);

  useBackHandler(installModalPlatform !== null, () => setInstallModalPlatform(null), 82);

  const handlePlatformInstall = async (platform: 'windows' | 'android' | 'ios') => {
    if (platform !== 'ios' && isInstallable) {
      const accepted = await install();
      if (accepted) return;
    }
    setInstallModalPlatform(platform);
  };

  const handleCopyWaiterPortal = async () => {
    if (typeof window === 'undefined') return;
    const waiterUrl = `${window.location.origin}/?mode=waiter`;
    try {
      await navigator.clipboard.writeText(waiterUrl);
      setCopiedWaiterUrl(true);
      window.setTimeout(() => setCopiedWaiterUrl(false), 2200);
    } catch {
      // Clipboard blocked in restricted browser contexts
    }
  };

  return (
    <>
      {/* Section 1: Capabilities & Product Photography */}
      <section
        id="capabilities"
        className="border-t border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/60"
      >
        <div className="mx-auto max-w-6xl px-4 sm:px-6 py-14 sm:py-20 space-y-10">
          <div className="max-w-2xl space-y-3">
            <p className="text-xs font-medium text-teal-700 dark:text-teal-400">
              Built for Pakistani Shops &amp; Restaurants
            </p>
            <h2
              className="text-2xl sm:text-3xl font-bold font-display tracking-tight text-slate-900 dark:text-slate-100"
              style={{ textWrap: 'balance' }}
            >
              One POS workspace for cash counters, kitchen displays, and waiter phones.
            </h2>
            <p className="text-sm sm:text-base text-slate-600 dark:text-slate-400 leading-relaxed">
              Keep billing through internet drops, send dine-in tickets straight from waiter phones, and switch cleanly between retail shops and restaurant branches under a single owner console.
            </p>
          </div>

          {/* Asymmetric Bento Grid with Domain Photography */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
            <div className="lg:col-span-7 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 overflow-hidden flex flex-col">
              <div className="aspect-video w-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                {heroImgFailed ? (
                  <div className="w-full h-full flex flex-col items-center justify-center gap-2 bg-gradient-to-br from-teal-900 to-slate-900 text-white p-6 text-center">
                    <Store className="w-8 h-8 opacity-80" />
                    <span className="text-sm font-semibold">Counter POS &amp; Thermal Printing</span>
                  </div>
                ) : (
                  <img
                    src={heroCounterImg}
                    alt="BazaarFlow POS counter checkout terminal with thermal receipt printer and QR payment stand"
                    referrerPolicy="no-referrer"
                    onError={() => setHeroImgFailed(true)}
                    className="w-full h-full object-cover"
                  />
                )}
              </div>
              <div className="p-6 space-y-2 flex-1 flex flex-col justify-between">
                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
                    01. Counter Billing &amp; Offline Resilience
                  </div>
                  <h3 className="text-lg font-bold font-display text-slate-900 dark:text-slate-100">
                    Zero billing freezes during load-shedding or Wi-Fi drops
                  </h3>
                  <p className="text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
                    Invoices, split payments (Cash / Card / Bank QR), stock deductions, and 58mm or 80mm thermal prints commit locally first and sync automatically to Firebase once connectivity returns.
                  </p>
                </div>
                <div className="pt-3 border-t border-slate-200 dark:border-slate-800 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-600 dark:text-slate-400 font-mono tabular-nums">
                  <span>58mm / 80mm Receipts</span>
                  <span aria-hidden="true">·</span>
                  <span>EAN-13 Barcode Studio</span>
                  <span aria-hidden="true">·</span>
                  <span>Z-Report CSV Export</span>
                </div>
              </div>
            </div>

            <div className="lg:col-span-5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 overflow-hidden flex flex-col">
              <div className="aspect-4/3 w-full bg-slate-200 dark:bg-slate-800 overflow-hidden">
                {waiterImgFailed ? (
                  <div className="w-full h-full flex flex-col items-center justify-center gap-2 bg-gradient-to-br from-slate-800 to-slate-950 text-white p-6 text-center">
                    <Smartphone className="w-8 h-8 opacity-80" />
                    <span className="text-sm font-semibold">Waiter Mobile &amp; Live Kitchen KOT</span>
                  </div>
                ) : (
                  <img
                    src={waiterMobileImg}
                    alt="Restaurant waiter taking a live dine-in table order on a mobile phone"
                    referrerPolicy="no-referrer"
                    onError={() => setWaiterImgFailed(true)}
                    className="w-full h-full object-cover"
                  />
                )}
              </div>
              <div className="p-6 space-y-2 flex-1 flex flex-col justify-between">
                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-slate-500 dark:text-slate-400">
                    02. Waiter Mobile &amp; Kitchen Queue
                  </div>
                  <h3 className="text-lg font-bold font-display text-slate-900 dark:text-slate-100">
                    Table orders straight from staff phones
                  </h3>
                  <p className="text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
                    Create dedicated waiter logins with role permissions. Waiters punch table items, send add-on KOTs to the kitchen display, and trigger remote counter receipts.
                  </p>
                </div>
                <div className="pt-3 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
                  <span className="text-xs text-slate-500 dark:text-slate-400">
                    Role-based waiter portal
                  </span>
                  <button
                    type="button"
                    onClick={onSwitchToWaiterLogin}
                    className="text-xs font-semibold text-teal-700 dark:text-teal-400 hover:underline whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    Open Waiter Sign-In
                  </button>
                </div>
              </div>
            </div>
          </div>

          {/* 03 & 04 Clean Editorial Capability Rows */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-2">
              <div className="flex items-center justify-between gap-3">
                <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
                  03. Retail Inventory &amp; Barcodes
                </span>
                <Store className="w-4 h-4 text-teal-700 dark:text-teal-400 shrink-0" />
              </div>
              <h3 className="text-base font-bold font-display text-slate-900 dark:text-slate-100">
                Built-in EAN-13 Sticker Sheets &amp; Stock Ledger
              </h3>
              <p className="text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
                Generate scannable barcodes for unbranded items, print 24-label or thermal sticker sheets, track restocks or damages, and catch low-stock SKUs before shelves run empty.
              </p>
            </div>

            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 space-y-2">
              <div className="flex items-center justify-between gap-3">
                <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
                  04. Multi-Brand Store Isolation
                </span>
                <UtensilsCrossed className="w-4 h-4 text-amber-700 dark:text-amber-400 shrink-0" />
              </div>
              <h3 className="text-base font-bold font-display text-slate-900 dark:text-slate-100">
                Custom Logo, Colors, Tax &amp; Service Rules Per Outlet
              </h3>
              <p className="text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
                Manage a grocery store and a cafe from the same owner account with isolated catalogs, invoice numbering, sales history, and staff permissions.
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* Section 2: Download & Install Center */}
      <section
        id="download"
        className="border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950"
      >
        <div className="mx-auto max-w-6xl px-4 sm:px-6 py-14 sm:py-20 space-y-8">
          <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
            <div className="max-w-2xl space-y-2">
              <p className="text-xs font-medium text-teal-700 dark:text-teal-400">
                Download &amp; Install App
              </p>
              <h2
                className="text-2xl sm:text-3xl font-bold font-display tracking-tight text-slate-900 dark:text-slate-100"
                style={{ textWrap: 'balance' }}
              >
                Install on Windows counter PCs, Android phones, and iPads.
              </h2>
              <p className="text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
                No risky ZIP files or Windows SmartScreen warnings. Install directly from your browser as a standalone desktop or mobile app with offline storage enabled.
              </p>
            </div>

            {isInstalled && (
              <div className="text-xs font-semibold text-emerald-700 dark:text-emerald-400 whitespace-nowrap shrink-0">
                Installed on this device
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
            {/* Windows Counter App */}
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 flex flex-col justify-between gap-5">
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
                    Windows 10 / 11 &amp; Mac
                  </span>
                  <Laptop className="w-4 h-4 text-slate-700 dark:text-slate-300 shrink-0" />
                </div>
                <h3 className="text-lg font-bold font-display text-slate-900 dark:text-slate-100">
                  Counter Desktop App
                </h3>
                <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                  Runs fullscreen on your billing counter via Chrome or Microsoft Edge. Works with USB barcode scanners and 58mm/80mm thermal receipt printers.
                </p>
              </div>
              <button
                type="button"
                onClick={() => void handlePlatformInstall('windows')}
                className="w-full inline-flex items-center justify-center gap-2 rounded-lg brand-bg px-4 py-2.5 text-xs font-semibold text-white whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5 shrink-0" />
                <span>
                  {isInstallable && !isIOS ? 'Install Windows App Now' : 'Windows Install Steps'}
                </span>
              </button>
            </div>

            {/* Android Waiter & Tablet App */}
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 flex flex-col justify-between gap-5">
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
                    Android Phone &amp; Tablet
                  </span>
                  <Smartphone className="w-4 h-4 text-slate-700 dark:text-slate-300 shrink-0" />
                </div>
                <h3 className="text-lg font-bold font-display text-slate-900 dark:text-slate-100">
                  Waiter &amp; Mobile App
                </h3>
                <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                  Install on staff phones for table ordering and ready-bell alerts, or run full counter billing on an Android tablet with offline menu cache.
                </p>
              </div>
              <div className="space-y-2">
                <button
                  type="button"
                  onClick={() => void handlePlatformInstall('android')}
                  className="w-full inline-flex items-center justify-center gap-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-900 dark:bg-slate-100 px-4 py-2.5 text-xs font-semibold text-white dark:text-slate-900 hover:opacity-90 transition-opacity whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    {isInstallable && !isIOS ? 'Install Android App' : 'Android Install Steps'}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleCopyWaiterPortal()}
                  className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2 text-[11px] font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {copiedWaiterUrl ? (
                    <>
                      <Check className="w-3 h-3 text-emerald-600" />
                      <span>Waiter App Link Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3 h-3" />
                      <span>Copy Direct Waiter Portal URL</span>
                    </>
                  )}
                </button>
              </div>
            </div>

            {/* iOS & Offline Architecture */}
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 flex flex-col justify-between gap-5">
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
                    iPhone &amp; iPad (Safari)
                  </span>
                  <Printer className="w-4 h-4 text-slate-700 dark:text-slate-300 shrink-0" />
                </div>
                <h3 className="text-lg font-bold font-display text-slate-900 dark:text-slate-100">
                  iOS Home Screen App
                </h3>
                <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                  Add BazaarFlow POS to your iPad counter stand or owner iPhone via Safari Share menu for full-screen reporting, live sales checks, and waiter ordering.
                </p>
              </div>
              <button
                type="button"
                onClick={() => void handlePlatformInstall('ios')}
                className="w-full inline-flex items-center justify-center gap-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-4 py-2.5 text-xs font-semibold text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Smartphone className="w-3.5 h-3.5 shrink-0" />
                <span>iPhone &amp; iPad Setup Guide</span>
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* Section 3: PKR Pricing & Packages */}
      <section
        id="pricing"
        className="border-t border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/60"
      >
        <div className="mx-auto max-w-6xl px-4 sm:px-6 py-14 sm:py-20 space-y-8">
          <div className="flex flex-col md:flex-row md:items-end justify-between gap-5">
            <div className="max-w-2xl space-y-2">
              <p className="text-xs font-medium text-teal-700 dark:text-teal-400">
                Simple Monthly &amp; Annual Packages (PKR)
              </p>
              <h2
                className="text-2xl sm:text-3xl font-bold font-display tracking-tight text-slate-900 dark:text-slate-100"
                style={{ textWrap: 'balance' }}
              >
                Start with a {DEFAULT_TRIAL_DAYS}-day free trial. Pay only when your outlet goes live.
              </h2>
              <p className="text-sm text-slate-600 dark:text-slate-400">
                No credit card required to create an account. Upgrade or renew monthly via JazzCash, EasyPaisa, or Bank Transfer.
              </p>
            </div>

            {/* Monthly vs Annual Segmented Control */}
            <div className="inline-flex items-center gap-1 p-1 rounded-lg bg-slate-100 dark:bg-slate-800 self-start md:self-auto shrink-0">
              <button
                type="button"
                onClick={() => setBillingCycle('monthly')}
                className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  billingCycle === 'monthly'
                    ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                Monthly
              </button>
              <button
                type="button"
                onClick={() => setBillingCycle('annual')}
                className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  billingCycle === 'annual'
                    ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                }`}
              >
                Annual (2 Months Free)
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-5 items-stretch">
            {COMMERCIAL_PLAN_ORDER.map((tier) => {
              const preset = PLAN_PRESETS[tier];
              const isRecommended = tier === 'online_standard';
              const displayPrice =
                billingCycle === 'annual'
                  ? Math.round((preset.monthlyFeePkr * 10) / 12)
                  : preset.monthlyFeePkr;
              const features = PLAN_HIGHLIGHTS[tier];

              return (
                <div
                  key={tier}
                  className={`rounded-xl border p-6 flex flex-col justify-between gap-6 ${
                    isRecommended
                      ? 'border-teal-700 dark:border-teal-500 bg-slate-50 dark:bg-slate-950'
                      : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900'
                  }`}
                >
                  <div className="space-y-4">
                    <div className="space-y-1">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="font-medium text-slate-500 dark:text-slate-400">
                          {preset.allowCloudSync ? 'Cloud + Offline' : 'Offline Counter'}
                        </span>
                        {isRecommended && (
                          <span className="font-semibold text-teal-700 dark:text-teal-400">
                            Most Popular
                          </span>
                        )}
                      </div>
                      <h3 className="text-base font-bold font-display text-slate-900 dark:text-slate-100">
                        {preset.label}
                      </h3>
                      <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed min-h-[36px]">
                        {preset.description}
                      </p>
                    </div>

                    <div className="pt-3 border-t border-slate-200 dark:border-slate-800">
                      <div className="flex items-baseline gap-1.5">
                        <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                          PKR
                        </span>
                        <span className="text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
                          {displayPrice.toLocaleString('en-US')}
                        </span>
                        <span className="text-xs text-slate-500 dark:text-slate-400">/ month</span>
                      </div>
                      <div className="mt-1 text-[11px] font-mono tabular-nums text-slate-500 dark:text-slate-400">
                        {preset.maxCounters} counter{preset.maxCounters === 1 ? '' : 's'} ·{' '}
                        {preset.maxWaiters} waiter{preset.maxWaiters === 1 ? '' : 's'}
                      </div>
                    </div>

                    <ul className="space-y-2 text-xs text-slate-700 dark:text-slate-300">
                      {features.map((feat) => (
                        <li key={feat} className="flex items-start gap-2">
                          <Check className="w-3.5 h-3.5 text-teal-700 dark:text-teal-400 shrink-0 mt-0.5" />
                          <span>{feat}</span>
                        </li>
                      ))}
                    </ul>
                  </div>

                  <button
                    type="button"
                    onClick={() => onStartTrial(tier)}
                    className={`w-full rounded-lg px-4 py-2.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      isRecommended
                        ? 'brand-bg text-white'
                        : 'border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-800'
                    }`}
                  >
                    Start {DEFAULT_TRIAL_DAYS}-Day Free Trial
                  </button>
                </div>
              );
            })}
          </div>

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-slate-600 dark:text-slate-400">
            <div className="flex items-center gap-2.5">
              <ShieldCheck className="w-4 h-4 text-teal-700 dark:text-teal-400 shrink-0" />
              <span>
                Local Billing Supported: JazzCash · EasyPaisa · IBFT Bank Transfer · Instant Activation After Verification
              </span>
            </div>
            <div className="flex items-center gap-2 font-medium text-slate-700 dark:text-slate-300 shrink-0">
              <WifiOff className="w-3.5 h-3.5" />
              <span>Works Offline During Load-Shedding</span>
            </div>
          </div>
        </div>
      </section>

      {/* Quiet Footer */}
      <footer className="border-t border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
        <div className="mx-auto max-w-6xl px-4 sm:px-6 py-8 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 text-xs text-slate-500 dark:text-slate-400">
          <div className="space-y-1">
            <div className="font-bold font-display text-sm text-slate-900 dark:text-slate-100">
              BazaarFlow POS
            </div>
            <p>Multi-brand Retail &amp; Restaurant Point of Sale · Offline Ready · Built for Pakistan</p>
          </div>
          <div className="flex flex-wrap items-center gap-5">
            <a href="#capabilities" className="hover:text-slate-900 dark:hover:text-slate-100">
              Capabilities
            </a>
            <a href="#download" className="hover:text-slate-900 dark:hover:text-slate-100">
              Download App
            </a>
            <a href="#pricing" className="hover:text-slate-900 dark:hover:text-slate-100">
              Packages
            </a>
            <a href="#portal" className="hover:text-slate-900 dark:hover:text-slate-100">
              Portal Login
            </a>
          </div>
        </div>
      </footer>

      {/* Platform Install Instructions Modal */}
      {installModalPlatform && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="platform-install-title"
        >
          <div className="w-full max-w-md rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 shadow-xl space-y-4">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h3
                  id="platform-install-title"
                  className="text-lg font-bold font-display text-slate-900 dark:text-slate-100"
                >
                  {installModalPlatform === 'windows'
                    ? 'Install on Windows 10 / 11'
                    : installModalPlatform === 'android'
                      ? 'Install on Android Phone / Tablet'
                      : 'Install on iPhone / iPad'}
                </h3>
                <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
                  Launches standalone fullscreen with offline billing cache enabled.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setInstallModalPlatform(null)}
                className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                aria-label="Close install instructions"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {installModalPlatform === 'windows' ? (
              <ol className="space-y-2 list-decimal list-inside text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
                <li>Open this BazaarFlow POS address in Google Chrome or Microsoft Edge.</li>
                <li>Click the Install App icon on the right side of the browser address bar.</li>
                <li>Pin BazaarFlow POS to your Windows Taskbar for 1-click counter checkout and 80mm thermal printing.</li>
              </ol>
            ) : installModalPlatform === 'android' ? (
              <ol className="space-y-2 list-decimal list-inside text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
                <li>Open this link in Google Chrome on your Android phone or counter tablet.</li>
                <li>Tap the 3-dot browser menu and choose Install App or Add to Home Screen.</li>
                <li>For waiters, use the Direct Waiter Portal URL so staff open straight into Waiter Mobile mode.</li>
              </ol>
            ) : (
              <ol className="space-y-2 list-decimal list-inside text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
                <li>Open this BazaarFlow POS URL in Safari on iPhone or iPad.</li>
                <li>Tap the Share button at the bottom or top toolbar.</li>
                <li>Select Add to Home Screen and tap Add.</li>
              </ol>
            )}

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setInstallModalPlatform(null)}
                className="rounded-lg brand-bg px-4 py-2 text-xs font-semibold text-white cursor-pointer"
              >
                Got It
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
