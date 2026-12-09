import crypto from 'node:crypto';
import {
  FieldValue,
  type DocumentReference,
  type DocumentSnapshot,
  type Firestore,
} from 'firebase-admin/firestore';
import { getAdminDb } from './firebaseAdmin.ts';

export type WalletProvider = 'jazzcash' | 'easypaisa';
export type WalletEnvironment = 'sandbox' | 'production';
export type WalletPaymentStatus = 'pending' | 'paid' | 'failed';
export type WalletGatewayMode = 'sandbox_simulated' | 'merchant_qr_manual' | 'live_gateway';
export type WalletVerifyAction = 'check' | 'simulate_paid' | 'simulate_failed' | 'confirm_manual';

export interface WalletReadinessResult {
  provider: WalletProvider;
  environment: WalletEnvironment;
  configuredCredentials: boolean;
  configuredUrl: boolean;
  endpointHost?: string;
  urlError?: string;
}

export interface WalletInitiateInput {
  provider: WalletProvider;
  environment: WalletEnvironment;
  storeId: string;
  storeName: string;
  amount: number;
  currency: string;
  tillOrStoreId?: string;
  accountNumber?: string;
  payerMobile?: string;
  invoiceHint?: string;
  saleId?: string;
  createdByUid?: string;
}

export interface WalletInitiateResult {
  ok: boolean;
  httpStatus?: number;
  provider: WalletProvider;
  environment: WalletEnvironment;
  mode: WalletGatewayMode;
  txnRef: string;
  status: WalletPaymentStatus;
  qrData: string;
  tillOrStoreId: string;
  accountNumber: string;
  payerMobile?: string;
  paidAt?: string;
  saleId?: string;
  message?: string;
  error?: string;
}

export interface WalletVerifyInput {
  storeId: string;
  provider: WalletProvider;
  environment: WalletEnvironment;
  txnRef: string;
  action: WalletVerifyAction;
  payerMobile?: string;
  amount?: number;
}

export interface WalletVerifyResult {
  ok: boolean;
  httpStatus?: number;
  idempotent?: boolean;
  provider: WalletProvider;
  environment: WalletEnvironment;
  mode: WalletGatewayMode;
  txnRef: string;
  status: WalletPaymentStatus;
  payerMobile?: string;
  paidAt?: string;
  saleId?: string;
  message?: string;
  error?: string;
}

export interface WalletCallbackResult {
  httpStatus: number;
  ok: boolean;
  idempotent?: boolean;
  txnRef?: string;
  status?: WalletPaymentStatus;
  saleId?: string;
  error?: string;
}

const DEFAULT_ALLOWED_WALLET_HOSTS = [
  'sandbox.jazzcash.com.pk',
  'payments.jazzcash.com.pk',
  'onlinepayments.jazzcash.com.pk',
  'easypaystg.easypaisa.com.pk',
  'easypay.easypaisa.com.pk',
];

function isPermissionDeniedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { code?: unknown; message?: unknown };
  if (rec.code === 7 || rec.code === 'PERMISSION_DENIED' || rec.code === 'permission-denied') {
    return true;
  }
  return typeof rec.message === 'string' && /PERMISSION_DENIED/i.test(rec.message);
}

function isPrivateOrBlockedHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  if (host === '::1' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) {
    return true;
  }
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4Match) return false;
  const [, aStr, bStr] = ipv4Match;
  const a = Number(aStr);
  const b = Number(bStr);
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

export function validateSafeWalletEndpoint(rawUrl: string): {
  ok: boolean;
  url?: string;
  host?: string;
  error?: string;
} {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: 'Wallet gateway endpoint URL in server .env is malformed.' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Wallet gateway endpoint must use HTTPS.' };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Wallet gateway endpoint must not embed credentials.' };
  }

  const host = parsed.hostname.toLowerCase();
  if (isPrivateOrBlockedHostname(host)) {
    return { ok: false, error: 'Wallet gateway endpoint cannot point to private or local hosts.' };
  }

  const extraHosts = (process.env.WALLET_ALLOWED_HOSTS || '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  const allowedHosts = new Set([...DEFAULT_ALLOWED_WALLET_HOSTS, ...extraHosts]);

  const isAllowed = Array.from(allowedHosts).some(
    (allowed) => host === allowed || host.endsWith(`.${allowed}`)
  );
  if (!isAllowed) {
    return {
      ok: false,
      error: `Wallet gateway host "${host}" is not in the allowlist. Add approved hosts via WALLET_ALLOWED_HOSTS if required.`,
    };
  }

  return { ok: true, url: parsed.toString(), host };
}

