import qz from 'qz-tray';
import type { Sale, StoreConfig } from '../types';
import {
  formatDailyToken,
  formatDateTime,
  formatMoney,
  getSaleCreditAmount,
  getSaleTenderBreakdown,
} from './posHelpers';

export const BLACKCOPPER_PRINTER_NAME = 'BlackCopper BC-100AC';
export const THERMAL_80MM_COLUMNS = 48; // 576 dots / 12px Font A = 48 chars/line
export const THERMAL_58MM_COLUMNS = 32; // 384 dots / 12px Font A = 32 chars/line

export const QZ_TRAY_SETUP_STEPS: readonly string[] = [
  'Install the BlackCopper 80mm Windows driver and confirm your printer appears in Windows Settings → Bluetooth & devices → Printers & scanners (e.g., "BlackCopper 80mm Series(1)" or "BlackCopper BC-100AC").',
  'Download and install QZ Tray on Windows from https://qz.io/download/ (keep default options so its local localhost HTTPS certificate is trusted).',
  'Launch QZ Tray from the Windows Start Menu and verify the green printer icon appears in the Windows System Tray (bottom-right taskbar).',
  'Open this POS directly in its own Chrome or Edge tab (do NOT print from inside an embedded preview iframe), click "Print Receipt", and click "Allow" on both the browser Local Network popup (if shown) and the QZ Tray confirmation popup.',
];

export type QzTrayErrorCode =
  | 'QZ_NOT_RUNNING'
  | 'QZ_PERMISSION_DENIED'
  | 'PRINTER_NOT_FOUND'
  | 'PRINT_FAILED';

export class QzTrayPrintError extends Error {
  readonly code: QzTrayErrorCode;

  constructor(code: QzTrayErrorCode, message: string) {
    super(message);
    this.name = 'QzTrayPrintError';
    this.code = code;
  }
}

export interface QzClientLike {
  websocket: {
    isActive(): boolean;
    connect(options?: Record<string, unknown>): Promise<void>;
  };
  printers: {
    find(query?: string): Promise<string | string[]>;
  };
  configs: {
    create(printer: string | Record<string, unknown>, options?: Record<string, unknown>): unknown;
  };
  print(config: unknown, data: Array<Record<string, unknown> | string>): Promise<void>;
  security?: {
    setCertificatePromise(
      handler: (resolve: (cert?: string | null) => void, reject: (err?: unknown) => void) => void
    ): void;
    setSignaturePromise(
      factory: (
        toSign: string
      ) => (resolve: (signature?: string) => void, reject: (err?: unknown) => void) => void
    ): void;
  };
}

export interface EscPosReceiptOptions {
  isProforma?: boolean;
  columns?: number;
  feedLinesAfter?: number;
}

export interface PrintQzReceiptOptions {
  printerName?: string;
  isProforma?: boolean;
  paperWidth?: '80mm' | '58mm';
  columns?: number;
  qzClient?: QzClientLike;
  connectTimeoutMs?: number;
}

export interface PrintQzReceiptResult {
  printerName: string;
  columns: number;
  byteLength: number;
  hexPayload: string;
}

const ESC = 0x1b;
const GS = 0x1d;
const LF = 0x0a;

export const ESCPOS_CMD = {
  INIT: [ESC, 0x40] as const, // ESC @ - Initialize printer (standard top-aligned mode, no fixed page height)
  FONT_A: [ESC, 0x4d, 0x00] as const, // ESC M 0 - Font A 12x24 (48 chars on 576-dot 80mm head)
  CODEPAGE_PC437: [ESC, 0x74, 0x00] as const, // ESC t 0
  ALIGN_LEFT: [ESC, 0x61, 0x00] as const,
  ALIGN_CENTER: [ESC, 0x61, 0x01] as const,
  ALIGN_RIGHT: [ESC, 0x61, 0x02] as const,
  BOLD_ON: [ESC, 0x45, 0x01] as const,
  BOLD_OFF: [ESC, 0x45, 0x00] as const,
  SIZE_NORMAL: [GS, 0x21, 0x00] as const, // 1x1
  SIZE_DOUBLE_HEIGHT: [GS, 0x21, 0x01] as const, // 1x2 (keeps 48 chars/line)
  SIZE_DOUBLE_BOTH: [GS, 0x21, 0x11] as const, // 2x2 (24 chars/line)
  CUT_PARTIAL_FEED_ZERO: [GS, 0x56, 0x42, 0x00] as const, // GS V B 0 - Cut after explicit LF feeds
} as const;

