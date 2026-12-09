import { useEffect, useRef, useState } from 'react';
import {
  clearOfflineSyncError,
  getOfflineSyncState,
  subscribeOfflineSyncState,
  type OfflineSyncState,
} from '../firebase';

export function useOnlineStatus() {
  const [isOnline, setIsOnline] = useState(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );

  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  return isOnline;
}

export function useOfflineSyncStatus() {
  const browserOnline = useOnlineStatus();
  const [syncState, setSyncState] = useState<OfflineSyncState>(() => getOfflineSyncState());
  const [justSynced, setJustSynced] = useState(false);
  const prevPendingRef = useRef<number>(syncState.pendingCount);

  useEffect(() => {
    return subscribeOfflineSyncState((next) => {
      setSyncState(next);
    });
  }, []);

  const isEffectiveOnline = browserOnline;

  useEffect(() => {
    const prevPending = prevPendingRef.current;
    prevPendingRef.current = syncState.pendingCount;

    if (prevPending > 0 && syncState.pendingCount === 0 && isEffectiveOnline && !syncState.lastSyncError) {
      setJustSynced(true);
      const timer = window.setTimeout(() => setJustSynced(false), 3800);
      return () => window.clearTimeout(timer);
    }
    if (syncState.pendingCount > 0) {
      setJustSynced(false);
    }
    return undefined;
  }, [syncState.pendingCount, syncState.lastSyncError, isEffectiveOnline]);

  return {
    isOnline: isEffectiveOnline,
    browserOnline,
    pendingCount: syncState.pendingCount,
    outboxQueuedCount: syncState.outboxQueuedCount,
    outboxConflictCount: syncState.outboxConflictCount,
    isDegradedOffline: syncState.isDegradedOffline,
    justSynced,
    lastSyncError: syncState.lastSyncError,
    clearSyncError: clearOfflineSyncError,
  };
}