function getProviderEnvConfig(provider: WalletProvider, environment: WalletEnvironment): {
  merchantOrStoreId: string;
  accountOrPassword: string;
  hmacSecret: string;
  rawUrl: string;
} {
  if (provider === 'jazzcash') {
    return {
      merchantOrStoreId: (process.env.JAZZCASH_MERCHANT_ID || '').trim(),
      accountOrPassword: (process.env.JAZZCASH_PASSWORD || '').trim(),
      hmacSecret: (process.env.JAZZCASH_INTEGRITY_SALT || '').trim(),
      rawUrl:
        environment === 'production'
          ? (process.env.JAZZCASH_PROD_URL || '').trim()
          : (process.env.JAZZCASH_SANDBOX_URL || '').trim(),
    };
  }
  return {
    merchantOrStoreId: (process.env.EASYPAISA_STORE_ID || '').trim(),
    accountOrPassword: (process.env.EASYPAISA_ACCOUNT_NUM || '').trim(),
    hmacSecret: (process.env.EASYPAISA_HASH_KEY || '').trim(),
    rawUrl:
      environment === 'production'
        ? (process.env.EASYPAISA_PROD_URL || '').trim()
        : (process.env.EASYPAISA_SANDBOX_URL || '').trim(),
  };
}

export function getWalletServerReadiness(
  provider: WalletProvider,
  environment: WalletEnvironment
): WalletReadinessResult {
  const cfg = getProviderEnvConfig(provider, environment);
  const configuredCredentials = Boolean(
    cfg.merchantOrStoreId && cfg.accountOrPassword && cfg.hmacSecret
  );

  if (!cfg.rawUrl) {
    return {
      provider,
      environment,
      configuredCredentials,
      configuredUrl: false,
    };
  }

  const check = validateSafeWalletEndpoint(cfg.rawUrl);
  if (!check.ok) {
    return {
      provider,
      environment,
      configuredCredentials,
      configuredUrl: false,
      urlError: check.error,
    };
  }

  return {
    provider,
    environment,
    configuredCredentials,
    configuredUrl: true,
    endpointHost: check.host,
  };
}

export function buildWalletSecureHash(
  fields: Record<string, string | number | boolean | null | undefined>,
  secret: string
): string {
  const sortedKeys = Object.keys(fields)
    .filter((k) => {
      const lower = k.toLowerCase();
      if (
        lower === 'pp_securehash' ||
        lower === 'securehash' ||
        lower === 'signature' ||
        lower === 'hmac'
      ) {
        return false;
      }
      const val = fields[k];
      return val !== undefined && val !== null && String(val).trim() !== '';
    })
    .sort((a, b) => a.localeCompare(b));

  const canonical = [secret, ...sortedKeys.map((k) => String(fields[k]).trim())].join('&');
  return crypto.createHmac('sha256', secret).update(canonical, 'utf8').digest('hex').toUpperCase();
}

export function verifyWalletSignature(
  fields: Record<string, unknown>,
  receivedSignature: string,
  secret: string
): boolean {
  const cleanSecret = secret.trim();
  const cleanSig = receivedSignature.trim().toUpperCase();
  if (!cleanSecret || !cleanSig || !/^[0-9A-F]{64}$/.test(cleanSig)) {
    return false;
  }

  const normalized: Record<string, string> = {};
  for (const [k, v] of Object.entries(fields)) {
    if (
      typeof v === 'string' ||
      typeof v === 'number' ||
      typeof v === 'boolean'
    ) {
      normalized[k] = String(v);
    }
  }

  const expected = buildWalletSecureHash(normalized, cleanSecret);
  const expectedBuf = Buffer.from(expected, 'utf8');
  const receivedBuf = Buffer.from(cleanSig, 'utf8');
  if (expectedBuf.length !== receivedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, receivedBuf);
}

