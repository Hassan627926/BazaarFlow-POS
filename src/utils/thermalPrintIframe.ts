import type { Sale, StoreConfig } from '../types';
import {
  formatDailyToken,
  formatDateTime,
  formatMoney,
  getSaleCreditAmount,
  getSaleTenderBreakdown,
} from './posHelpers';

const CSS_PX_PER_MM = 96 / 25.4;

export interface ThermalReceiptHtmlOptions {
  isProforma?: boolean;
  fbrQrDataUrl?: string;
  paperWidth?: '80mm' | '58mm';
}

export interface ThermalPrintResult {
  measuredHeightMm: number;
  pageWidthMm: number;
  receiptWidthMm: number;
  cleanup: () => void;
}

export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isSafeImageSrc(src?: string): boolean {
  if (!src) return false;
  return (
    src.startsWith('data:image/') ||
    src.startsWith('https://') ||
    src.startsWith('http://') ||
    src.startsWith('blob:')
  );
}

export function buildThermalReceiptHtml(
  sale: Sale,
  store: StoreConfig,
  options: ThermalReceiptHtmlOptions = {}
): string {
  const isProforma = Boolean(options.isProforma);
  const fbrQrDataUrl = options.fbrQrDataUrl || '';
  const isNarrow = options.paperWidth === '58mm';
  const receiptWidthMm = isNarrow ? 50 : 72;

  const fbrHeaderText =
    store.fbrEnabled && (store.fbrNtn || store.fbrStrn || store.fbrPosId)
      ? [
          store.fbrNtn ? `NTN: ${store.fbrNtn}` : '',
          store.fbrStrn ? `STRN: ${store.fbrStrn}` : '',
          store.fbrPosId ? `POSID: ${store.fbrPosId}` : '',
        ]
          .filter(Boolean)
          .join(' · ')
      : '';

  const tokenLabel =
    store.businessType === 'restaurant' ? formatDailyToken(sale.tokenNumber) : '';

  const itemsHtml = sale.items
    .map((item) => {
      const noteHtml = item.note
        ? `<div class="item-note">Note: ${escapeHtml(item.note)}</div>`
        : '';
      return `
        <tr>
          <td class="col-item">
            <div class="item-name">${escapeHtml(item.name)}</div>
            ${noteHtml}
            <div class="item-unit">@ ${escapeHtml(formatMoney(item.unitPrice, store.currency))}</div>
          </td>
          <td class="col-qty">${escapeHtml(item.quantity)}</td>
          <td class="col-total">${escapeHtml(formatMoney(item.lineTotal, store.currency))}</td>
        </tr>
      `;
    })
    .join('');

  let paymentHtml = '';
  if (isProforma) {
    paymentHtml = `
      <div class="pending-note">
        Payment Pending — Please pay at table or counter
      </div>
    `;
  } else if (sale.paymentMethod === 'split' && sale.paymentSplit) {
    const split = getSaleTenderBreakdown(sale);
    const parts: string[] = ['<div class="row bold"><span>Payment: SPLIT</span><span></span></div>'];
    if (split.cash > 0) {
      parts.push(
        `<div class="row"><span>${(sale.changeDue ?? 0) > 0 ? 'Cash Applied' : 'Cash'}</span><span class="num">${escapeHtml(
          formatMoney(split.cash, store.currency)
        )}</span></div>`
      );
      if ((sale.changeDue ?? 0) > 0) {
        parts.push(
          `<div class="row"><span>Cash Received</span><span class="num">${escapeHtml(
            formatMoney(split.cash + (sale.changeDue ?? 0), store.currency)
          )}</span></div>`
        );
        parts.push(
          `<div class="row bold"><span>Change / Return</span><span class="num">${escapeHtml(
            formatMoney(sale.changeDue ?? 0, store.currency)
          )}</span></div>`
        );
      }
    }
    if (split.card > 0) {
      parts.push(
        `<div class="row"><span>Card</span><span class="num">${escapeHtml(
          formatMoney(split.card, store.currency)
        )}</span></div>`
      );
    }
    if (split.bank_qr > 0) {
      parts.push(
        `<div class="row"><span>Bank / QR</span><span class="num">${escapeHtml(
          formatMoney(split.bank_qr, store.currency)
        )}</span></div>`
      );
    }
    paymentHtml = `<div class="sub-block">${parts.join('')}</div>`;
  } else if (sale.paymentMethod === 'cash') {
    paymentHtml = `
      <div class="row">
        <span>Cash Received</span>
        <span class="num bold">${escapeHtml(formatMoney(sale.amountTendered, store.currency))}</span>
      </div>
      <div class="row bold">
        <span>Change / Return</span>
        <span class="num">${escapeHtml(formatMoney(sale.changeDue ?? 0, store.currency))}</span>
      </div>
    `;
  } else if (sale.paymentMethod === 'credit') {
    const paidNow = Number(sale.creditPaidAmount ?? 0);
    const addedUdhaar = getSaleCreditAmount(sale);
    paymentHtml = `
      <div class="sub-block">
        <div class="row bold">
          <span>Payment Method</span>
          <span>UDHAAR / CREDIT</span>
        </div>
        ${
          paidNow > 0
            ? `<div class="row">
                <span>Paid Now (${escapeHtml(
                  (sale.creditInitialMethod ?? 'cash').replace('_', '/').toUpperCase()
                )})</span>
                <span class="num bold">${escapeHtml(formatMoney(paidNow, store.currency))}</span>
              </div>`
            : ''
        }
        <div class="row bold">
          <span>Added to Udhaar</span>
          <span class="num">${escapeHtml(formatMoney(addedUdhaar, store.currency))}</span>
        </div>
      </div>
    `;
  } else {
    const payLabel =
      sale.paymentMethod === 'bank_qr'
        ? sale.digitalProvider === 'jazzcash'
          ? 'JAZZCASH'
          : sale.digitalProvider === 'easypaisa'
          ? 'EASYPAISA'
          : 'BANK/QR'
        : sale.paymentMethod.replace('_', '/').toUpperCase();
    paymentHtml = `
      <div class="row">
        <span>Payment (${escapeHtml(payLabel)})</span>
        <span class="num">${escapeHtml(formatMoney(sale.amountTendered, store.currency))}</span>
      </div>
      ${
        sale.digitalTxnRef
          ? `<div class="row small"><span>Wallet Ref #</span><span class="num">${escapeHtml(
              sale.digitalTxnRef
            )}</span></div>`
          : ''
      }
      ${
        sale.digitalPayerMobile
          ? `<div class="row small"><span>Wallet Mobile</span><span class="num">${escapeHtml(
              sale.digitalPayerMobile
            )}</span></div>`
          : ''
      }
    `;
  }

  const showFbrBlock =
    !isProforma &&
    (Boolean(sale.fbrInvoiceNumber) ||
      (store.fbrEnabled && (sale.fbrStatus === 'pending' || sale.fbrStatus === 'failed')));

  const fbrHtml = showFbrBlock
    ? `<div class="fbr-block">
        ${
          sale.fbrInvoiceNumber
            ? `
              <div class="bold">${
                sale.fbrEnvironment === 'sandbox'
                  ? 'FBR POS INVOICE (SANDBOX)'
                  : 'FBR POS VERIFIED INVOICE'
              }</div>
              <div class="bold fbr-inv">${escapeHtml(sale.fbrInvoiceNumber)}</div>
              ${
                isSafeImageSrc(fbrQrDataUrl)
                  ? `<img class="qr-img" src="${escapeHtml(fbrQrDataUrl)}" alt="FBR QR" />`
                  : ''
              }
              <div class="small">Verify via FBR Tax Asaan App</div>
            `
            : `<div class="bold small">FBR Fiscal Sync Pending (Saved in Retry Queue)</div>`
        }
      </div>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(sale.invoiceNumber)}</title>
<style>
  *, *::before, *::after {
    box-sizing: border-box;
    color: #000000 !important;
    border-color: #000000 !important;
    break-inside: avoid;
    page-break-inside: avoid;
  }
  html, body {
    margin: 0 !important;
    padding: 0 !important;
    height: auto !important;
    min-height: 0 !important;
    width: ${receiptWidthMm}mm !important;
    background: #ffffff !important;
    color: #000000 !important;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace;
    font-size: 9.5pt;
    line-height: 1.32;
    vertical-align: top;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  .receipt-sheet {
    width: ${receiptWidthMm}mm;
    max-width: ${receiptWidthMm}mm;
    margin: 0;
    padding: 1.5mm 0 2.5mm 0;
    min-height: 0 !important;
    height: auto !important;
    display: block;
    vertical-align: top;
    page-break-before: avoid;
    page-break-after: avoid;
    break-before: avoid;
    break-after: avoid;
    background: #ffffff;
    color: #000000;
  }
  .header {
    text-align: center;
    border-bottom: 1px dashed #000000;
    padding-bottom: 2mm;
  }
  .logo-img {
    display: block;
    margin: 0 auto 1.5mm auto;
    max-width: 36mm;
    max-height: 14mm;
    object-fit: contain;
  }
  .store-name {
    font-size: 13pt;
    font-weight: 700;
    line-height: 1.2;
  }
  .small {
    font-size: 9pt;
    line-height: 1.3;
  }
  .bold {
    font-weight: 700;
  }
  .num {
    font-variant-numeric: tabular-nums;
  }
  .badge {
    margin-top: 1.5mm;
    padding: 1mm 1.5mm;
    border: 1px solid #000000;
    font-weight: 700;
    font-size: 9pt;
    text-transform: uppercase;
  }
  .token-badge {
    margin-top: 1.5mm;
    padding: 1mm 1.5mm;
    border: 1.5px solid #000000;
    font-size: 11pt;
    font-weight: 700;
    letter-spacing: 0.04em;
  }
  .meta {
    padding: 2mm 0;
    border-bottom: 1px dashed #000000;
    font-size: 9.5pt;
  }
  .row {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 2mm;
    margin-bottom: 0.6mm;
  }
  .row:last-child {
    margin-bottom: 0;
  }
  .row .right {
    text-align: right;
    word-break: break-word;
  }
  .void-banner {
    text-align: center;
    font-weight: 700;
    font-size: 9.5pt;
    padding-top: 1mm;
  }
  table.items {
    width: 100%;
    border-collapse: collapse;
    margin: 1.5mm 0;
    font-size: 9.5pt;
  }
  table.items thead th {
    text-align: left;
    font-weight: 700;
    font-size: 9pt;
    border-bottom: 1px solid #000000;
    padding-bottom: 1mm;
  }
  table.items thead th.col-qty,
  table.items thead th.col-total {
    text-align: right;
  }
  table.items tbody td {
    padding: 1.2mm 0;
    border-bottom: 1px dotted #000000;
    vertical-align: top;
  }
  table.items tbody tr:last-child td {
    border-bottom: none;
  }
  .col-item {
    padding-right: 1.5mm !important;
  }
  .col-qty {
    text-align: right;
    white-space: nowrap;
    padding-right: 1.5mm !important;
    font-variant-numeric: tabular-nums;
  }
  .col-total {
    text-align: right;
    white-space: nowrap;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
  }
  .item-name {
    font-weight: 700;
    font-size: 9.5pt;
    word-break: break-word;
  }
  .item-note {
    font-size: 9pt;
    font-style: italic;
  }
  .item-unit {
    font-size: 9pt;
  }
  .totals {
    border-top: 1px dashed #000000;
    padding-top: 1.8mm;
    font-size: 9.5pt;
  }
  .grand-total {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    border-top: 1px solid #000000;
    margin-top: 1mm;
    padding-top: 1.5mm;
    font-size: 11pt;
    font-weight: 700;
  }
  .sub-block {
    margin-top: 1.2mm;
    padding-top: 1.2mm;
    border-top: 1px dashed #000000;
  }
  .pending-note {
    text-align: center;
    font-weight: 700;
    font-size: 9pt;
    padding-top: 1.5mm;
  }
  .fbr-block {
    margin-top: 2mm;
    padding-top: 2mm;
    border-top: 1px dashed #000000;
    text-align: center;
    font-size: 9pt;
  }
  .fbr-inv {
    word-break: break-all;
    margin-top: 0.6mm;
  }
  .qr-img {
    display: block;
    width: 26mm;
    height: 26mm;
    margin: 1.5mm auto;
    object-fit: contain;
  }
  .footer {
    margin-top: 2.5mm;
    padding-top: 2mm;
    border-top: 1px dashed #000000;
    text-align: center;
    font-size: 9pt;
  }
</style>
</head>
<body>
  <div class="receipt-sheet" id="thermal-receipt-root">
    <div class="header">
      ${
        isSafeImageSrc(store.logoDataUrl)
          ? `<img class="logo-img" src="${escapeHtml(store.logoDataUrl)}" alt="${escapeHtml(
              store.name
            )} logo" />`
          : ''
      }
      <div class="store-name">${escapeHtml(store.name)}</div>
      ${store.address ? `<div class="small">${escapeHtml(store.address)}</div>` : ''}
      ${store.phone ? `<div class="small">Tel: ${escapeHtml(store.phone)}</div>` : ''}
      ${fbrHeaderText ? `<div class="small">${escapeHtml(fbrHeaderText)}</div>` : ''}
      ${isProforma ? `<div class="badge">CUSTOMER BILL (UNPAID)</div>` : ''}
      ${
        !isProforma && sale.syncSource === 'offline_outbox'
          ? `<div class="badge">OFFLINE PROVISIONAL BILL · PENDING SYNC</div>`
          : ''
      }
      ${tokenLabel ? `<div class="token-badge">TOKEN ${escapeHtml(tokenLabel)}</div>` : ''}
    </div>

    <div class="meta">
      <div class="row">
        <span>${isProforma ? 'Bill Ref' : 'Invoice'}</span>
        <span class="right bold">${escapeHtml(sale.invoiceNumber)}</span>
      </div>
      <div class="row">
        <span>Date</span>
        <span class="right">${escapeHtml(formatDateTime(sale.createdAt ?? new Date()))}</span>
      </div>
      ${
        store.businessType === 'restaurant'
          ? `<div class="row">
              <span>Order</span>
              <span class="right bold">${escapeHtml(sale.orderType.replace('_', ' ').toUpperCase())}${
                sale.tableNumber ? ` · T-${escapeHtml(sale.tableNumber)}` : ''
              }</span>
            </div>`
          : ''
      }
      ${
        sale.employeeName
          ? `<div class="row"><span>Staff</span><span class="right bold">${escapeHtml(
              sale.employeeName
            )}</span></div>`
          : ''
      }
      ${
        sale.customerName
          ? `<div class="row"><span>Customer</span><span class="right bold">${escapeHtml(
              sale.customerName
            )}</span></div>`
          : ''
      }
      ${
        sale.customerPhone
          ? `<div class="row"><span>Phone</span><span class="right">${escapeHtml(
              sale.customerPhone
            )}</span></div>`
          : ''
      }
      ${
        sale.customerAddress
          ? `<div class="row"><span>Address</span><span class="right">${escapeHtml(
              sale.customerAddress
            )}</span></div>`
          : ''
      }
      ${
        !isProforma && sale.status === 'voided'
          ? `<div class="void-banner">*** VOIDED RECEIPT ***</div>`
          : ''
      }
    </div>

    <table class="items">
      <thead>
        <tr>
          <th>Item</th>
          <th class="col-qty">Qty</th>
          <th class="col-total">Total</th>
        </tr>
      </thead>
      <tbody>
        ${itemsHtml}
      </tbody>
    </table>

    <div class="totals">
      <div class="row">
        <span>Subtotal (${escapeHtml(sale.itemCount)} items)</span>
        <span class="num">${escapeHtml(formatMoney(sale.subtotal, store.currency))}</span>
      </div>
      ${
        sale.discount > 0
          ? `<div class="row"><span>Discount</span><span class="num">-${escapeHtml(
              formatMoney(sale.discount, store.currency)
            )}</span></div>`
          : ''
      }
      ${
        (sale.serviceChargeAmount ?? 0) > 0
          ? `<div class="row"><span>Service Charge (${escapeHtml(
              sale.serviceChargeRate ?? 0
            )}%)</span><span class="num">${escapeHtml(
              formatMoney(sale.serviceChargeAmount ?? 0, store.currency)
            )}</span></div>`
          : ''
      }
      ${
        (sale.deliveryFee ?? 0) > 0
          ? `<div class="row"><span>Delivery Fee</span><span class="num">${escapeHtml(
              formatMoney(sale.deliveryFee ?? 0, store.currency)
            )}</span></div>`
          : ''
      }
      <div class="row">
        <span>Tax (${escapeHtml(sale.taxRate ?? 0)}%)</span>
        <span class="num">${escapeHtml(formatMoney(sale.taxAmount ?? 0, store.currency))}</span>
      </div>
      <div class="grand-total">
        <span>${isProforma ? 'TOTAL PAYABLE' : 'GRAND TOTAL'}</span>
        <span class="num">${escapeHtml(formatMoney(sale.total, store.currency))}</span>
      </div>
      ${paymentHtml}
    </div>

    ${fbrHtml}

    <div class="footer">${escapeHtml(store.receiptFooter || 'Thank you for your business!')}</div>
  </div>