let qzSecurityInitialized = false;

export function sanitizeEscPosText(value: unknown): string {
  return String(value ?? '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014\u2500]/g, '-')
    .replace(/\u00D7/g, 'x')
    .replace(/\u00B7/g, '-')
    .replace(/\u2022/g, '*')
    .replace(/\u2192/g, '->')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function wrapTextToWidth(text: string, width: number): string[] {
  const clean = sanitizeEscPosText(text);
  const maxWidth = Math.max(8, Math.floor(width));
  if (!clean) return [];

  const words = clean.split(' ');
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    if (word.length > maxWidth) {
      if (current) {
        lines.push(current);
        current = '';
      }
      for (let i = 0; i < word.length; i += maxWidth) {
        lines.push(word.slice(i, i + maxWidth));
      }
      continue;
    }

    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maxWidth) {
      current = candidate;
    } else {
      lines.push(current);
      current = word;
    }
  }

  if (current) {
    lines.push(current);
  }
  return lines;
}

export function formatKeyValueLine(left: string, right: string, width = THERMAL_80MM_COLUMNS): string[] {
  const cleanLeft = sanitizeEscPosText(left);
  const cleanRight = sanitizeEscPosText(right);
  const maxWidth = Math.max(16, Math.floor(width));

  if (!cleanRight) {
    return wrapTextToWidth(cleanLeft, maxWidth);
  }

  if (cleanLeft.length + 1 + cleanRight.length <= maxWidth) {
    const spaces = maxWidth - cleanLeft.length - cleanRight.length;
    return [`${cleanLeft}${' '.repeat(Math.max(1, spaces))}${cleanRight}`];
  }

  // If right value is long (e.g. customer address), keep label on line 1 or wrap value right-aligned below
  if (cleanRight.length <= maxWidth - 2) {
    const leftLines = wrapTextToWidth(cleanLeft, maxWidth);
    const lastLeft = leftLines[leftLines.length - 1] ?? '';
    if (lastLeft.length + 1 + cleanRight.length <= maxWidth) {
      leftLines[leftLines.length - 1] = `${lastLeft}${' '.repeat(
        maxWidth - lastLeft.length - cleanRight.length
      )}${cleanRight}`;
      return leftLines;
    }
    return [...leftLines, `${' '.repeat(Math.max(0, maxWidth - cleanRight.length))}${cleanRight}`];
  }

  const combined = `${cleanLeft}: ${cleanRight}`;
  return wrapTextToWidth(combined, maxWidth);
}

export function formatItemRows(
  name: string,
  qtyText: string,
  totalText: string,
  width = THERMAL_80MM_COLUMNS
): string[] {
  const maxWidth = Math.max(24, Math.floor(width));
  const qtyCol = Math.max(4, Math.min(7, Math.max(3, qtyText.length + 1)));
  const totalCol = Math.max(10, Math.min(15, Math.max(5, totalText.length + 1)));
  const nameCol = Math.max(8, maxWidth - qtyCol - totalCol - 2);

  const wrappedName = wrapTextToWidth(name || 'Item', nameCol);
  const firstName = (wrappedName[0] || 'Item').padEnd(nameCol, ' ');
  const qtyCell = sanitizeEscPosText(qtyText).slice(0, qtyCol).padStart(qtyCol, ' ');
  const totalCell = sanitizeEscPosText(totalText).slice(0, totalCol).padStart(totalCol, ' ');

  const lines: string[] = [`${firstName} ${qtyCell} ${totalCell}`];
  for (let i = 1; i < wrappedName.length; i++) {
    lines.push(wrappedName[i]);
  }
  return lines;
}

