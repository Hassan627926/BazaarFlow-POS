import QRCode from 'qrcode';
import { doc, serverTimestamp, updateDoc } from 'firebase/firestore';
import { commitFirestoreWrite, db } from '../firebase';
import {
  BLUEPRINT_LIMITS,
  type FbrEnvironment,
  type FbrSyncStatus,
  type Sale,
  type StoreConfig,
} from '../types';
import { apiFetch } from './apiClient';

export interface FbrApiTestResult {
  ok: boolean;
  environment?: FbrEnvironment;
  configuredToken?: boolean;
  endpointHost?: string | null;
  mode?: 'sandbox_simulated' | 'live_fbr_api';
  message?: string;
  error?: string;
}

export interface FbrApiReportResult {
  ok: boolean;
  environment?: FbrEnvironment;
  mode?: 'sandbox_simulated' | 'live_fbr_api';
  fbrInvoiceNumber?: string;
  fbrQrData?: string;
  reportedAt?: string;
  fbrCode?: string;
  error?: string;
}

export interface FbrSyncPatch {
  fbrStatus: FbrSyncStatus;
  fbrEnvironment: FbrEnvironment;
  fbrInvoiceNumber?: string;
  fbrQrData?: string;
  fbrError?: string;
  fbrReportedAt?: string;
}

export function isStoreFbrReady(store: Pick<StoreConfig, 'fbrEnabled' | 'fbrPosId'>): boolean {
  return Boolean(store.fbrEnabled && store.fbrPosId && store.fbrPosId.trim().length > 0);
}

export function getStoreFbrEnvironment(store: Pick<StoreConfig, 'fbrEnvironment'>): FbrEnvironment {
  return store.fbrEnvironment === 'production' ? 'production' : 'sandbox';
}

export async function generateQrDataUrl(text: string, width = 160): Promise<string> {
  const clean = text.trim();
  if (!clean) return '';
  return QRCode.toDataURL(clean, {
    width,
    margin: 1,
    errorCorrectionLevel: 'M',
    color: {
      dark: '#0f172a',
      light: '#ffffff',
    },
  });
}

export async function testFbrConnection(params: {
  storeId: string;
  environment: FbrEnvironment;
  posId: string;
}): Promise<FbrApiTestResult> {
  return apiFetch<FbrApiTestResult>('/api/fbr/test-connection', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
}

export async function reportInvoiceToFbrBackend(params: {
  store: StoreConfig;
  sale: Sale;
}): Promise<FbrApiReportResult> {
  const { store, sale } = params;
  const environment = getStoreFbrEnvironment(store);
  const posId = (store.fbrPosId || '').trim().slice(0, BLUEPRINT_LIMITS.FBR_POS_ID_MAX);

  return apiFetch<FbrApiReportResult>('/api/fbr/report-invoice', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      storeId: store.id,
      storeName: store.name,
      saleId: sale.id,
      invoiceNumber: sale.invoiceNumber,
      environment,
      posId,
      ntn: store.fbrNtn || '',
      strn: store.fbrStrn || '',
      branchCode: store.fbrBranchCode || '',
      taxRate: sale.taxRate ?? store.taxRate ?? 0,
      taxAmount: sale.taxAmount ?? 0,
      subtotal: sale.subtotal ?? 0,
      discount: sale.discount ?? 0,
      total: sale.total ?? 0,
      paymentMethod: sale.paymentMethod,
      status: sale.status,
      customerName: sale.customerName || '',
      customerPhone: sale.customerPhone || '',
      existingFbrInvoiceNumber: sale.fbrInvoiceNumber || '',
      items: sale.items.slice(0, BLUEPRINT_LIMITS.SALE_ITEMS_MAX).map((item) => ({
        productId: item.productId,
        name: item.name,
        sku: item.sku,
        barcode: item.barcode,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        lineTotal: item.lineTotal,
      })),
    }),
  });
}

export async function reportSaleToFbrAndSyncFirestore(params: {
  store: StoreConfig;
  sale: Sale;
  skipFirestoreSync?: boolean;
  onResult?: (patch: FbrSyncPatch) => void;
}): Promise<FbrSyncPatch> {
  const { store, sale, skipFirestoreSync, onResult } = params;
  const environment = getStoreFbrEnvironment(store);

  if (!isStoreFbrReady(store)) {
    const patch: FbrSyncPatch = {
      fbrStatus: 'not_required',
      fbrEnvironment: environment,
    };
    onResult?.(patch);
    return patch;
  }

  let patch: FbrSyncPatch;
  try {
    const res = await reportInvoiceToFbrBackend({ store, sale });
    if (res.ok && res.fbrInvoiceNumber && res.fbrQrData) {
      patch = {
        fbrStatus: 'verified',
        fbrEnvironment: res.environment ?? environment,
        fbrInvoiceNumber: res.fbrInvoiceNumber.slice(0, BLUEPRINT_LIMITS.FBR_INVOICE_MAX),
        fbrQrData: res.fbrQrData.slice(0, BLUEPRINT_LIMITS.FBR_QR_MAX),
        fbrError: '',
        fbrReportedAt: (res.reportedAt || new Date().toISOString()).slice(
          0,
          BLUEPRINT_LIMITS.FBR_REPORTED_AT_MAX
        ),
      };
    } else {
      patch = {
        fbrStatus: 'failed',
        fbrEnvironment: res.environment ?? environment,
        fbrError: (res.error || 'FBR fiscalization failed. Retry from Sales History.').slice(
          0,
          BLUEPRINT_LIMITS.FBR_ERROR_MAX
        ),
      };
    }
  } catch (err) {
    const msg =
      err instanceof Error
        ? err.message
        : 'Unable to reach POS FBR API right now (saved for retry).';
    patch = {
      fbrStatus: 'failed',
      fbrEnvironment: environment,
      fbrError: msg.slice(0, BLUEPRINT_LIMITS.FBR_ERROR_MAX),
    };
  }

  // Notify UI/receipt immediately before waiting for Firestore persistence
  onResult?.(patch);

  if (skipFirestoreSync) {
    return patch;
  }

  // Persist FBR result onto the Firestore sale record non-blockingly
  try {
    await commitFirestoreWrite(
      () =>
        updateDoc(doc(db, 'stores', store.id, 'sales', sale.id), {
          fbrStatus: patch.fbrStatus,
          fbrEnvironment: patch.fbrEnvironment,
          ...(patch.fbrInvoiceNumber !== undefined
            ? { fbrInvoiceNumber: patch.fbrInvoiceNumber }
            : {}),
          ...(patch.fbrQrData !== undefined ? { fbrQrData: patch.fbrQrData } : {}),
          ...(patch.fbrError !== undefined ? { fbrError: patch.fbrError } : {}),
          ...(patch.fbrReportedAt !== undefined ? { fbrReportedAt: patch.fbrReportedAt } : {}),
          updatedAt: serverTimestamp(),
        }),
      {
        graceMs: 8000,
        suppressGlobalSyncError: true,
      }
    );
  } catch {
    // Firestore offline cache or rules lag will not crash checkout
  }

  return patch;
}
