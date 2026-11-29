import { useEffect, useRef } from 'react';

interface BackHandlerEntry {
  id: number;
  priority: number;
  seq: number;
  handler: () => void;
}

const BACK_ROOT_KEY = 'bfBackRoot';
const BACK_GUARD_KEY = 'bfBackGuard';

const handlers = new Map<number, BackHandlerEntry>();
let nextId = 1;
let nextSeq = 1;
let exitPermitted = false;
let rootHandlerCallback: (() => void) | null = null;
let controllerAttached = false;

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null;
}

function hasGuardState(): boolean {
  if (typeof window === 'undefined') return false;
  return isRecord(window.history.state) && window.history.state[BACK_GUARD_KEY] === true;
}

function hasRootState(): boolean {
  if (typeof window === 'undefined') return false;
  return isRecord(window.history.state) && window.history.state[BACK_ROOT_KEY] === true;
}

export function ensureBackGuard(): void {
  if (typeof window === 'undefined' || exitPermitted) return;
  try {
    if (!hasRootState() && !hasGuardState()) {
      const currentState = isRecord(window.history.state) ? window.history.state : {};
      window.history.replaceState({ ...currentState, [BACK_ROOT_KEY]: true }, '');
    }
    if (!hasGuardState()) {
      window.history.pushState({ [BACK_GUARD_KEY]: true }, '');
    }
  } catch {
    // Ignore history API restrictions in sandboxed environments
  }
}

function pickTopHandler(): BackHandlerEntry | null {
  let best: BackHandlerEntry | null = null;
  for (const entry of handlers.values()) {
    if (
      !best ||
      entry.priority > best.priority ||
      (entry.priority === best.priority && entry.seq > best.seq)
    ) {
      best = entry;
    }
  }
  return best;
}

/**
 * Registers a layered Back-button action (higher priority runs first).
 * Only active while `enabled === true`.
 */
export function useBackHandler(
  enabled: boolean,
  handler: () => void,
  priority = 50
): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    if (!enabled) return;

    const id = nextId++;
    const seq = nextSeq++;
    handlers.set(id, {
      id,
      priority,
      seq,
      handler: () => handlerRef.current(),
    });
    ensureBackGuard();

    return () => {
      handlers.delete(id);
    };
  }, [enabled, priority]);
}

/**
 * Attaches the global `popstate` + user-activation guard once at the app root.
 * When no sub-screen or modal is active, invokes `onRequestExit` to prompt confirmation.
 */
export function useRootBackController(onRequestExit: () => void): void {
  const onRequestExitRef = useRef(onRequestExit);
  onRequestExitRef.current = onRequestExit;

  useEffect(() => {
    rootHandlerCallback = () => onRequestExitRef.current();
    ensureBackGuard();

    if (controllerAttached || typeof window === 'undefined') {
      return;
    }
    controllerAttached = true;

    const handleUserGesture = () => {
      if (!exitPermitted && !hasGuardState()) {
        ensureBackGuard();
      }
    };

    const handlePopState = () => {
      if (exitPermitted) {
        return;
      }

      const top = pickTopHandler();
      // Keep the browser/PWA inside the app until explicit exit confirmation
      ensureBackGuard();

      if (top) {
        top.handler();
      } else {
        rootHandlerCallback?.();
      }
    };

    window.addEventListener('pointerdown', handleUserGesture, { capture: true, passive: true });
    window.addEventListener('keydown', handleUserGesture, { capture: true, passive: true });
    window.addEventListener('popstate', handlePopState);

    return () => {
      controllerAttached = false;
      rootHandlerCallback = null;
      window.removeEventListener('pointerdown', handleUserGesture, true);
      window.removeEventListener('keydown', handleUserGesture, true);
      window.removeEventListener('popstate', handlePopState);
    };
  }, []);
}

export function cancelAppExit(): void {
  exitPermitted = false;
  ensureBackGuard();
}

export function performAppExit(onStillOpen?: () => void): void {
  if (typeof window === 'undefined') return;
  exitPermitted = true;

  try {
    window.close();
  } catch {
    // Ignore window.close restrictions
  }

  try {
    if (hasGuardState()) {
      window.history.back();
      window.setTimeout(() => {
        try {
          window.close();
        } catch {
          // Ignore
        }
        try {
          window.history.back();
        } catch {
          // Ignore
        }
      }, 90);
    } else {
      window.history.back();
    }
  } catch {
    // Ignore history navigation errors
  }

  if (onStillOpen) {
    window.setTimeout(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        onStillOpen();
      }
    }, 360);
  }
}