class EscPosByteBuilder {
  private readonly bytes: number[] = [];

  pushBytes(seq: readonly number[]): void {
    for (let i = 0; i < seq.length; i++) {
      this.bytes.push(seq[i] & 0xff);
    }
  }

  pushAsciiLine(line: string): void {
    const safe = line.replace(/[^\x20-\x7E]/g, ' ');
    for (let i = 0; i < safe.length; i++) {
      this.bytes.push(safe.charCodeAt(i) & 0x7f);
    }
    this.bytes.push(LF);
  }

  pushCenteredLines(text: string, width: number): void {
    const wrapped = wrapTextToWidth(text, width);
    for (const line of wrapped) {
      this.pushAsciiLine(line);
    }
  }

  pushQrCode(qrData: string): void {
    const clean = qrData.trim().slice(0, 512);
    if (!clean) return;

    const payloadBytes: number[] = [];
    for (let i = 0; i < clean.length; i++) {
      const code = clean.charCodeAt(i);
      payloadBytes.push(code <= 0x7f ? code : 0x3f);
    }

    const storeLen = payloadBytes.length + 3;
    const pL = storeLen & 0xff;
    const pH = (storeLen >> 8) & 0xff;

    this.pushBytes(ESCPOS_CMD.ALIGN_CENTER);
    // Select QR Model 2
    this.pushBytes([GS, 0x28, 0x6b, 0x04, 0x00, 0x31, 0x41, 0x32, 0x00]);
    // Module size = 5 dots
    this.pushBytes([GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x43, 0x05]);
    // Error correction level M (49)
    this.pushBytes([GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x45, 0x31]);
    // Store QR data in symbol storage
    this.pushBytes([GS, 0x28, 0x6b, pL, pH, 0x31, 0x50, 0x30]);
    this.pushBytes(payloadBytes);
    // Print stored QR symbol
    this.pushBytes([GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x51, 0x30]);
    this.bytes.push(LF);
  }

  feedLines(count: number): void {
    const lines = Math.max(0, Math.floor(count));
    for (let i = 0; i < lines; i++) {
      this.bytes.push(LF);
    }
  }

  build(): Uint8Array {
    return new Uint8Array(this.bytes);
  }
}