function formatCompactNow(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${String(date.getFullYear()).slice(-2)}${pad(date.getMonth() + 1)}${pad(
    date.getDate()
  )}${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function generateTxnRef(provider: WalletProvider): string {
  const prefix = provider === 'jazzcash' ? 'JC' : 'EP';
  const rand = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `${prefix}-${formatCompactNow()}-${rand}`;
}

function buildMerchantQrPayload(params: {
  provider: WalletProvider;
  environment: WalletEnvironment;
  txnRef: string;
  storeName: string;
  tillOrStoreId: string;
  accountNumber: string;
  amount: number;
  currency: string;
}): string {
  const query = new URLSearchParams({
    provider: params.provider,
    env: params.environment,
    ref: params.txnRef,
    till: params.tillOrStoreId || 'COUNTER',
    acc: params.accountNumber || '',
    amount: params.amount.toFixed(2),
    cur: params.currency || 'PKR',
    merchant: params.storeName.slice(0, 40),
  });
  return `bazaarflow-pay://${params.provider}?${query.toString()}`;
}

function parseCallbackAmountPkr(payload: Record<string, unknown>): {
  valid: boolean;
  amountPkr?: number;
  rawLabel: string;
} {
  if (
    payload.pp_Amount !== undefined &&
    payload.pp_Amount !== null &&
    String(payload.pp_Amount).trim() !== ''
  ) {
    const rawStr = String(payload.pp_Amount).trim();
    const paisa = Number(rawStr);
    if (!Number.isFinite(paisa) || paisa <= 0) {
      return { valid: false, rawLabel: rawStr };
    }
    return {
      valid: true,
      amountPkr: Number((paisa / 100).toFixed(2)),
      rawLabel: `${rawStr} paisa`,
    };
  }

  const rawPkr = payload.transactionAmount ?? payload.amount;
  if (rawPkr !== undefined && rawPkr !== null && String(rawPkr).trim() !== '') {
    const rawStr = String(rawPkr).trim();
    const pkr = Number(rawStr);
    if (!Number.isFinite(pkr) || pkr <= 0) {
      return { valid: false, rawLabel: rawStr };
    }
    return {
      valid: true,
      amountPkr: Number(pkr.toFixed(2)),
      rawLabel: `${rawStr} PKR`,
    };
  }

  return { valid: false, rawLabel: 'missing' };
}

async function persistWalletSessionToFirestore(params: {
  db: Firestore;
  txnRef: string;
  provider: WalletProvider;
  environment: WalletEnvironment;
  mode: WalletGatewayMode;
  storeId: string;
  storeName: string;
  saleId?: string;
  amount: number;
  currency: string;
  tillOrStoreId: string;
  accountNumber: string;
  payerMobile?: string;
  invoiceHint?: string;
  status: WalletPaymentStatus;
  qrData: string;
  createdByUid?: string;
  paidAt?: string;
}): Promise<void> {
  const { db } = params;
  const storeRef = db.collection('stores').doc(params.storeId);
  const txnDocRef = storeRef.collection('walletTransactions').doc(params.txnRef);
  const indexDocRef = db.collection('walletTxnIndex').doc(params.txnRef);
  const saleRef = params.saleId ? storeRef.collection('sales').doc(params.saleId) : null;

  await db.runTransaction(async (tx) => {
    let saleSnap: DocumentSnapshot | null = null;
    if (saleRef && params.status === 'paid') {
      saleSnap = await tx.get(saleRef);
    }

    const txnRecord: Record<string, unknown> = {
      txnRef: params.txnRef,
      provider: params.provider,
      environment: params.environment,
      mode: params.mode,
      storeId: params.storeId,
      storeName: params.storeName.slice(0, 80),
      ...(params.saleId ? { saleId: params.saleId } : {}),
      amount: Number(params.amount.toFixed(2)),
      currency: (params.currency || 'PKR').slice(0, 10),
      tillOrStoreId: params.tillOrStoreId.slice(0, 40),
      accountNumber: params.accountNumber.slice(0, 32),
      ...(params.payerMobile ? { payerMobile: params.payerMobile.slice(0, 24) } : {}),
      ...(params.invoiceHint ? { invoiceHint: params.invoiceHint.slice(0, 40) } : {}),
      status: params.status,
      qrData: params.qrData.slice(0, 512),
      ...(params.createdByUid ? { createdByUid: params.createdByUid } : {}),
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      ...(params.paidAt ? { paidAt: params.paidAt } : {}),
    };

    const indexRecord: Record<string, unknown> = {
      txnRef: params.txnRef,
      storeId: params.storeId,
      provider: params.provider,
      environment: params.environment,
      createdAt: FieldValue.serverTimestamp(),
    };

    tx.set(txnDocRef, txnRecord);
    tx.set(indexDocRef, indexRecord);

    if (saleRef && saleSnap?.exists && params.status === 'paid') {
      tx.update(saleRef, {
        digitalProvider: params.provider,
        digitalTxnRef: params.txnRef,
        digitalPaymentStatus: 'paid',
        ...(params.paidAt ? { digitalPaidAt: params.paidAt } : {}),
        ...(params.payerMobile ? { digitalPayerMobile: params.payerMobile.slice(0, 24) } : {}),
        updatedAt: FieldValue.serverTimestamp(),
      });
    }
  });
}

export async function initiateWalletPayment(
  input: WalletInitiateInput,
  dbOverride?: Firestore
): Promise<WalletInitiateResult> {
  const txnRef = generateTxnRef(input.provider);
  const tillOrStoreId = (input.tillOrStoreId || '').trim().slice(0, 40);
  const accountNumber = (input.accountNumber || '').trim().slice(0, 32);
  const payerMobile = (input.payerMobile || '').trim().slice(0, 24);
  const cfg = getProviderEnvConfig(input.provider, input.environment);
  const urlCheck = cfg.rawUrl ? validateSafeWalletEndpoint(cfg.rawUrl) : null;

  if (cfg.rawUrl && urlCheck && !urlCheck.ok) {
    return {
      ok: false,
      httpStatus: 400,
      provider: input.provider,
      environment: input.environment,
      mode: 'live_gateway',
      txnRef,
      status: 'failed',
      qrData: '',
      tillOrStoreId,
      accountNumber,
      error: urlCheck.error,
    };
  }

  let db: Firestore;
  try {
    db = dbOverride ?? getAdminDb();
  } catch {
    return {
      ok: false,
      httpStatus: 503,
      provider: input.provider,
      environment: input.environment,
      mode: input.environment === 'sandbox' ? 'sandbox_simulated' : 'merchant_qr_manual',
      txnRef,
      status: 'failed',
      qrData: '',
      tillOrStoreId,
      accountNumber,
      error: 'Server database is temporarily unavailable.',
    };
  }

  const fallbackQr = buildMerchantQrPayload({
    provider: input.provider,
    environment: input.environment,
    txnRef,
    storeName: input.storeName,
    tillOrStoreId: tillOrStoreId || cfg.merchantOrStoreId,
    accountNumber: accountNumber || cfg.accountOrPassword,
    amount: input.amount,
    currency: input.currency,
  });

  // Live gateway push when HTTPS endpoint + merchant API credentials are configured in .env
  if (urlCheck?.ok && urlCheck.url && cfg.merchantOrStoreId && cfg.accountOrPassword && cfg.hmacSecret) {
    const amountPaisa = Math.round(input.amount * 100);
    const basePayload: Record<string, string | number> =
      input.provider === 'jazzcash'
        ? {
            pp_Version: '1.1',
            pp_TxnType: payerMobile ? 'MWALLET' : 'QR',
            pp_Language: 'EN',
            pp_MerchantID: cfg.merchantOrStoreId,
            pp_Password: cfg.accountOrPassword,
            pp_TxnRefNo: txnRef,
            pp_Amount: String(amountPaisa),
            pp_TxnCurrency: input.currency || 'PKR',
            pp_TxnDateTime: formatCompactNow(),
            pp_BillReference: input.invoiceHint || txnRef,
            pp_Description: `${input.storeName} POS Bill`,
            ...(payerMobile ? { pp_MobileNumber: payerMobile } : {}),
          }
        : {
            storeId: cfg.merchantOrStoreId,
            accountNum: cfg.accountOrPassword,
            orderRefNum: txnRef,
            transactionAmount: input.amount.toFixed(2),
            transactionType: payerMobile ? 'MA' : 'QR',
            ...(payerMobile ? { mobileAccountNo: payerMobile } : {}),
          };

    const secureHash = buildWalletSecureHash(basePayload, cfg.hmacSecret);
    const signedPayload =
      input.provider === 'jazzcash'
        ? { ...basePayload, pp_SecureHash: secureHash }
        : { ...basePayload, secureHash };

    try {
      const resp = await fetch(urlCheck.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(signedPayload),
        signal: AbortSignal.timeout(10000),
      });
      const text = await resp.text();
      let parsed: Record<string, unknown> = {};
      try {
        parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      } catch {
        parsed = {};
      }

      if (!resp.ok) {
        return {
          ok: false,
          httpStatus: 502,
          provider: input.provider,
          environment: input.environment,
          mode: 'live_gateway',
          txnRef,
          status: 'failed',
          qrData: fallbackQr,
          tillOrStoreId: tillOrStoreId || cfg.merchantOrStoreId,
          accountNumber,
          error:
            typeof parsed.pp_ResponseMessage === 'string'
              ? parsed.pp_ResponseMessage
              : typeof parsed.responseDesc === 'string'
              ? parsed.responseDesc
              : `Gateway returned HTTP ${resp.status}.`,
        };
      }

      const remoteQr =
        typeof parsed.qrString === 'string' && parsed.qrString
          ? parsed.qrString
          : typeof parsed.pp_QRString === 'string' && parsed.pp_QRString
          ? parsed.pp_QRString
          : fallbackQr;
      const immediatePaid =
        parsed.pp_ResponseCode === '000' ||
        parsed.responseCode === '0000' ||
        parsed.status === 'paid';
      const paidAt = immediatePaid ? new Date().toISOString() : undefined;
      const status: WalletPaymentStatus = immediatePaid ? 'paid' : 'pending';
      const resolvedTillId = tillOrStoreId || cfg.merchantOrStoreId;

      await persistWalletSessionToFirestore({
        db,
        txnRef,
        provider: input.provider,
        environment: input.environment,
        mode: 'live_gateway',
        storeId: input.storeId,
        storeName: input.storeName,
        saleId: input.saleId,
        amount: input.amount,
        currency: input.currency,
        tillOrStoreId: resolvedTillId,
        accountNumber,
        payerMobile: payerMobile || undefined,
        invoiceHint: input.invoiceHint || undefined,
        status,
        qrData: remoteQr,
        createdByUid: input.createdByUid,
        paidAt,
      });

      return {
        ok: true,
        httpStatus: 200,
        provider: input.provider,
        environment: input.environment,
        mode: 'live_gateway',
        txnRef,
        status,
        qrData: remoteQr,
        tillOrStoreId: resolvedTillId,
        accountNumber,
        payerMobile: payerMobile || undefined,
        paidAt,
        ...(input.saleId ? { saleId: input.saleId } : {}),
        message: immediatePaid
          ? 'Payment confirmed by wallet gateway.'
          : 'Payment request sent to gateway. Waiting for customer approval.',
      };
    } catch (err) {
      if (isPermissionDeniedError(err)) {
        return {
          ok: false,
          httpStatus: 503,
          provider: input.provider,
          environment: input.environment,
          mode: 'live_gateway',
          txnRef,
          status: 'failed',
          qrData: fallbackQr,
          tillOrStoreId: tillOrStoreId || cfg.merchantOrStoreId,
          accountNumber,
          error: 'Server database write authorization is missing IAM access (roles/datastore.user).',
        };
      }
      return {
        ok: false,
        httpStatus: 502,
        provider: input.provider,
        environment: input.environment,
        mode: 'live_gateway',
        txnRef,
        status: 'failed',
        qrData: fallbackQr,
        tillOrStoreId: tillOrStoreId || cfg.merchantOrStoreId,
        accountNumber,
        error: err instanceof Error ? err.message : 'Unable to reach wallet gateway API.',
      };
    }
  }

  // Sandbox simulated flow or Production Till/Account QR + manual SMS/App confirmation
  const mode: WalletGatewayMode =
    input.environment === 'sandbox' ? 'sandbox_simulated' : 'merchant_qr_manual';

  try {
    await persistWalletSessionToFirestore({
      db,
      txnRef,
      provider: input.provider,
      environment: input.environment,
      mode,
      storeId: input.storeId,
      storeName: input.storeName,
      saleId: input.saleId,
      amount: input.amount,
      currency: input.currency,
      tillOrStoreId,
      accountNumber,
      payerMobile: payerMobile || undefined,
      invoiceHint: input.invoiceHint || undefined,
      status: 'pending',
      qrData: fallbackQr,
      createdByUid: input.createdByUid,
    });
  } catch (err) {
    return {
      ok: false,
      httpStatus: 503,
      provider: input.provider,
      environment: input.environment,
      mode,
      txnRef,
      status: 'failed',
      qrData: '',
      tillOrStoreId,
      accountNumber,
      error: isPermissionDeniedError(err)
        ? 'Server database write authorization is missing IAM access (roles/datastore.user).'
        : 'Failed to persist wallet transaction in Firestore.',
    };
  }

  return {
    ok: true,
    httpStatus: 200,
    provider: input.provider,
    environment: input.environment,
    mode,
    txnRef,
    status: 'pending',
    qrData: fallbackQr,
    tillOrStoreId,
    accountNumber,
    payerMobile: payerMobile || undefined,
    ...(input.saleId ? { saleId: input.saleId } : {}),
    message:
      mode === 'sandbox_simulated'
        ? 'Sandbox QR & transaction reference generated. Use Simulate Paid to test completion.'
        : 'Counter Till QR ready. Ask customer to pay and confirm SMS/App receipt.',
  };
}

export async function verifyWalletPayment(
  input: WalletVerifyInput,
  dbOverride?: Firestore
): Promise<WalletVerifyResult> {
  const fallbackMode: WalletGatewayMode =
    input.environment === 'sandbox' ? 'sandbox_simulated' : 'merchant_qr_manual';

  let db: Firestore;
  try {
    db = dbOverride ?? getAdminDb();
  } catch {
    return {
      ok: false,
      httpStatus: 503,
      provider: input.provider,
      environment: input.environment,
      mode: fallbackMode,
      txnRef: input.txnRef,
      status: 'pending',
      error: 'Server database is temporarily unavailable.',
    };
  }

  const indexRef = db.collection('walletTxnIndex').doc(input.txnRef);
  const storeRef = db.collection('stores').doc(input.storeId);
  const txnDocRef = storeRef.collection('walletTransactions').doc(input.txnRef);

  try {
    return await db.runTransaction(async (tx) => {
      const [indexSnap, txnSnap] = await Promise.all([tx.get(indexRef), tx.get(txnDocRef)]);
      const indexData = indexSnap.exists
        ? ((indexSnap.data() ?? {}) as Record<string, unknown>)
        : null;
      const txnData = txnSnap.exists
        ? ((txnSnap.data() ?? {}) as Record<string, unknown>)
        : null;

      // Return uniform 403 whether txnRef is missing or belongs to another store (prevents txnRef enumeration)
      if (
        !indexData ||
        indexData.storeId !== input.storeId ||
        !txnData ||
        txnData.storeId !== input.storeId
      ) {
        return {
          ok: false,
          httpStatus: 403,
          provider: input.provider,
          environment: input.environment,
          mode: fallbackMode,
          txnRef: input.txnRef,
          status: 'pending' as const,
          error: 'You are not authorized to access or verify this wallet transaction.',
        };
      }

      const storedMode =
        txnData.mode === 'live_gateway' ||
        txnData.mode === 'merchant_qr_manual' ||
        txnData.mode === 'sandbox_simulated'
          ? txnData.mode
          : fallbackMode;
      const storedStatus: WalletPaymentStatus =
        txnData.status === 'paid' || txnData.status === 'failed' ? txnData.status : 'pending';
      const storedEnv: WalletEnvironment =
        txnData.environment === 'production' ? 'production' : 'sandbox';
      const storedSaleId =
        typeof txnData.saleId === 'string' && txnData.saleId.trim() ? txnData.saleId.trim() : undefined;
      const storedMobile =
        typeof txnData.payerMobile === 'string' && txnData.payerMobile.trim()
          ? txnData.payerMobile.trim()
          : undefined;
      const storedPaidAt =
        typeof txnData.paidAt === 'string' && txnData.paidAt.trim()
          ? txnData.paidAt.trim()
          : undefined;

      if (txnData.provider !== input.provider) {
        return {
          ok: false,
          httpStatus: 400,
          provider: input.provider,
          environment: storedEnv,
          mode: storedMode,
          txnRef: input.txnRef,
          status: storedStatus,
          error: 'Payment provider does not match this transaction reference.',
        };
      }

      // Hard block: NEVER allow simulate_paid / simulate_failed in production mode
      if (
        (input.action === 'simulate_paid' || input.action === 'simulate_failed') &&
        (input.environment !== 'sandbox' || storedEnv !== 'sandbox')
      ) {
        return {
          ok: false,
          httpStatus: 400,
          provider: input.provider,
          environment: storedEnv,
          mode: storedMode,
          txnRef: input.txnRef,
          status: storedStatus,
          error: 'Sandbox simulation actions are not permitted in Production mode.',
        };
      }

      let saleRef: DocumentReference | null = null;
      let saleSnap: DocumentSnapshot | null = null;
      if (
        storedSaleId &&
        (input.action === 'simulate_paid' ||
          input.action === 'confirm_manual' ||
          input.action === 'simulate_failed')
      ) {
        saleRef = storeRef.collection('sales').doc(storedSaleId);
        saleSnap = await tx.get(saleRef);
      }

      if (input.action === 'simulate_paid' || input.action === 'confirm_manual') {
        // Idempotent if already paid
        if (storedStatus === 'paid') {
          return {
            ok: true,
            httpStatus: 200,
            idempotent: true,
            provider: input.provider,
            environment: storedEnv,
            mode: storedMode,
            txnRef: input.txnRef,
            status: 'paid' as const,
            payerMobile: storedMobile,
            paidAt: storedPaidAt,
            ...(storedSaleId ? { saleId: storedSaleId } : {}),
            message: 'Payment already confirmed.',
          };
        }

        const paidAt = new Date().toISOString();
        const payerMobile =
          (input.payerMobile || storedMobile || '').trim().slice(0, 24) || undefined;

        tx.update(txnDocRef, {
          status: 'paid',
          paidAt,
          ...(payerMobile ? { payerMobile } : {}),
          updatedAt: FieldValue.serverTimestamp(),
        });

        if (saleRef && saleSnap?.exists) {
          tx.update(saleRef, {
            digitalProvider: input.provider,
            digitalTxnRef: input.txnRef,
            digitalPaymentStatus: 'paid',
            digitalPaidAt: paidAt,
            ...(payerMobile ? { digitalPayerMobile: payerMobile } : {}),
            updatedAt: FieldValue.serverTimestamp(),
          });
        }

        return {
          ok: true,
          httpStatus: 200,
          idempotent: false,
          provider: input.provider,
          environment: storedEnv,
          mode: storedMode,
          txnRef: input.txnRef,
          status: 'paid' as const,
          payerMobile,
          paidAt,
          ...(storedSaleId ? { saleId: storedSaleId } : {}),
          message:
            input.action === 'simulate_paid'
              ? 'Sandbox wallet payment marked as PAID.'
              : 'Counter SMS / App payment confirmed.',
        };
      }

      if (input.action === 'simulate_failed') {
        if (storedStatus === 'paid') {
          return {
            ok: false,
            httpStatus: 409,
            provider: input.provider,
            environment: storedEnv,
            mode: storedMode,
            txnRef: input.txnRef,
            status: 'paid' as const,
            payerMobile: storedMobile,
            paidAt: storedPaidAt,
            error: 'Cannot mark an already paid transaction as failed.',
          };
        }
        if (storedStatus === 'failed') {
          return {
            ok: true,
            httpStatus: 200,
            idempotent: true,
            provider: input.provider,
            environment: storedEnv,
            mode: storedMode,
            txnRef: input.txnRef,
            status: 'failed' as const,
            ...(storedSaleId ? { saleId: storedSaleId } : {}),
            message: 'Sandbox payment already marked as FAILED.',
          };
        }

        tx.update(txnDocRef, {
          status: 'failed',
          updatedAt: FieldValue.serverTimestamp(),
        });

        if (saleRef && saleSnap?.exists) {
          tx.update(saleRef, {
            digitalProvider: input.provider,
            digitalTxnRef: input.txnRef,
            digitalPaymentStatus: 'failed',
            updatedAt: FieldValue.serverTimestamp(),
          });
        }

        return {
          ok: true,
          httpStatus: 200,
          idempotent: false,
          provider: input.provider,
          environment: storedEnv,
          mode: storedMode,
          txnRef: input.txnRef,
          status: 'failed' as const,
          ...(storedSaleId ? { saleId: storedSaleId } : {}),
          message: 'Sandbox payment marked as FAILED.',
        };
      }

      // action === 'check'
      return {
        ok: true,
        httpStatus: 200,
        provider: input.provider,
        environment: storedEnv,
        mode: storedMode,
        txnRef: input.txnRef,
        status: storedStatus,
        payerMobile: storedMobile,
        paidAt: storedPaidAt,
        ...(storedSaleId ? { saleId: storedSaleId } : {}),
        message:
          storedStatus === 'paid'
            ? 'Payment verified.'
            : storedStatus === 'failed'
            ? 'Payment failed or declined.'
            : 'Still waiting for customer payment confirmation.',
      };
    });
  } catch (err) {
    return {
      ok: false,
      httpStatus: 503,
      provider: input.provider,
      environment: input.environment,
      mode: fallbackMode,
      txnRef: input.txnRef,
      status: 'pending',
      error: isPermissionDeniedError(err)
        ? 'Server database read/write authorization is missing IAM access (roles/datastore.user).'
        : 'Unable to verify wallet transaction right now.',
    };
  }
}

export async function handleWalletCallback(
  params: {
    provider: WalletProvider;
    payload: Record<string, unknown>;
    signatureHeader?: string;
  },
  dbOverride?: Firestore
): Promise<WalletCallbackResult> {
  const secret =
    params.provider === 'jazzcash'
      ? (process.env.JAZZCASH_INTEGRITY_SALT || '').trim()
      : (process.env.EASYPAISA_HASH_KEY || '').trim();

  if (!secret) {
    return {
      httpStatus: 503,
      ok: false,
      error: `Server integrity secret for ${params.provider} is not configured in .env.`,
    };
  }

  const receivedSig = String(
    params.signatureHeader ||
      params.payload.pp_SecureHash ||
      params.payload.secureHash ||
      params.payload.signature ||
      ''
  ).trim();

  if (!verifyWalletSignature(params.payload, receivedSig, secret)) {
    return {
      httpStatus: 401,
      ok: false,
      error: 'Invalid HMAC webhook signature.',
    };
  }

  const txnRef = String(
    params.payload.pp_TxnRefNo || params.payload.orderRefNum || params.payload.txnRef || ''
  )
    .trim()
    .slice(0, 64);

  if (!txnRef) {
    return {
      httpStatus: 400,
      ok: false,
      error: 'Missing transaction reference in callback payload.',
    };
  }

  const paid =
    params.payload.pp_ResponseCode === '000' ||
    params.payload.responseCode === '0000' ||
    params.payload.status === 'paid';
  const nextStatus: WalletPaymentStatus = paid ? 'paid' : 'failed';
  const rawGatewayCode = String(
    params.payload.pp_ResponseCode ||
      params.payload.responseCode ||
      params.payload.status ||
      nextStatus
  )
    .trim()
    .slice(0, 40);
  const callbackMobile = String(
    params.payload.pp_MobileNumber ||
      params.payload.mobileAccountNo ||
      params.payload.payerMobile ||
      ''
  )
    .trim()
    .slice(0, 24);
  const parsedAmount = parseCallbackAmountPkr(params.payload);

  let db: Firestore;
  try {
    db = dbOverride ?? getAdminDb();
  } catch {
    return {
      httpStatus: 503,
      ok: false,
      txnRef,
      error: 'Server database is temporarily unavailable.',
    };
  }

  try {
    return await db.runTransaction(async (tx) => {
      // Phase 1: Reads
      const indexSnap = await tx.get(db.collection('walletTxnIndex').doc(txnRef));
      if (!indexSnap.exists) {
        return {
          httpStatus: 404,
          ok: false,
          txnRef,
          error: 'Wallet transaction reference not found.',
        };
      }

      const indexData = (indexSnap.data() ?? {}) as Record<string, unknown>;
      const storeId = typeof indexData.storeId === 'string' ? indexData.storeId.trim() : '';
      if (!storeId) {
        return {
          httpStatus: 404,
          ok: false,
          txnRef,
          error: 'Wallet transaction store mapping is missing.',
        };
      }

      const storeRef = db.collection('stores').doc(storeId);
      const txnDocRef = storeRef.collection('walletTransactions').doc(txnRef);
      const txnSnap = await tx.get(txnDocRef);
      if (!txnSnap.exists) {
        return {
          httpStatus: 404,
          ok: false,
          txnRef,
          error: 'Wallet transaction record not found.',
        };
      }

      const txnData = (txnSnap.data() ?? {}) as Record<string, unknown>;
      if (txnData.provider !== params.provider) {
        return {
          httpStatus: 400,
          ok: false,
          txnRef,
          error: 'Callback provider does not match stored transaction provider.',
        };
      }

      const storedSaleId =
        typeof txnData.saleId === 'string' && txnData.saleId.trim()
          ? txnData.saleId.trim()
          : undefined;
      const saleRef = storedSaleId ? storeRef.collection('sales').doc(storedSaleId) : null;
      const saleSnap = saleRef ? await tx.get(saleRef) : null;

      // Verify callback amount matches stored txn.amount (reject tampered amounts with 400 + audit flag)
      const expectedAmount = Number(txnData.amount);
      if (
        !parsedAmount.valid ||
        parsedAmount.amountPkr === undefined ||
        !Number.isFinite(expectedAmount) ||
        Math.abs(parsedAmount.amountPkr - expectedAmount) > 0.01
      ) {
        const mismatchDetails = `Expected ${
          Number.isFinite(expectedAmount) ? expectedAmount.toFixed(2) : 'unknown'
        } ${String(txnData.currency || 'PKR')}, callback sent ${parsedAmount.rawLabel}`.slice(
          0,
          200
        );
        tx.update(txnDocRef, {
          amountMismatchWarning: true,
          mismatchDetails,
          lastGatewayCode: rawGatewayCode,
          updatedAt: FieldValue.serverTimestamp(),
        });
        return {
          httpStatus: 400,
          ok: false,
          txnRef,
          error: 'Callback amount does not match expected transaction amount.',
        };
      }

      const existingStatus: WalletPaymentStatus =
        txnData.status === 'paid' || txnData.status === 'failed' ? txnData.status : 'pending';

      // Duplicate / already finalized callback -> strict idempotent no-op 200
      if (existingStatus === 'paid' || existingStatus === nextStatus) {
        return {
          httpStatus: 200,
          ok: true,
          idempotent: true,
          txnRef,
          status: existingStatus,
          ...(storedSaleId ? { saleId: storedSaleId } : {}),
        };
      }

      const paidAt = paid ? new Date().toISOString() : undefined;

      tx.update(txnDocRef, {
        status: nextStatus,
        ...(paidAt ? { paidAt } : {}),
        ...(callbackMobile ? { payerMobile: callbackMobile } : {}),
        lastGatewayCode: rawGatewayCode,
        updatedAt: FieldValue.serverTimestamp(),
      });

      if (saleRef && saleSnap?.exists) {
        tx.update(saleRef, {
          digitalProvider: params.provider,
          digitalTxnRef: txnRef,
          digitalPaymentStatus: nextStatus,
          ...(paidAt ? { digitalPaidAt: paidAt } : {}),
          ...(callbackMobile ? { digitalPayerMobile: callbackMobile } : {}),
          updatedAt: FieldValue.serverTimestamp(),
        });
      }

      return {
        httpStatus: 200,
        ok: true,
        idempotent: false,
        txnRef,
        status: nextStatus,
        ...(storedSaleId ? { saleId: storedSaleId } : {}),
      };
    });
  } catch (err) {
    return {
      httpStatus: 503,
      ok: false,
      txnRef,
      error: isPermissionDeniedError(err)
        ? 'Server database write authorization is missing IAM access (roles/datastore.user).'
        : 'Failed to process wallet webhook callback.',
    };
  }
}
