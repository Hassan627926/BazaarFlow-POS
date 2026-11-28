import React from 'react';
import { AlertTriangle, CheckCircle2, RefreshCw, WifiOff, X } from 'lucide-react';
import { useOfflineSyncStatus } from '../hooks/useOnlineStatus';

export const OfflineIndicator: React.FC = () => {
  const { isOnline, pendingCount, justSynced, lastSyncError, clearSyncError } =
    useOfflineSyncStatus();

  if (lastSyncError && isOnline) {
    return (
      <div
        role="status"
        className="fixed bottom-4 left-4 z-50 flex items-center gap-2 rounded-lg bg-red-600 px-3.5 py-2 text-xs font-medium text-white shadow-lg no-print max-w-[calc(100vw-2rem)]"
      >
        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
        <span className="truncate">Sync warning: {lastSyncError}</span>
        <button
          type="button"
          onClick={clearSyncError}
          className="ml-1 rounded p-0.5 hover:bg-red-700 cursor-pointer shrink-0"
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
          Internet back — Syncing {pendingCount} offline{' '}
          {pendingCount === 1 ? 'change' : 'changes'}...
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
