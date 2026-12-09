import { auth } from '../firebase';
import type {
  DigitalWalletProvider,
  ExpensePaymentMethod,
  FbrEnvironment,
  OrderType,
  PaymentMethod,
  PaymentSplit,
  Sale,
  SaleItem,
} from '../types';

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

export class ApiHttpError extends Error {
  public readonly status: number;
  public readonly code?: string;
  public readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    message: string,
    code?: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'ApiHttpError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface ApiFetchOptions extends RequestInit {
  requireAuth?: boolean;
  timeoutMs?: number;
}

/**
 * Shared frontend-to-backend fetch helper.
 * Automatically attaches the signed-in user's Firebase ID Token as a Bearer header
 * and enforces optional AbortController timeout.
 */
export async function apiFetch<T>(path: string, options: ApiFetchOptions = {}): Promise<T> {
  if (!path.startsWith('/api/')) {
    throw new Error('Invalid API path. Backend requests must start with /api/.');
  }

  const { requireAuth = true, timeoutMs, headers: customHeaders, body, signal, ...rest } = options;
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

  let timeoutController: AbortController | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let effectiveSignal = signal;

  if (timeoutMs && timeoutMs > 0) {
    timeoutController = new AbortController();
    if (signal) {
      if (signal.aborted) {
        timeoutController.abort();
      } else {
        signal.addEventListener('abort', () => timeoutController?.abort(), { once: true });
      }
    }
    effectiveSignal = timeoutController.signal;
    timerId = setTimeout(() => {
      timeoutController?.abort();
    }, timeoutMs);
  }

  let response: Response;
  try {
    response = await fetch(path, {
      ...rest,
      headers,
      body,
      signal: effectiveSignal,
    });
  } catch (err) {
    if (timeoutController?.signal.aborted) {
      const timeoutErr = new Error('Server request timed out.');
      timeoutErr.name = 'TimeoutError';
      throw timeoutErr;
    }
    throw err;
  } finally {
    if (timerId !== null) {
      clearTimeout(timerId);
    }
  }

  let payload: unknown = null;
  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    payload = await response.json().catch(() => null);
  }

  if (!response.ok) {
    const record =
      payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : null;
    const errMsg =
      record && typeof record.error === 'string'
        ? record.error
        : `Server request failed (${response.status}).`;
    const code = record && typeof record.code === 'string' ? record.code : undefined;
    const details =
      record && record.details && typeof record.details === 'object'
        ? (record.details as Record<string, unknown>)
        : undefined;
    throw new ApiHttpError(response.status, errMsg, code, details);
  }

  return payload as T;
}

export interface SaleCompleteRequestPayload {
  storeId: string;
  clientSaleId: string;
  invoiceNumber: string;
  dateKey: string;
  items: SaleItem[];
  expectedTableId?: string;
  tableFallbackItems?: SaleItem[];
  skipTableCheck?: boolean;
  markTableKotsServed?: boolean;
  createTakeawayDeliveryKot?: boolean;
  preferredTokenNumber?: number;
  discount?: number;
  taxRate?: number;
  serviceChargeRate?: number;
  deliveryFee?: number;
  paymentMethod: PaymentMethod;
  paymentSplit?: PaymentSplit;
  amountTendered?: number;
  creditPaidAmount?: number;
  creditInitialMethod?: ExpensePaymentMethod;
  orderType: OrderType;
  tableNumber?: string;
  customerId?: string;
  customerName?: string;
  customerPhone?: string;
  customerAddress?: string;
  saveCustomer?: boolean;
  employeeId?: string;
  employeeName?: string;
  settledBy?: 'counter' | 'waiter_mobile';
  fbrEnabled?: boolean;
  fbrEnvironment?: FbrEnvironment;
  digitalProvider?: DigitalWalletProvider;
  digitalTxnRef?: string;
  digitalPaymentStatus?: 'pending' | 'paid' | 'failed';
  digitalPayerMobile?: string;
  digitalPaidAt?: string;
  syncSource?: 'server' | 'offline_outbox';
}

export interface SaleCompleteResponse {
  ok: boolean;
  idempotentReplay: boolean;
  sale: Omit<Sale, 'createdAt' | 'updatedAt'> & {
    createdAt?: unknown;
    updatedAt?: unknown;
  };
}

export function completeSaleOnServer(
  payload: SaleCompleteRequestPayload,
  options?: { timeoutMs?: number }
): Promise<SaleCompleteResponse> {
  return apiFetch<SaleCompleteResponse>('/api/sales/complete', {
    method: 'POST',
    body: JSON.stringify(payload),
    timeoutMs: options?.timeoutMs ?? 6000,
  });
}

export function fetchApiHealth(): Promise<ApiHealthResponse> {
  return apiFetch<ApiHealthResponse>('/api/health', { requireAuth: false });
}

export function fetchVerifiedSessionUser(): Promise<ApiMeResponse> {
  return apiFetch<ApiMeResponse>('/api/me', { requireAuth: true });
}