export function buildEscPosReceiptBytes(
  sale: Sale,
  store: StoreConfig,
  options: EscPosReceiptOptions = {}
): Uint8Array {
  const isProforma = Boolean(options.isProforma);
  const cols = Math.max(32, Math.floor(options.columns ?? THERMAL_80MM_COLUMNS));
  const feedLinesAfter = Math.max(0, Math.floor(options.feedLinesAfter ?? 3));
  const dashedRule = '-'.repeat(cols);
  const doubleRule = '='.repeat(cols);

  const b = new EscPosByteBuilder();

  // Initialize printer in top-aligned standard mode (no fixed page height)
  b.pushBytes(ESCPOS_CMD.INIT);
  b.pushBytes(ESCPOS_CMD.FONT_A);
  b.pushBytes(ESCPOS_CMD.CODEPAGE_PC437);

  // ── Header (Centered) ──────────────────────────────────────────────────────
  b.pushBytes(ESCPOS_CMD.ALIGN_CENTER);
  b.pushBytes(ESCPOS_CMD.BOLD_ON);
  const storeNameClean = sanitizeEscPosText(store.name || 'POS Store');
  if (storeNameClean.length <= Math.floor(cols / 2)) {
    b.pushBytes(ESCPOS_CMD.SIZE_DOUBLE_BOTH);
    b.pushCenteredLines(storeNameClean, Math.floor(cols / 2));
  } else {
    b.pushBytes(ESCPOS_CMD.SIZE_DOUBLE_HEIGHT);
    b.pushCenteredLines(storeNameClean, cols);
  }
  b.pushBytes(ESCPOS_CMD.SIZE_NORMAL);
  b.pushBytes(ESCPOS_CMD.BOLD_OFF);

  if (store.address) {
    b.pushCenteredLines(store.address, cols);
  }
  if (store.phone) {
    b.pushCenteredLines(`Tel: ${store.phone}`, cols);
  }
  if (store.fbrEnabled && (store.fbrNtn || store.fbrStrn || store.fbrPosId)) {
    const fbrLine = [
      store.fbrNtn ? `NTN: ${store.fbrNtn}` : '',
      store.fbrStrn ? `STRN: ${store.fbrStrn}` : '',
      store.fbrPosId ? `POSID: ${store.fbrPosId}` : '',
    ]
      .filter(Boolean)
      .join(' - ');
    b.pushCenteredLines(fbrLine, cols);
  }

  if (isProforma) {
    b.pushBytes(ESCPOS_CMD.BOLD_ON);
    b.pushAsciiLine(dashedRule);
    b.pushCenteredLines('CUSTOMER BILL (UNPAID)', cols);
    b.pushBytes(ESCPOS_CMD.BOLD_OFF);
  }

  if (!isProforma && sale.syncSource === 'offline_outbox') {
    b.pushBytes(ESCPOS_CMD.BOLD_ON);
    b.pushCenteredLines('OFFLINE PROVISIONAL BILL - PENDING SYNC', cols);
    b.pushBytes(ESCPOS_CMD.BOLD_OFF);
  }

  const tokenLabel =
    store.businessType === 'restaurant' ? formatDailyToken(sale.tokenNumber) : '';
  if (tokenLabel) {
    b.pushBytes(ESCPOS_CMD.BOLD_ON);
    b.pushBytes(ESCPOS_CMD.SIZE_DOUBLE_BOTH);
    b.pushCenteredLines(`TOKEN ${tokenLabel}`, Math.floor(cols / 2));
    b.pushBytes(ESCPOS_CMD.SIZE_NORMAL);
    b.pushBytes(ESCPOS_CMD.BOLD_OFF);
  }

  b.pushBytes(ESCPOS_CMD.ALIGN_LEFT);
  b.pushAsciiLine(dashedRule);

  // ── Invoice & Order Metadata ───────────────────────────────────────────────
  for (const l of formatKeyValueLine(isProforma ? 'Bill Ref' : 'Invoice', sale.invoiceNumber, cols)) {
    b.pushAsciiLine(l);
  }
  for (const l of formatKeyValueLine(
    'Date',
    formatDateTime(sale.createdAt ?? new Date()),
    cols
  )) {
    b.pushAsciiLine(l);
  }
  if (store.businessType === 'restaurant') {
    const orderText = `${sale.orderType.replace('_', ' ').toUpperCase()}${
      sale.tableNumber ? ` - T-${sale.tableNumber}` : ''
    }`;
    for (const l of formatKeyValueLine('Order', orderText, cols)) {
      b.pushAsciiLine(l);
    }
  }
  if (sale.employeeName) {
    for (const l of formatKeyValueLine('Staff', sale.employeeName, cols)) {
      b.pushAsciiLine(l);
    }
  }
  if (sale.customerName) {
    for (const l of formatKeyValueLine('Customer', sale.customerName, cols)) {
      b.pushAsciiLine(l);
    }
  }
  if (sale.customerPhone) {
    for (const l of formatKeyValueLine('Phone', sale.customerPhone, cols)) {
      b.pushAsciiLine(l);
    }
  }
  if (sale.customerAddress) {
    for (const l of formatKeyValueLine('Address', sale.customerAddress, cols)) {
      b.pushAsciiLine(l);
    }
  }
  if (!isProforma && sale.status === 'voided') {
    b.pushBytes(ESCPOS_CMD.ALIGN_CENTER);
    b.pushBytes(ESCPOS_CMD.BOLD_ON);
    b.pushCenteredLines('*** VOIDED RECEIPT ***', cols);
    b.pushBytes(ESCPOS_CMD.BOLD_OFF);
    b.pushBytes(ESCPOS_CMD.ALIGN_LEFT);
  }

  b.pushAsciiLine(dashedRule);

  // ── Items Table ────────────────────────────────────────────────────────────
  b.pushBytes(ESCPOS_CMD.BOLD_ON);
  for (const headerLine of formatItemRows('Item', 'Qty', 'Total', cols)) {
    b.pushAsciiLine(headerLine);
  }
  b.pushBytes(ESCPOS_CMD.BOLD_OFF);
  b.pushAsciiLine(dashedRule);

  for (const item of sale.items) {
    const qtyStr = String(item.quantity);
    const totalStr = formatMoney(item.lineTotal, store.currency);
    for (const rowLine of formatItemRows(item.name, qtyStr, totalStr, cols)) {
      b.pushAsciiLine(rowLine);
    }
    if (item.note) {
      for (const noteLine of wrapTextToWidth(`  Note: ${item.note}`, cols)) {
        b.pushAsciiLine(noteLine);
      }
    }
    b.pushAsciiLine(
      sanitizeEscPosText(`  @ ${formatMoney(item.unitPrice, store.currency)}`).slice(0, cols)
    );
  }

  b.pushAsciiLine(dashedRule);

  // ── Totals & Payment Breakdown ─────────────────────────────────────────────
  for (const l of formatKeyValueLine(
    `Subtotal (${sale.itemCount} items)`,
    formatMoney(sale.subtotal, store.currency),
    cols
  )) {
    b.pushAsciiLine(l);
  }
  if (sale.discount > 0) {
    for (const l of formatKeyValueLine(
      'Discount',
      `-${formatMoney(sale.discount, store.currency)}`,
      cols
    )) {
      b.pushAsciiLine(l);
    }
  }
  if ((sale.serviceChargeAmount ?? 0) > 0) {
    for (const l of formatKeyValueLine(
      `Service Charge (${sale.serviceChargeRate ?? 0}%)`,
      formatMoney(sale.serviceChargeAmount ?? 0, store.currency),
      cols
    )) {
      b.pushAsciiLine(l);
    }
  }
  if ((sale.deliveryFee ?? 0) > 0) {
    for (const l of formatKeyValueLine(
      'Delivery Fee',
      formatMoney(sale.deliveryFee ?? 0, store.currency),
      cols
    )) {
      b.pushAsciiLine(l);
    }
  }
  for (const l of formatKeyValueLine(
    `Tax (${sale.taxRate ?? 0}%)`,
    formatMoney(sale.taxAmount ?? 0, store.currency),
    cols
  )) {
    b.pushAsciiLine(l);
  }

  b.pushAsciiLine(doubleRule);
  b.pushBytes(ESCPOS_CMD.BOLD_ON);
  b.pushBytes(ESCPOS_CMD.SIZE_DOUBLE_HEIGHT);
  for (const l of formatKeyValueLine(
    isProforma ? 'TOTAL PAYABLE' : 'GRAND TOTAL',
    formatMoney(sale.total, store.currency),
    cols
  )) {
    b.pushAsciiLine(l);
  }
  b.pushBytes(ESCPOS_CMD.SIZE_NORMAL);
  b.pushBytes(ESCPOS_CMD.BOLD_OFF);
  b.pushAsciiLine(dashedRule);

  if (isProforma) {
    b.pushBytes(ESCPOS_CMD.ALIGN_CENTER);
    b.pushCenteredLines('Payment Pending - Please pay at table or counter', cols);
    b.pushBytes(ESCPOS_CMD.ALIGN_LEFT);
  } else if (sale.paymentMethod === 'split' && sale.paymentSplit) {
    const split = getSaleTenderBreakdown(sale);
    b.pushBytes(ESCPOS_CMD.BOLD_ON);
    b.pushAsciiLine('Payment: SPLIT');
    b.pushBytes(ESCPOS_CMD.BOLD_OFF);
    if (split.cash > 0) {
      for (const l of formatKeyValueLine(
        (sale.changeDue ?? 0) > 0 ? 'Cash Applied' : 'Cash',
        formatMoney(split.cash, store.currency),
        cols
      )) {
        b.pushAsciiLine(l);
      }
      if ((sale.changeDue ?? 0) > 0) {
        for (const l of formatKeyValueLine(
          'Cash Received',
          formatMoney(split.cash + (sale.changeDue ?? 0), store.currency),
          cols
        )) {
          b.pushAsciiLine(l);
        }
        b.pushBytes(ESCPOS_CMD.BOLD_ON);
        for (const l of formatKeyValueLine(
          'Change / Return',
          formatMoney(sale.changeDue ?? 0, store.currency),
          cols
        )) {
          b.pushAsciiLine(l);
        }
        b.pushBytes(ESCPOS_CMD.BOLD_OFF);
      }
    }
    if (split.card > 0) {
      for (const l of formatKeyValueLine('Card', formatMoney(split.card, store.currency), cols)) {
        b.pushAsciiLine(l);
      }
    }
    if (split.bank_qr > 0) {
      for (const l of formatKeyValueLine(
        'Bank / QR',
        formatMoney(split.bank_qr, store.currency),
        cols
      )) {
        b.pushAsciiLine(l);
      }
    }
  } else if (sale.paymentMethod === 'cash') {
    for (const l of formatKeyValueLine(
      'Cash Received',
      formatMoney(sale.amountTendered, store.currency),
      cols
    )) {
      b.pushAsciiLine(l);
    }
    b.pushBytes(ESCPOS_CMD.BOLD_ON);
    for (const l of formatKeyValueLine(
      'Change / Return',
      formatMoney(sale.changeDue ?? 0, store.currency),
      cols
    )) {
      b.pushAsciiLine(l);
    }
    b.pushBytes(ESCPOS_CMD.BOLD_OFF);
  } else if (sale.paymentMethod === 'credit') {
    const paidNow = Number(sale.creditPaidAmount ?? 0);
    const addedUdhaar = getSaleCreditAmount(sale);
    b.pushBytes(ESCPOS_CMD.BOLD_ON);
    for (const l of formatKeyValueLine('Payment Method', 'UDHAAR / CREDIT', cols)) {
      b.pushAsciiLine(l);
    }
    b.pushBytes(ESCPOS_CMD.BOLD_OFF);
    if (paidNow > 0) {
      for (const l of formatKeyValueLine(
        `Paid Now (${(sale.creditInitialMethod ?? 'cash').replace('_', '/').toUpperCase()})`,
        formatMoney(paidNow, store.currency),
        cols
      )) {
        b.pushAsciiLine(l);
      }
    }
    b.pushBytes(ESCPOS_CMD.BOLD_ON);
    for (const l of formatKeyValueLine(
      'Added to Udhaar',
      formatMoney(addedUdhaar, store.currency),
      cols
    )) {
      b.pushAsciiLine(l);
    }
    b.pushBytes(ESCPOS_CMD.BOLD_OFF);
  } else {
    const payLabel =
      sale.paymentMethod === 'bank_qr'
        ? sale.digitalProvider === 'jazzcash'
          ? 'JAZZCASH'
          : sale.digitalProvider === 'easypaisa'
          ? 'EASYPAISA'
          : 'BANK/QR'
        : sale.paymentMethod.replace('_', '/').toUpperCase();
    for (const l of formatKeyValueLine(
      `Payment (${payLabel})`,
      formatMoney(sale.amountTendered, store.currency),
      cols
    )) {
      b.pushAsciiLine(l);
    }
    if (sale.digitalTxnRef) {
      for (const l of formatKeyValueLine('Wallet Ref #', sale.digitalTxnRef, cols)) {
        b.pushAsciiLine(l);
      }
    }
    if (sale.digitalPayerMobile) {
      for (const l of formatKeyValueLine('Wallet Mobile', sale.digitalPayerMobile, cols)) {
        b.pushAsciiLine(l);
      }
    }
  }

  // ── FBR Fiscal Section (when applicable) ───────────────────────────────────
  const showFbrBlock =
    !isProforma &&
    (Boolean(sale.fbrInvoiceNumber) ||
      (store.fbrEnabled && (sale.fbrStatus === 'pending' || sale.fbrStatus === 'failed')));

  if (showFbrBlock) {
    b.pushAsciiLine(dashedRule);
    b.pushBytes(ESCPOS_CMD.ALIGN_CENTER);
    if (sale.fbrInvoiceNumber) {
      b.pushBytes(ESCPOS_CMD.BOLD_ON);
      b.pushCenteredLines(
        sale.fbrEnvironment === 'sandbox'
          ? 'FBR POS INVOICE (SANDBOX)'
          : 'FBR POS VERIFIED INVOICE',
        cols
      );
      b.pushCenteredLines(sale.fbrInvoiceNumber, cols);
      b.pushBytes(ESCPOS_CMD.BOLD_OFF);
      b.pushQrCode(sale.fbrQrData || sale.fbrInvoiceNumber);
      b.pushCenteredLines('Verify via FBR Tax Asaan App', cols);
    } else {
      b.pushBytes(ESCPOS_CMD.BOLD_ON);
      b.pushCenteredLines('FBR Fiscal Sync Pending (Retry Queue)', cols);
      b.pushBytes(ESCPOS_CMD.BOLD_OFF);
    }
    b.pushBytes(ESCPOS_CMD.ALIGN_LEFT);
  }

  // ── Footer ─────────────────────────────────────────────────────────────────
  b.pushAsciiLine(dashedRule);
  b.pushBytes(ESCPOS_CMD.ALIGN_CENTER);
  b.pushCenteredLines(store.receiptFooter || 'Thank you for your business!', cols);
  b.pushBytes(ESCPOS_CMD.ALIGN_LEFT);

  // Feed 3 lines after the last line, then send the paper cut command
  b.feedLines(feedLinesAfter);
  b.pushBytes(ESCPOS_CMD.CUT_PARTIAL_FEED_ZERO);

  return b.build();
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function ensureQzSecurityDefaults(client: QzClientLike): void {
  if (qzSecurityInitialized && client === (qz as unknown as QzClientLike)) return;
  if (client.security) {
    client.security.setCertificatePromise((resolve) => resolve(null));
    client.security.setSignaturePromise(() => (resolve) => resolve());
  }
  if (client === (qz as unknown as QzClientLike)) {
    qzSecurityInitialized = true;
  }
}

function classifyQzError(err: unknown): QzTrayPrintError {
  if (err instanceof QzTrayPrintError) return err;
  const rawMsg = err instanceof Error ? err.message : String(err ?? '');
  const lower = rawMsg.toLowerCase();

  if (
    lower.includes('denied') ||
    lower.includes('rejected') ||
    lower.includes('disallowed') ||
    lower.includes('user canceled') ||
    lower.includes('user cancelled')
  ) {
    return new QzTrayPrintError(
      'QZ_PERMISSION_DENIED',
      'QZ Tray blocked this print request. Click "Print Receipt" again and click "Allow" (check "Remember this decision") in the QZ Tray prompt.'
    );
  }

  if (
    lower.includes('unable to establish connection') ||
    lower.includes('websocket') ||
    lower.includes('connection') ||
    lower.includes('timed out') ||
    lower.includes('econnrefused') ||
    lower.includes('failed to connect')
  ) {
    const insideIframe =
      typeof window !== 'undefined' &&
      (() => {
        try {
          return window.self !== window.top;
        } catch {
          return true;
        }
      })();
    const iframeHint = insideIframe
      ? ' You appear to be inside an embedded preview iframe (like AI Studio Preview), which blocks browser connections to QZ Tray on localhost — open the Shared App URL directly in a new Edge/Chrome tab.'
      : '';
    return new QzTrayPrintError(
      'QZ_NOT_RUNNING',
      `QZ Tray is not running or unreachable on this PC (${rawMsg || 'WebSocket connection failed'}).${iframeHint} Make sure the green QZ Tray icon is active in the Windows System Tray and click "Print Receipt" again.`
    );
  }

  if (lower.includes('cannot find printer') || lower.includes('printer not found')) {
    return new QzTrayPrintError(
      'PRINTER_NOT_FOUND',
      `BlackCopper 80mm thermal printer was not found. Check Windows Settings → Printers & scanners and make sure it is connected and installed (e.g., "BlackCopper 80mm Series(1)" or "${BLACKCOPPER_PRINTER_NAME}").`
    );
  }

  return new QzTrayPrintError(
    'PRINT_FAILED',
    rawMsg || 'Failed to send ESC/POS receipt to BlackCopper BC-100AC via QZ Tray.'
  );
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timerId: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timerId = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timerId !== null) clearTimeout(timerId);
  }
}