</body>
</html>`;
}

async function waitForIframeImages(doc: Document): Promise<void> {
  const images = Array.from(doc.querySelectorAll('img'));
  if (images.length === 0) return;

  await Promise.all(
    images.map(
      (img) =>
        new Promise<void>((resolve) => {
          if (img.complete) {
            resolve();
            return;
          }
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            resolve();
          };
          img.addEventListener('load', finish, { once: true });
          img.addEventListener('error', finish, { once: true });
          window.setTimeout(finish, 800);
        })
    )
  );
}

export function measureReceiptHeightMm(doc: Document): number {
  const receiptEl = doc.getElementById('thermal-receipt-root');
  if (!receiptEl) return 80;

  let mmPerPx = 1 / CSS_PX_PER_MM;
  try {
    const probe = doc.createElement('div');
    probe.style.position = 'absolute';
    probe.style.visibility = 'hidden';
    probe.style.height = '100mm';
    probe.style.width = '1px';
    probe.style.margin = '0';
    probe.style.padding = '0';
    doc.body.appendChild(probe);
    const probePx = probe.getBoundingClientRect().height;
    doc.body.removeChild(probe);
    if (probePx > 0) {
      mmPerPx = 100 / probePx;
    }
  } catch {
    mmPerPx = 1 / CSS_PX_PER_MM;
  }

  const rectHeightPx = receiptEl.getBoundingClientRect().height;
  const scrollHeightPx = receiptEl.scrollHeight;
  const heightPx = Math.max(rectHeightPx, scrollHeightPx);
  if (heightPx <= 0) return 80;

  return Math.max(30, Math.ceil(heightPx * mmPerPx));
}

export function injectThermalPageSizeStyle(
  doc: Document,
  pageWidthMm: number,
  measuredHeightMm: number
): void {
  const existing = doc.getElementById('thermal-page-size-style');
  if (existing) existing.remove();

  const styleEl = doc.createElement('style');
  styleEl.id = 'thermal-page-size-style';
  styleEl.textContent = `
    @page { size: ${pageWidthMm}mm ${measuredHeightMm}mm; margin: 0; }
    @media print {
      html, body {
        margin: 0 !important;
        padding: 0 !important;
        height: auto !important;
        min-height: 0 !important;
      }
    }
  `;
  doc.head.appendChild(styleEl);
}

export async function printReceiptViaHiddenIframe(
  sale: Sale,
  store: StoreConfig,
  options: ThermalReceiptHtmlOptions & {
    onBeforePrint?: () => void;
    onAfterPrint?: () => void;
  } = {}
): Promise<ThermalPrintResult> {
  const isNarrow = options.paperWidth === '58mm';
  const pageWidthMm = isNarrow ? 58 : 80;
  const receiptWidthMm = isNarrow ? 50 : 72;

  const iframe = document.createElement('iframe');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.tabIndex = -1;
  iframe.style.position = 'fixed';
  iframe.style.left = '-10000px';
  iframe.style.top = '0';
  iframe.style.width = `${receiptWidthMm}mm`;
  iframe.style.height = '1px';
  iframe.style.border = '0';
  iframe.style.opacity = '0';
  iframe.style.pointerEvents = 'none';
  document.body.appendChild(iframe);

  let cleanedUp = false;
  let fallbackTimer: number | null = null;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (fallbackTimer !== null) {
      window.clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    if (iframe.parentNode) {
      iframe.parentNode.removeChild(iframe);
    }
  };

  try {
    const doc = iframe.contentDocument;
    const win = iframe.contentWindow;
    if (!doc || !win) {
      cleanup();
      throw new Error('Could not initialize hidden print frame.');
    }

    const html = buildThermalReceiptHtml(sale, store, options);
    doc.open();
    doc.write(html);
    doc.close();

    await waitForIframeImages(doc);
    await new Promise<void>((resolve) => {
      if (typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve()));
      } else {
        window.setTimeout(resolve, 16);
      }
    });

    const measuredHeightMm = measureReceiptHeightMm(doc);
    injectThermalPageSizeStyle(doc, pageWidthMm, measuredHeightMm);
    iframe.style.height = `${measuredHeightMm}mm`;

    if (options.onBeforePrint) {
      win.addEventListener('beforeprint', options.onBeforePrint, { once: true });
    }
    win.addEventListener(
      'afterprint',
      () => {
        options.onAfterPrint?.();
        cleanup();
      },
      { once: true }
    );

    fallbackTimer = window.setTimeout(cleanup, 60000);

    win.focus();
    win.print();

    return {
      measuredHeightMm,
      pageWidthMm,
      receiptWidthMm,
      cleanup,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}
