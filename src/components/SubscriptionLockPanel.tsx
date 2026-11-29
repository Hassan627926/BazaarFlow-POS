import React, { useState } from 'react';
import { BarChart3, Check, Copy, Lock, Receipt, ShieldAlert } from 'lucide-react';
import type { StoreConfig } from '../types';
import {
  formatSubscriptionDate,
  type StoreSubscriptionEvaluation,
} from '../utils/subscription';

interface SubscriptionLockPanelProps {
  store: StoreConfig;
  subscription: StoreSubscriptionEvaluation;
  onGoToSales: () => void;
  onGoToAnalytics: () => void;
}

export const SubscriptionLockPanel: React.FC<SubscriptionLockPanelProps> = ({
  store,
  subscription,
  onGoToSales,
  onGoToAnalytics,
}) => {
  const [copiedStoreId, setCopiedStoreId] = useState(false);

  const handleCopyStoreId = async () => {
    try {
      await navigator.clipboard.writeText(store.id);
      setCopiedStoreId(true);
      window.setTimeout(() => setCopiedStoreId(false), 2200);
    } catch {
      // Ignore clipboard restriction
    }
  };

  const title = subscription.isSuspended
    ? 'Workspace Access Suspended'
    : subscription.isTrial
    ? '14-Day Free Trial Ended'
    : 'Monthly Subscription Expired';

  const subtitle = subscription.isSuspended
    ? 'Your workspace billing and order operations have been temporarily paused by the administrator. Your past sales, menu, and reports remain completely safe.'
    : 'To continue creating bills, table orders, KOT tickets, and inventory updates, please renew your monthly plan. All historical bills and reports remain safe and accessible.';

  return (
    <div className="py-6 sm:py-10">
      <div className="max-w-xl mx-auto rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 sm:p-8 space-y-5">
        <div className="flex items-start gap-3.5">
          <div className="w-10 h-10 rounded-lg bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-900/70 text-red-600 dark:text-red-400 flex items-center justify-center shrink-0">
            {subscription.isSuspended ? (
              <ShieldAlert className="w-5 h-5" />
            ) : (
              <Lock className="w-5 h-5" />
            )}
          </div>
          <div className="min-w-0 space-y-1">
            <h2 className="text-lg font-bold font-display text-slate-900 dark:text-slate-100">
              {title}
            </h2>
            <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
              {subtitle}
            </p>
          </div>
        </div>

        <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/70 p-4 space-y-2.5 text-xs">
          <div className="flex items-center justify-between gap-3">
            <span className="text-slate-500 dark:text-slate-400">Workspace</span>
            <span className="font-semibold text-slate-900 dark:text-slate-100 truncate">
              {store.name}
            </span>
          </div>
          <div className="flex items-center justify-between gap-3">
            <span className="text-slate-500 dark:text-slate-400">Current Plan</span>
            <span className="font-medium text-slate-800 dark:text-slate-200">
              {subscription.planLabel}
            </span>
          </div>
          <div className="flex items-center justify-between gap-3">
            <span className="text-slate-500 dark:text-slate-400">
              {subscription.isSuspended ? 'Account Status' : 'Expired On'}
            </span>
            <span className="font-mono tabular-nums font-semibold text-red-600 dark:text-red-400">
              {subscription.isSuspended
                ? 'Suspended'
                : formatSubscriptionDate(subscription.expiresAtMs)}
            </span>
          </div>
          <div className="pt-2 border-t border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                Store ID (Send this ID with payment for instant renewal)
              </div>
              <div className="font-mono text-xs font-semibold text-slate-900 dark:text-slate-100 truncate mt-0.5">
                {store.id}
              </div>
            </div>
            <button
              type="button"
              onClick={() => void handleCopyStoreId()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer shrink-0"
            >
              {copiedStoreId ? (
                <>
                  <Check className="w-3.5 h-3.5 text-emerald-600" />
                  <span className="text-emerald-700 dark:text-emerald-400">Copied ID</span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" />
                  <span>Copy Store ID</span>
                </>
              )}
            </button>
          </div>
        </div>

        <div className="space-y-2">
          <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
            Read-only access remains unlocked for your records:
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onGoToSales}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
            >
              <Receipt className="w-3.5 h-3.5" />
              <span>View Sales &amp; Bills</span>
            </button>
            <button
              type="button"
              onClick={onGoToAnalytics}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
            >
              <BarChart3 className="w-3.5 h-3.5" />
              <span>View Owner Analytics</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