async function resolveTargetPrinter(client: QzClientLike, preferredName: string): Promise<string> {
  const rawList = await client.printers.find();
  const available = (Array.isArray(rawList) ? rawList : [rawList]).filter(
    (name): name is string => typeof name === 'string' && name.trim().length > 0
  );

  if (available.length === 0) {
    throw new QzTrayPrintError(
      'PRINTER_NOT_FOUND',
      `No Windows printers were found via QZ Tray. Install your BlackCopper 80mm printer in Windows Printers & scanners first.`
    );
  }

  const normalizedTarget = preferredName.trim().toLowerCase();
  const exact = available.find((p) => p.trim().toLowerCase() === normalizedTarget);
  if (exact) return exact;

  const modelMatch = available.find((p) => {
    const lower = p.toLowerCase();
    return lower.includes('bc-100ac') || lower.includes('bc100ac') || lower.includes(normalizedTarget);
  });
  if (modelMatch) return modelMatch;

  const blackCopper80Match = available.find((p) => {
    const lower = p.toLowerCase();
    return lower.includes('blackcopper') && (lower.includes('80mm') || lower.includes('series'));
  });
  if (blackCopper80Match) return blackCopper80Match;

  const blackCopperMatch = available.find((p) => p.toLowerCase().includes('blackcopper'));
  if (blackCopperMatch) return blackCopperMatch;

  const generic80SeriesMatch = available.find((p) => p.toLowerCase().includes('80mm series'));
  if (generic80SeriesMatch) return generic80SeriesMatch;

  throw new QzTrayPrintError(
    'PRINTER_NOT_FOUND',
    `BlackCopper thermal printer ("${preferredName}" / "BlackCopper 80mm Series") was not found on Windows. Installed printers: ${available.join(', ')}.`
  );
}

