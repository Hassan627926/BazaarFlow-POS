import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  RefreshCw,
  Trash2,
  WifiOff,
  X,
} from 'lucide-react';
import { useOfflineSyncStatus } from '../hooks/useOnlineStatus';
import {
  discardConflictItem,
  flushOfflineOutbox,
  reconcileConflictItem,
  retryConflictItem,
  subscribeOutbox,
  type OfflineOutboxSaleEntry,
} from '../utils/offlineOutbox';

interface OfflineIndicatorProps {
  allowRulesCopy?: boolean;
}

export const OfflineIndicator: React.FC<OfflineIndicatorProps> = ({ allowRulesCopy = false }) => {
  const { isOnline, pendingCount, outboxQueuedCount, justSynced, lastSyncError, clearSyncError } =
    useOfflineSyncStatus();
  const [copiedRules, setCopiedRules] = useState(false);
  const [outboxEntries, setOutboxEntries] = useState<OfflineOutboxSaleEntry[]>([]);
  const [conflictModalOpen, setConflictModalOpen] = useState(false);
  const [busySaleId, setBusySaleId] = useState<string | null>(null);
  const [confirmDiscardId, setConfirmDiscardId] = useState<string | null>(null);

  useEffect(() => {
    return subscribeOutbox((entries) => {
      setOutboxEntries(entries);
    });
  }, []);

  const conflictEntries = outboxEntries.filter((e) => e.status === 'conflict');

  useEffect(() => {
    if (conflictEntries.length === 0 && conflictModalOpen) {
      setConflictModalOpen(false);
    }
  }, [conflictEntries.length, conflictModalOpen]);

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

  const handleRetryConflict = async (clientSaleId: string) => {
    setBusySaleId(clientSaleId);
    try {
      await retryConflictItem(clientSaleId);
    } finally {
      setBusySaleId(null);
    }
  };

  const handleForceReconcile = async (clientSaleId: string) => {
    setBusySaleId(clientSaleId);
    try {
      await reconcileConflictItem(clientSaleId, { skipTableCheck: true });
    } finally {
      setBusySaleId(null);
    }
  };

  const handleDiscardConflict = async (clientSaleId: string) => {
    setBusySaleId(clientSaleId);
    try {
      await discardConflictItem(clientSaleId);
      setConfirmDiscardId(null);
    } finally {
      setBusySaleId(null);
    }
  };

  const conflictBannerNode =
    conflictEntries.length > 0 ? (
      <button
        type="button"
        onClick={() => setConflictModalOpen(true)}
        className="flex items-center gap-2 rounded-lg bg-red-600 hover:bg-red-700 px-3.5 py-2 text-xs font-semibold text-white shadow-lg cursor-pointer no-print"
      >
        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
        <span>
          {conflictEntries.length}{' '}
          {conflictEntries.length === 1 ? 'Offline Bill Conflict' : 'Offline Bill Conflicts'} — Review
        </span>
      </button>
    ) : null;

  let statusPillNode: React.ReactNode = null;

  if (lastSyncError && isOnline) {
    statusPillNode = (
      <div
        role="status"
        className="flex flex-wrap items-center gap-2 rounded-lg bg-red-600 px-3.5 py-2 text-xs font-medium text-white shadow-lg no-print max-w-[min(34rem,calc(100vw-2rem))]"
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
  } else if (!isOnline) {
    statusPillNode = (
      <div
        role="status"
        className="flex items-center gap-2 rounded-lg bg-amber-600 px-3.5 py-2 text-xs font-medium text-white shadow-lg no-print max-w-[calc(100vw-2rem)]"
      >
        <WifiOff className="w-3.5 h-3.5 shrink-0" />
        <span>
          Offline Mode — Billing active locally
          {outboxQueuedCount > 0
            ? ` · ${outboxQueuedCount} ${outboxQueuedCount === 1 ? 'bill' : 'bills'} queued`
            : pendingCount > 0
            ? ` · ${pendingCount} pending sync`
            : ''}
        </span>
      </div>
    );
  } else if (pendingCount > 0) {
    statusPillNode = (
      <button
        type="button"
        onClick={() => void flushOfflineOutbox()}
        className="flex items-center gap-2 rounded-lg bg-teal-700 hover:bg-teal-800 px-3.5 py-2 text-xs font-medium text-white shadow-lg no-print max-w-[calc(100vw-2rem)] cursor-pointer"
        title="Click to sync queued bills now"
      >
        <RefreshCw className="w-3.5 h-3.5 shrink-0 animate-spin" />
        <span>
          Syncing {pendingCount} {pendingCount === 1 ? 'change' : 'changes'} to cloud...
        </span>
      </button>
    );
  } else if (justSynced) {
    statusPillNode = (
      <div
        role="status"
        className="flex items-center gap-2 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-medium text-white shadow-lg no-print max-w-[calc(100vw-2rem)]"
      >
        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
        <span>All offline bills &amp; stock synced to cloud</span>
      </div>
    );
  }

  if (!conflictBannerNode && !statusPillNode && !conflictModalOpen) {
    return null;
  }

  return (
    <>
      <div className="fixed bottom-4 left-4 z-50 flex flex-col items-start gap-2 no-print max-w-[calc(100vw-2rem)]">
        {conflictBannerNode}
        {statusPillNode}
      </div>

      {conflictModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4 no-print"
          role="dialog"
          aria-modal="true"
          aria-label="Offline Bill Conflicts"
        >
          <div className="w-full max-w-lg rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-2xl overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2 bg-red-50 dark:bg-red-950/30">
              <div className="flex items-center gap-2 min-w-0">
                <AlertTriangle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" />
                <div className="min-w-0">
                  <h3 className="text-sm font-bold text-slate-900 dark:text-slate-100 truncate">
                    Offline Bill Sync Conflicts ({conflictEntries.length})
                  </h3>
                  <p className="text-[11px] text-slate-600 dark:text-slate-400 truncate">
                    These bills were printed offline and need review before saving to cloud.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setConflictModalOpen(false)}
                className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-200/70 dark:hover:bg-slate-800 cursor-pointer"
                aria-label="Close conflict review"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="max-h-[65vh] overflow-y-auto divide-y divide-slate-200 dark:divide-slate-800">
              {conflictEntries.map((entry) => {
                const sale = entry.localSalePreview;
                const isBusy = busySaleId === entry.clientSaleId;
                const isTableConflict = entry.conflictCode === 'TABLE_ALREADY_CLEARED';
                return (
                  <div key={entry.clientSaleId} className="p-4 space-y-2.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-xs font-bold font-mono text-slate-900 dark:text-slate-100">
                          {sale.invoiceNumber} · {sale.total.toFixed(2)}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400">
                          {new Date(entry.createdAtMs).toLocaleString()} · {sale.itemCount}{' '}
                          {sale.itemCount === 1 ? 'item' : 'items'}
                          {sale.tableNumber ? ` · Table ${sale.tableNumber}` : ''}
                          {sale.customerName ? ` · ${sale.customerName}` : ''}
                        </div>
                      </div>
                      <span className="rounded bg-red-100 dark:bg-red-950/60 px-1.5 py-0.5 text-[10px] font-mono font-semibold text-red-700 dark:text-red-300 shrink-0">
                        {entry.conflictCode || `HTTP ${entry.conflictStatus || 409}`}
                      </span>
                    </div>

                    <div className="rounded-lg bg-red-50/80 dark:bg-red-950/20 border border-red-200 dark:border-red-900/50 px-3 py-2 text-xs text-red-800 dark:text-red-200">
                      {entry.conflictReason || 'Server rejected this offline bill.'}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 pt-0.5">
                      <button
                        type="button"
                        disabled={isBusy || !isOnline}
                        onClick={() => void handleRetryConflict(entry.clientSaleId)}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 dark:bg-slate-100 px-3 py-1.5 text-xs font-semibold text-white dark:text-slate-900 disabled:opacity-50 cursor-pointer"
                      >
                        <RefreshCw className={`w-3 h-3 ${isBusy ? 'animate-spin' : ''}`} />
                        <span>Retry Sync</span>
                      </button>

                      {isTableConflict && (
                        <button
                          type="button"
                          disabled={isBusy || !isOnline}
                          onClick={() => void handleForceReconcile(entry.clientSaleId)}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-3 py-1.5 text-xs font-semibold text-amber-800 dark:text-amber-200 disabled:opacity-50 cursor-pointer"
                        >
                          <span>Reconcile &amp; Bill Anyway</span>
                        </button>
                      )}

                      {confirmDiscardId === entry.clientSaleId ? (
                        <div className="inline-flex items-center gap-1.5 ml-auto">
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleDiscardConflict(entry.clientSaleId)}
                            className="inline-flex items-center gap-1 rounded-lg bg-red-600 px-2.5 py-1.5 text-xs font-semibold text-white cursor-pointer"
                          >
                            Confirm Discard
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => setConfirmDiscardId(null)}
                            className="rounded-lg px-2 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 cursor-pointer"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => setConfirmDiscardId(entry.clientSaleId)}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-red-600 dark:hover:text-red-400 ml-auto cursor-pointer"
                        >
                          <Trash2 className="w-3 h-3" />
                          <span>Discard</span>
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </>
  );
};
