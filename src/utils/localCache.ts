import type { Timestamp } from 'firebase/firestore';

const CACHE_PREFIX = 'bf_warm_v1_';

interface SerializedTimestamp {
  __bfTs: number;
}

function isFirestoreTimestampLike(value: unknown): value is { toMillis: () => number } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'toMillis' in value &&
    typeof (value as { toMillis?: unknown }).toMillis === 'function'
  );
}

function isSerializedTimestamp(value: unknown): value is SerializedTimestamp {
  return (
    typeof value === 'object' &&
    value !== null &&
    '__bfTs' in value &&
    typeof (value as SerializedTimestamp).__bfTs === 'number'
  );
}

function makeCachedTimestamp(ms: number): Timestamp {
  const date = new Date(ms);
  return {
    seconds: Math.floor(ms / 1000),
    nanoseconds: (ms % 1000) * 1_000_000,
    toDate: () => date,
    toMillis: () => ms,
    isEqual: (other: Timestamp) =>
      typeof other?.toMillis === 'function' ? other.toMillis() === ms : false,
    toJSON: () => ({ seconds: Math.floor(ms / 1000), nanoseconds: (ms % 1000) * 1_000_000 }),
    valueOf: () => String(ms),
  } as unknown as Timestamp;
}

function serializeForCache(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (isFirestoreTimestampLike(value)) {
    try {
      return { __bfTs: value.toMillis() } satisfies SerializedTimestamp;
    } catch {
      return null;
    }
  }
  if (Array.isArray(value)) {
    return value.map(serializeForCache);
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      // Skip oversized inline base64 logos > 45KB in warm localStorage cache so quota stays healthy
      if (k === 'logoDataUrl' && typeof v === 'string' && v.length > 45_000) {
        out[k] = '';
        continue;
      }
      out[k] = serializeForCache(v);
    }
    return out;
  }
  return value;
}

function hydrateFromCache(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (isSerializedTimestamp(value)) {
    return makeCachedTimestamp(value.__bfTs);
  }
  if (Array.isArray(value)) {
    return value.map(hydrateFromCache);
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = hydrateFromCache(v);
    }
    return out;
  }
  return value;
}

export function readWarmCache<T>(key: string): T | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(`${CACHE_PREFIX}${key}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    return hydrateFromCache(parsed) as T;
  } catch {
    return null;
  }
}

export function writeWarmCache(key: string, data: unknown): void {
  if (typeof window === 'undefined') return;
  try {
    const serialized = JSON.stringify(serializeForCache(data));
    // Guard against storing huge payloads (> 1.5 MB) in synchronous localStorage
    if (serialized.length > 1_500_000) return;
    window.localStorage.setItem(`${CACHE_PREFIX}${key}`, serialized);
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

export function clearUserWarmCache(uid?: string): void {
  if (typeof window === 'undefined') return;
  try {
    const targetPrefix = uid ? `${CACHE_PREFIX}${uid}_` : CACHE_PREFIX;
    const keysToRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith(targetPrefix)) {
        keysToRemove.push(k);
      }
    }
    keysToRemove.forEach((k) => window.localStorage.removeItem(k));
  } catch {
    // Ignore cleanup errors
  }
}
