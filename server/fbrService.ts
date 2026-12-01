export type FbrEnvironment = 'sandbox' | 'production';
export type FbrSyncStatus = 'not_required' | 'pending' | 'verified' | 'failed';

export interface FbrReportItemInput {
  productId: string;
  name: string;
  sku?: string;
  barcode?: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

export interface FbrReportInvoiceInput {
  storeId: string;
  storeName: string;
  saleId: string;
  invoiceNumber: string;
  environment: FbrEnvironment;
  posId: string;
  ntn?: string;
  strn?: string;
  branchCode?: string;
  taxRate: number;
  taxAmount: number;
  subtotal: number;
  discount: number;
  total: number;
  paymentMethod: 'cash' | 'card' | 'bank_qr' | 'split' | 'credit';
  status?: 'completed' | 'voided';
  customerName?: string;
  customerPhone?: string;
  items: FbrReportItemInput[];
  existingFbrInvoiceNumber?: string;
}

export interface FbrImsItemPayload {
  ItemCode: string;
  ItemName: string;
  Quantity: number;
  PCTCode: string;
  TaxRate: number;
  SaleValue: number;
  TaxCharged: number;
  TotalAmount: number;
  Discount: number;
  FurtherTax: number;
  InvoiceType: 1 | 3;
  RefUSIN: string | null;
}

export interface FbrImsPayload {
  InvoiceNumber: string;
  POSID: number | string;
  USIN: string;
  DateTime: string;
  BuyerNTN: string;
  BuyerCNIC: string;
  BuyerName: string;
  BuyerPhoneNumber: string;
  TotalBillAmount: number;
  TotalQuantity: number;
  TotalSaleValue: number;
  TotalTaxCharged: number;
  Discount: number;
  FurtherTax: number;
  PaymentMode: 1 | 2 | 5 | 6;
  InvoiceType: 1 | 3;
  RefUSIN: string | null;
  Items: FbrImsItemPayload[];
}

export interface FbrReportResult {
  ok: boolean;
  environment: FbrEnvironment;
  mode: 'sandbox_simulated' | 'live_fbr_api';
  fbrInvoiceNumber?: string;
  fbrQrData?: string;
  reportedAt?: string;
  fbrCode?: string;
  error?: string;
}

const DEFAULT_ALLOWED_FBR_HOSTS = ['gw.fbr.gov.pk', 'esp.fbr.gov.pk', 'ims.fbr.gov.pk'];

function roundMoney(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Number(value.toFixed(2));
}

function formatFbrDateTime(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatCompactTimestamp(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${String(date.getFullYear()).slice(-2)}${pad(date.getMonth() + 1)}${pad(
    date.getDate()
  )}${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function mapPaymentModeToFbr(method: FbrReportInvoiceInput['paymentMethod']): 1 | 2 | 5 | 6 {
  switch (method) {
    case 'card':
      return 2;
    case 'bank_qr':
      return 6;
    case 'split':
      return 5;
    case 'cash':
    case 'credit':
    default:
      return 1;
  }
}

function deterministicSeq4(seed: string): string {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const num = (hash >>> 0) % 9000;
  return String(1000 + num);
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

function getAllowedFbrHosts(): string[] {
  const extra = (process.env.FBR_ALLOWED_HOSTS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return [...DEFAULT_ALLOWED_FBR_HOSTS, ...extra];
}

function isHostAllowlisted(hostname: string, allowlist: string[]): boolean {
  const cleanHost = hostname.trim().toLowerCase();
  return allowlist.some((pattern) => {
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(1); // '.fbr.gov.pk'
      return cleanHost.endsWith(suffix) && cleanHost.length > suffix.length;
    }
    return cleanHost === pattern || cleanHost.endsWith(`.${pattern}`);
  });
}

export function validateSafeFbrEndpoint(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Configured FBR endpoint URL is invalid.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('FBR endpoint URL must use HTTPS.');
  }
  if (isPrivateOrBlockedHostname(parsed.hostname)) {
    throw new Error('FBR endpoint host cannot point to a private or loopback network.');
  }
  const allowlist = getAllowedFbrHosts();
  if (!isHostAllowlisted(parsed.hostname, allowlist)) {
    throw new Error(
      `FBR host "${parsed.hostname}" is not in the FBR allowlist (configure FBR_ALLOWED_HOSTS if needed).`
    );
  }
  return parsed;
}

export function buildFbrImsPayload(input: FbrReportInvoiceInput): FbrImsPayload {
  const cleanPosId = input.posId.trim();
  const numericPosId = /^\d+$/.test(cleanPosId) ? Number(cleanPosId) : cleanPosId;
  const invoiceType: 1 | 3 = input.status === 'voided' ? 3 : 1;
  const safeTaxRate = Math.max(0, Math.min(50, roundMoney(input.taxRate)));
  const safeTotal = Math.max(0, roundMoney(input.total));
  const safeTaxAmount = Math.max(0, roundMoney(input.taxAmount));
  const safeDiscount = Math.max(0, roundMoney(input.discount));
  const safeSubtotal = Math.max(0, roundMoney(input.subtotal));

  const saleValueBeforeTax = Math.max(
    0,
    roundMoney(safeTotal - safeTaxAmount)
  );
  const ratioDenominator = safeSubtotal > 0 ? safeSubtotal : 1;

  let totalQty = 0;
  const items: FbrImsItemPayload[] = input.items.slice(0, 100).map((it, idx) => {
    const qty = Math.max(0.01, roundMoney(it.quantity));
    totalQty = roundMoney(totalQty + qty);
    const lineGross = Math.max(0, roundMoney(it.lineTotal));
    const share = safeSubtotal > 0 ? lineGross / ratioDenominator : 1 / Math.max(1, input.items.length);
    const itemDiscount = roundMoney(safeDiscount * share);
    const itemTax = roundMoney(safeTaxAmount * share);
    const itemSaleValue = Math.max(0, roundMoney(lineGross - itemDiscount));
    const itemTotal = roundMoney(itemSaleValue + itemTax);

    return {
      ItemCode: (it.sku || it.barcode || it.productId || `ITEM${idx + 1}`).slice(0, 48),
      ItemName: it.name.trim().slice(0, 100) || `Item ${idx + 1}`,
      Quantity: qty,
      PCTCode: '00000000',
      TaxRate: safeTaxRate,
      SaleValue: itemSaleValue,
      TaxCharged: itemTax,
      TotalAmount: itemTotal,
      Discount: itemDiscount,
      FurtherTax: 0,
      InvoiceType: invoiceType,
      RefUSIN: invoiceType === 3 ? input.invoiceNumber.slice(0, 40) : null,
    };
  });

  return {
    InvoiceNumber: invoiceType === 3 && input.existingFbrInvoiceNumber ? input.existingFbrInvoiceNumber : '',
    POSID: numericPosId,
    USIN: input.invoiceNumber.trim().slice(0, 40),
    DateTime: formatFbrDateTime(new Date()),
    BuyerNTN: '',
    BuyerCNIC: '',
    BuyerName: (input.customerName || 'Walk-in Customer').trim().slice(0, 80),
    BuyerPhoneNumber: (input.customerPhone || '').trim().slice(0, 32),
    TotalBillAmount: safeTotal,
    TotalQuantity: Math.max(1, totalQty),
    TotalSaleValue: saleValueBeforeTax,
    TotalTaxCharged: safeTaxAmount,
    Discount: safeDiscount,
    FurtherTax: 0,
    PaymentMode: mapPaymentModeToFbr(input.paymentMethod),
    InvoiceType: invoiceType,
    RefUSIN: invoiceType === 3 ? input.invoiceNumber.slice(0, 40) : null,
    Items: items,
  };
}

export function buildFbrQrPayload(params: {
  fbrInvoiceNumber: string;
  posId: string;
  ntn?: string;
  total: number;
  taxAmount: number;
  usin: string;
}): string {
  // FBR POS Tax Asaan verification QR payload contains the FBR Fiscal Invoice Number
  // (Official FBR Tax Asaan scanner reads the FBR InvoiceNumber or IMS verification URL)
  const cleanFbrInv = params.fbrInvoiceNumber.trim();
  return cleanFbrInv.slice(0, 512);
}

export function getFbrServerReadiness(environment: FbrEnvironment): {
  configuredToken: boolean;
  configuredUrl: string | null;
  endpointHost: string | null;
  urlValid: boolean;
  urlError: string | null;
  simulationAvailable: boolean;
} {
  const token = (process.env.FBR_IMS_TOKEN || '').trim();
  const rawUrl = (
    environment === 'production'
      ? process.env.FBR_IMS_PROD_URL
      : process.env.FBR_IMS_SANDBOX_URL
  )?.trim() || '';

  if (!rawUrl) {
    return {
      configuredToken: Boolean(token),
      configuredUrl: null,
      endpointHost: null,
      urlValid: false,
      urlError: null,
      simulationAvailable: environment === 'sandbox',
    };
  }

  try {
    const validated = validateSafeFbrEndpoint(rawUrl);
    return {
      configuredToken: Boolean(token),
      configuredUrl: validated.toString(),
      endpointHost: validated.hostname,
      urlValid: true,
      urlError: null,
      simulationAvailable: environment === 'sandbox',
    };
  } catch (err) {
    return {
      configuredToken: Boolean(token),
      configuredUrl: null,
      endpointHost: null,
      urlValid: false,
      urlError: err instanceof Error ? err.message : 'Invalid FBR endpoint URL.',
      simulationAvailable: environment === 'sandbox',
    };
  }
}

export async function reportInvoiceToFbr(
  input: FbrReportInvoiceInput
): Promise<FbrReportResult> {
  const cleanPosId = input.posId.trim();
  if (!cleanPosId || cleanPosId.length > 32) {
    return {
      ok: false,
      environment: input.environment,
      mode: 'sandbox_simulated',
      error: 'Valid FBR POSID is required before reporting an invoice.',
    };
  }

  const payload = buildFbrImsPayload(input);
  const reportedAt = new Date().toISOString();
  const readiness = getFbrServerReadiness(input.environment);
  const token = (process.env.FBR_IMS_TOKEN || '').trim();

  // Live FBR IMS HTTP dispatch when server-side URL & token are both configured
  if (readiness.configuredUrl && token) {
    try {
      const response = await fetch(readiness.configuredUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(8000),
      });

      const rawText = await response.text();
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        parsed = null;
      }

      const fbrInv =
        typeof parsed?.InvoiceNumber === 'string' && parsed.InvoiceNumber.trim()
          ? parsed.InvoiceNumber.trim().slice(0, 64)
          : '';
      const fbrCode =
        parsed?.Code !== undefined ? String(parsed.Code).slice(0, 24) : String(response.status);
      const fbrMsg =
        typeof parsed?.Response === 'string'
          ? parsed.Response
          : typeof parsed?.Errors === 'string'
          ? parsed.Errors
          : '';

      if (!response.ok || !fbrInv) {
        return {
          ok: false,
          environment: input.environment,
          mode: 'live_fbr_api',
          fbrCode,
          error:
            (fbrMsg || `FBR IMS rejected request (HTTP ${response.status}).`).slice(0, 200),
        };
      }

      return {
        ok: true,
        environment: input.environment,
        mode: 'live_fbr_api',
        fbrInvoiceNumber: fbrInv,
        fbrQrData: buildFbrQrPayload({
          fbrInvoiceNumber: fbrInv,
          posId: cleanPosId,
          ntn: input.ntn,
          total: input.total,
          taxAmount: input.taxAmount,
          usin: input.invoiceNumber,
        }),
        reportedAt,
        fbrCode,
      };
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Unable to reach FBR IMS endpoint.';
      return {
        ok: false,
        environment: input.environment,
        mode: 'live_fbr_api',
        error: message.slice(0, 200),
      };
    }
  }

  // Production never simulates fiscal invoice numbers if credentials are missing
  if (input.environment === 'production') {
    return {
      ok: false,
      environment: 'production',
      mode: 'live_fbr_api',
      error: readiness.urlError
        ? readiness.urlError
        : 'Production FBR_IMS_TOKEN and FBR_IMS_PROD_URL must be configured on the backend server (.env).',
    };
  }

  // Sandbox simulation mode when external FBR Sandbox URL/Token is not yet attached
  if (readiness.urlError) {
    return {
      ok: false,
      environment: 'sandbox',
      mode: 'sandbox_simulated',
      error: readiness.urlError,
    };
  }

  const sanitizedPosDigits = cleanPosId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 12) || 'POS';
  const seq4 = deterministicSeq4(`${input.storeId}:${input.saleId}:${input.invoiceNumber}`);
  const fiscalPrefix = input.status === 'voided' ? 'CN-' : '';
  const simulatedInvoice = `${fiscalPrefix}${sanitizedPosDigits}-${formatCompactTimestamp()}-${seq4}`.slice(
    0,
    64
  );

  return {
    ok: true,
    environment: 'sandbox',
    mode: 'sandbox_simulated',
    fbrInvoiceNumber: simulatedInvoice,
    fbrQrData: buildFbrQrPayload({
      fbrInvoiceNumber: simulatedInvoice,
      posId: cleanPosId,
      ntn: input.ntn,
      total: input.total,
      taxAmount: input.taxAmount,
      usin: input.invoiceNumber,
    }),
    reportedAt,
    fbrCode: '100',
  };
}
