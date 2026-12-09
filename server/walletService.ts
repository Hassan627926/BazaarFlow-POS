import crypto from 'node:crypto';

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
}

export interface WalletInitiateResult {
  ok: boolean;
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
  provider: WalletProvider;
  environment: WalletEnvironment;
  mode: WalletGatewayMode;
  txnRef: string;
  status: WalletPaymentStatus;
  payerMobile?: string;
  paidAt?: string;
  message?: string;
  error?: string;
}

interface WalletSessionRecord {
  txnRef: string;
  provider: WalletProvider;
  environment: WalletEnvironment;
  mode: WalletGatewayMode;
  storeId: string;
  storeName: string;
  amount: number;
  currency: string;
  tillOrStoreId: string;
  accountNumber: string;
  payerMobile?: string;
  status: WalletPaymentStatus;
  qrData: string;
  createdAt: string;
  paidAt?: string;
}

const DEFAULT_ALLOWED_WALLET_HOSTS = [
  'sandbox.jazzcash.com.pk',
  'payments.jazzcash.com.pk',
  'onlinepayments.jazzcash.com.pk',
  'easypaystg.easypaisa.com.pk',
  'easypay.easypaisa.com.pk',
];

const MAX_WALLET_SESSIONS = 500;
const walletSessions = new Map<string, WalletSessionRecord>();

function saveSession(record: WalletSessionRecord): void {
  if (walletSessions.size >= MAX_WALLET_SESSIONS && !walletSessions.has(record.txnRef)) {
    const oldestKey = walletSessions.keys().next().value;
    if (oldestKey) {
      walletSessions.delete(oldestKey);
    }
  }
  walletSessions.set(record.txnRef, record);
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

export async function initiateWalletPayment(
  input: WalletInitiateInput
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

      saveSession({
        txnRef,
        provider: input.provider,
        environment: input.environment,
        mode: 'live_gateway',
        storeId: input.storeId,
        storeName: input.storeName,
        amount: input.amount,
        currency: input.currency,
        tillOrStoreId: tillOrStoreId || cfg.merchantOrStoreId,
        accountNumber,
        payerMobile: payerMobile || undefined,
        status,
        qrData: remoteQr,
        createdAt: new Date().toISOString(),
        paidAt,
      });

      return {
        ok: true,
        provider: input.provider,
        environment: input.environment,
        mode: 'live_gateway',
        txnRef,
        status,
        qrData: remoteQr,
        tillOrStoreId: tillOrStoreId || cfg.merchantOrStoreId,
        accountNumber,
        payerMobile: payerMobile || undefined,
        paidAt,
        message: immediatePaid
          ? 'Payment confirmed by wallet gateway.'
          : 'Payment request sent to gateway. Waiting for customer approval.',
      };
    } catch (err) {
      return {
        ok: false,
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

  saveSession({
    txnRef,
    provider: input.provider,
    environment: input.environment,
    mode,
    storeId: input.storeId,
    storeName: input.storeName,
    amount: input.amount,
    currency: input.currency,
    tillOrStoreId,
    accountNumber,
    payerMobile: payerMobile || undefined,
    status: 'pending',
    qrData: fallbackQr,
    createdAt: new Date().toISOString(),
  });

  return {
    ok: true,
    provider: input.provider,
    environment: input.environment,
    mode,
    txnRef,
    status: 'pending',
    qrData: fallbackQr,
    tillOrStoreId,
    accountNumber,
    payerMobile: payerMobile || undefined,
    message:
      mode === 'sandbox_simulated'
        ? 'Sandbox QR & transaction reference generated. Use Simulate Paid to test completion.'
        : 'Counter Till QR ready. Ask customer to pay and confirm SMS/App receipt.',
  };
}

export function verifyWalletPayment(input: WalletVerifyInput): WalletVerifyResult {
  const existing = walletSessions.get(input.txnRef);
  const fallbackMode: WalletGatewayMode =
    input.environment === 'sandbox' ? 'sandbox_simulated' : 'merchant_qr_manual';

  // Return uniform 403 whether txnRef is missing or belongs to another store (prevents txnRef enumeration)
  if (!existing || existing.storeId !== input.storeId) {
    return {
      ok: false,
      httpStatus: 403,
      provider: input.provider,
      environment: input.environment,
      mode: fallbackMode,
      txnRef: input.txnRef,
      status: 'pending',
      error: 'You are not authorized to access or verify this wallet transaction.',
    };
  }

  if (existing.provider !== input.provider) {
    return {
      ok: false,
      httpStatus: 400,
      provider: input.provider,
      environment: input.environment,
      mode: existing.mode,
      txnRef: input.txnRef,
      status: existing.status,
      error: 'Payment provider does not match this transaction reference.',
    };
  }

  const mode: WalletGatewayMode = existing.mode ?? fallbackMode;

  if (
    (input.action === 'simulate_paid' || input.action === 'simulate_failed') &&
    input.environment !== 'sandbox'
  ) {
    return {
      ok: false,
      httpStatus: 400,
      provider: input.provider,
      environment: input.environment,
      mode,
      txnRef: input.txnRef,
      status: existing.status,
      error: 'Sandbox simulation actions are not permitted in Production mode.',
    };
  }

  if (input.action === 'simulate_paid' || input.action === 'confirm_manual') {
    const paidAt = new Date().toISOString();
    const payerMobile =
      (input.payerMobile || existing.payerMobile || '').trim().slice(0, 24) || undefined;
    existing.status = 'paid';
    existing.paidAt = paidAt;
    if (payerMobile) existing.payerMobile = payerMobile;
    saveSession(existing);

    return {
      ok: true,
      httpStatus: 200,
      provider: input.provider,
      environment: input.environment,
      mode,
      txnRef: input.txnRef,
      status: 'paid',
      payerMobile,
      paidAt,
      message:
        input.action === 'simulate_paid'
          ? 'Sandbox wallet payment marked as PAID.'
          : 'Counter SMS / App payment confirmed.',
    };
  }

  if (input.action === 'simulate_failed') {
    existing.status = 'failed';
    saveSession(existing);
    return {
      ok: true,
      httpStatus: 200,
      provider: input.provider,
      environment: input.environment,
      mode,
      txnRef: input.txnRef,
      status: 'failed',
      message: 'Sandbox payment marked as FAILED.',
    };
  }

  return {
    ok: true,
    httpStatus: 200,
    provider: input.provider,
    environment: input.environment,
    mode,
    txnRef: input.txnRef,
    status: existing.status,
    payerMobile: existing.payerMobile,
    paidAt: existing.paidAt,
    message:
      existing.status === 'paid'
        ? 'Payment verified.'
        : existing.status === 'failed'
        ? 'Payment failed or declined.'
        : 'Still waiting for customer payment confirmation.',
  };
}

export function handleWalletCallback(params: {
  provider: WalletProvider;
  payload: Record<string, unknown>;
  signatureHeader?: string;
}): {
  httpStatus: number;
  ok: boolean;
  txnRef?: string;
  status?: WalletPaymentStatus;
  error?: string;
} {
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
  const paidAt = paid ? new Date().toISOString() : undefined;

  const existing = walletSessions.get(txnRef);
  if (existing) {
    existing.status = nextStatus;
    if (paidAt) existing.paidAt = paidAt;
    saveSession(existing);
  }

  return {
    httpStatus: 200,
    ok: true,
    txnRef,
    status: nextStatus,
  };
}
