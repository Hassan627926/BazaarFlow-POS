import React, { useState } from 'react';
import { AlertTriangle, Check, CheckCircle2, Copy, RefreshCw, WifiOff, X } from 'lucide-react';
import { useOfflineSyncStatus } from '../hooks/useOnlineStatus';

interface OfflineIndicatorProps {
  allowRulesCopy?: boolean;
}

export const OfflineIndicator: React.FC<OfflineIndicatorProps> = ({ allowRulesCopy = false }) => {
  const { isOnline, pendingCount, justSynced, lastSyncError, clearSyncError } =
    useOfflineSyncStatus();
  const [copiedRules, setCopiedRules] = useState(false);

  const isPermissionWarning = Boolean(
    lastSyncError && lastSyncError.toLowerCase().includes('permission')
  );

  const handleCopyRules = async () => {
    try {
      const mod = await import('../../firestore.rules?raw');
      const rulesText = typeof mod.default === 'string' ? mod.default : '';
      if (!rulesText) return;
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(rulesText);
      } else {
        const ta = document.createElement('textarea');
        ta.value = rulesText;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      setCopiedRules(true);
      window.setTimeout(() => setCopiedRules(false), 4000);
    } catch {
      // Clipboard blocked in current context
    }
  };

  if (lastSyncError && isOnline) {
    return (
      <div
        role="status"
        className="fixed bottom-4 left-4 z-50 flex flex-wrap items-center gap-2 rounded-lg bg-red-600 px-3.5 py-2 text-xs font-medium text-white shadow-lg no-print max-w-[min(34rem,calc(100vw-2rem))]"
      >
        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
        <span className="leading-snug flex-1 min-w-[12rem]">
          {isPermissionWarning
            ? 'Sync warning: Firestore permission denied — publish the latest firestore.rules in Firebase Console → Rules (or verify trial/item fields).'
            : `Sync warning: ${lastSyncError}`}
        </span>
        {isPermissionWarning && allowRulesCopy && (
          <button
            type="button"
            onClick={() => void handleCopyRules()}
            className="inline-flex items-center gap-1 rounded bg-white px-2 py-1 text-[11px] font-semibold text-red-700 hover:bg-red-50 cursor-pointer shrink-0"
          >
            {copiedRules ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
            {copiedRules ? 'Copied!' : 'Copy Rules'}
          </button>
        )}
        <button
          type="button"
          onClick={clearSyncError}
          className="ml-0.5 rounded p-0.5 hover:bg-red-700 cursor-pointer shrink-0"
          aria-label="Dismiss sync warning"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    );
  }

  if (!isOnline) {
    return (
      <div
        role="status"
        className="fixed bottom-4 left-4 z-50 flex items-center gap-2 rounded-lg bg-amber-600 px-3.5 py-2 text-xs font-medium text-white shadow-lg no-print max-w-[calc(100vw-2rem)]"
      >
        <WifiOff className="w-3.5 h-3.5 shrink-0" />
        <span>
          Offline Mode — Billing active locally
          {pendingCount > 0 ? ` · ${pendingCount} pending sync` : ''}
        </span>
      </div>
    );
  }

  if (pendingCount > 0) {
    return (
      <div
        role="status"
        className="fixed bottom-4 left-4 z-50 flex items-center gap-2 rounded-lg bg-teal-700 px-3.5 py-2 text-xs font-medium text-white shadow-lg no-print max-w-[calc(100vw-2rem)]"
      >
        <RefreshCw className="w-3.5 h-3.5 shrink-0 animate-spin" />
        <span>
          Syncing {pendingCount}{' '}
          {pendingCount === 1 ? 'change' : 'changes'} to cloud...
        </span>
      </div>
    );
  }

  if (justSynced) {
    return (
      <div
        role="status"
        className="fixed bottom-4 left-4 z-50 flex items-center gap-2 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-medium text-white shadow-lg no-print max-w-[calc(100vw-2rem)]"
      >
        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
        <span>All offline bills & stock synced to cloud</span>
      </div>
    );
  }

  return null;
};
