import { auth } from '../firebase';

export interface ApiHealthResponse {
  ok: boolean;
  service: string;
  mode: 'cloud' | 'lan';
  authConfigured: boolean;
  serverTime: string;
}

export interface ApiMeResponse {
  ok: boolean;
  user: {
    uid: string;
    email: string | null;
    emailVerified: boolean;
    name: string | null;
    signInProvider: string | null;
  };
  serverTime: string;
}

export interface ApiFetchOptions extends RequestInit {
  requireAuth?: boolean;
}

/**
 * Shared frontend-to-backend fetch helper.
 * Automatically attaches the signed-in user's Firebase ID Token as a Bearer header.
 */
export async function apiFetch<T>(path: string, options: ApiFetchOptions = {}): Promise<T> {
  if (!path.startsWith('/api/')) {
    throw new Error('Invalid API path. Backend requests must start with /api/.');
  }

  const { requireAuth = true, headers: customHeaders, body, ...rest } = options;
  const headers = new Headers(customHeaders);

  if (body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const currentUser = auth.currentUser;
  if (requireAuth) {
    if (!currentUser) {
      throw new Error('Please sign in before calling protected backend APIs.');
    }
    const idToken = await currentUser.getIdToken();
    headers.set('Authorization', `Bearer ${idToken}`);
  } else if (currentUser) {
    const idToken = await currentUser.getIdToken();
    headers.set('Authorization', `Bearer ${idToken}`);
  }

  const response = await fetch(path, {
    ...rest,
    headers,
    body,
  });

  let payload: unknown = null;
  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    payload = await response.json().catch(() => null);
  }

  if (!response.ok) {
    const errMsg =
      payload &&
      typeof payload === 'object' &&
      'error' in payload &&
      typeof (payload as { error?: unknown }).error === 'string'
        ? (payload as { error: string }).error
        : `Server request failed (${response.status}).`;
    throw new Error(errMsg);
  }

  return payload as T;
}

export function fetchApiHealth(): Promise<ApiHealthResponse> {
  return apiFetch<ApiHealthResponse>('/api/health', { requireAuth: false });
}

export function fetchVerifiedSessionUser(): Promise<ApiMeResponse> {
  return apiFetch<ApiMeResponse>('/api/me', { requireAuth: true });
}