export async function printReceiptWithQzTray(
  sale: Sale,
  store: StoreConfig,
  options: PrintQzReceiptOptions = {}
): Promise<PrintQzReceiptResult> {
  const client: QzClientLike = options.qzClient ?? (qz as unknown as QzClientLike);
  const targetPrinterName = options.printerName || BLACKCOPPER_PRINTER_NAME;
  const cols =
    options.columns ??
    (options.paperWidth === '58mm' ? THERMAL_58MM_COLUMNS : THERMAL_80MM_COLUMNS);
  const timeoutMs = options.connectTimeoutMs ?? 6000;

  ensureQzSecurityDefaults(client);

  try {
    if (!client.websocket.isActive()) {
      await withTimeout(
        client.websocket.connect({ retries: 1, delay: 0.4 }),
        timeoutMs,
        'Timed out connecting to QZ Tray on localhost.'
      );
    }

    const matchedPrinter = await resolveTargetPrinter(client, targetPrinterName);
    const bytes = buildEscPosReceiptBytes(sale, store, {
      isProforma: options.isProforma,
      columns: cols,
      feedLinesAfter: 3,
    });
    const hexPayload = bytesToHex(bytes);

    const config = client.configs.create(matchedPrinter);
    await client.print(config, [
      {
        type: 'raw',
        format: 'command',
        flavor: 'hex',
        data: hexPayload,
      },
    ]);

    return {
      printerName: matchedPrinter,
      columns: cols,
      byteLength: bytes.length,
      hexPayload,
    };
  } catch (err) {
    throw classifyQzError(err);
  }
}
