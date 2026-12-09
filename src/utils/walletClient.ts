import { auth } from '../firebase';
import type {
  DigitalPaymentStatus,
  DigitalWalletProvider,
  StoreConfig,
  WalletEnvironment,
  WalletGatewayMode,
} from '../types';

export type WalletGatewayProvider = 'jazzcash' | 'easypaisa';

export interface WalletTestConnectionResponse {
  ok: boolean;
  environment?: WalletEnvironment;
  mode?: WalletGatewayMode;
  message?: string;
  error?: string;
}

export interface WalletInitiateResponse {
  ok: boolean;
  provider: WalletGatewayProvider;
  environment: WalletEnvironment;
  mode: WalletGatewayMode;
  txnRef: string;
  status: DigitalPaymentStatus;
  qrData: string;
  tillOrStoreId: string;
  accountNumber: string;
  payerMobile?: string;
  paidAt?: string;
  saleId?: string;
  message?: string;
  error?: string;
}

export interface WalletVerifyResponse {
  ok: boolean;
  idempotent?: boolean;
  provider: WalletGatewayProvider;
  environment: WalletEnvironment;
  mode: WalletGatewayMode;
  txnRef: string;
  status: DigitalPaymentStatus;
  payerMobile?: string;
  paidAt?: string;
  saleId?: string;
  message?: string;
  error?: string;
}

export function getStoreWalletEnvironment(store: StoreConfig): WalletEnvironment {
  return store.walletEnvironment === 'production' ? 'production' : 'sandbox';
}

export function getEnabledWalletProviders(store: StoreConfig): WalletGatewayProvider[] {
  if (!store.walletEnabled) return [];
  const list: WalletGatewayProvider[] = [];
  if (store.jazzcashEnabled && (store.jazzcashTillId?.trim() || store.jazzcashAccountNumber?.trim())) {
    list.push('jazzcash');
  }
  if (store.easypaisaEnabled && (store.easypaisaStoreId?.trim() || store.easypaisaAccountNumber?.trim())) {
    list.push('easypaisa');
  }
  return list;
}

export function isStoreWalletReady(store: StoreConfig): boolean {
  return getEnabledWalletProviders(store).length > 0;
}

export function formatDigitalProviderName(provider?: DigitalWalletProvider): string {
  if (provider === 'jazzcash') return 'JazzCash';
  if (provider === 'easypaisa') return 'Easypaisa';
  return 'Bank / QR';
}

async function getBearerHeaders(): Promise<HeadersInit> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Sign in required before calling digital wallet backend API.');
  }
  const token = await user.getIdToken();
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  };
}

export async function testWalletConnection(params: {
  storeId: string;
  environment: WalletEnvironment;
  jazzcashEnabled: boolean;
  jazzcashTillId: string;
  jazzcashAccountNumber: string;
  easypaisaEnabled: boolean;
  easypaisaStoreId: string;
  easypaisaAccountNumber: string;
}): Promise<WalletTestConnectionResponse> {
  const headers = await getBearerHeaders();
  const res = await fetch('/api/payments/test-connection', {
    method: 'POST',
    headers,
    body: JSON.stringify(params),
  });
  return (await res.json()) as WalletTestConnectionResponse;
}

export async function initiateDigitalPayment(params: {
  store: StoreConfig;
  provider: WalletGatewayProvider;
  amount: number;
  payerMobile?: string;
  invoiceHint?: string;
  saleId?: string;
}): Promise<WalletInitiateResponse> {
  const headers = await getBearerHeaders();
  const environment = getStoreWalletEnvironment(params.store);
  const tillOrStoreId =
    params.provider === 'jazzcash'
      ? (params.store.jazzcashTillId ?? '').trim()
      : (params.store.easypaisaStoreId ?? '').trim();
  const accountNumber =
    params.provider === 'jazzcash'
      ? (params.store.jazzcashAccountNumber ?? '').trim()
      : (params.store.easypaisaAccountNumber ?? '').trim();

  const res = await fetch('/api/payments/initiate', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      provider: params.provider,
      environment,
      storeId: params.store.id,
      storeName: params.store.name,
      amount: params.amount,
      currency: params.store.currency || 'PKR',
      tillOrStoreId,
      accountNumber,
      payerMobile: (params.payerMobile ?? '').trim(),
      invoiceHint: params.invoiceHint ?? '',
      ...(params.saleId ? { saleId: params.saleId } : {}),
    }),
  });
  return (await res.json()) as WalletInitiateResponse;
}

export async function verifyDigitalPayment(params: {
  store: StoreConfig;
  provider: WalletGatewayProvider;
  txnRef: string;
  action: 'check' | 'simulate_paid' | 'simulate_failed' | 'confirm_manual';
  payerMobile?: string;
  amount?: number;
}): Promise<WalletVerifyResponse> {
  const headers = await getBearerHeaders();
  const res = await fetch('/api/payments/verify', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      storeId: params.store.id,
      provider: params.provider,
      environment: getStoreWalletEnvironment(params.store),
      txnRef: params.txnRef,
      action: params.action,
      payerMobile: (params.payerMobile ?? '').trim(),
      amount: params.amount ?? 0,
    }),
  });
  return (await res.json()) as WalletVerifyResponse;
}
