import { jsPDF } from 'jspdf';
import type { Sale, StoreConfig } from '../types';
import { generateQrDataUrl } from './fbrClient';
import {
  formatDailyToken,
  formatDateTime,
  formatMoney,
  getSaleCreditAmount,
  getSaleTenderBreakdown,
} from './posHelpers';

function loadImageDimensions(
  dataUrl: string
): Promise<{ width: number; height: number; format: 'PNG' | 'JPEG' | 'WEBP' } | null> {
  return new Promise((resolve) => {
    if (!dataUrl || !dataUrl.startsWith('data:image/')) {
      resolve(null);
      return;
    }
    const format: 'PNG' | 'JPEG' | 'WEBP' = dataUrl.includes('image/jpeg') || dataUrl.includes('image/jpg')
      ? 'JPEG'
      : dataUrl.includes('image/webp')
      ? 'WEBP'
      : 'PNG';

    const img = new Image();
    img.onload = () => {
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        resolve({ width: img.naturalWidth, height: img.naturalHeight, format });
      } else {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}

function renderReceiptIntoDoc(
  doc: jsPDF,
  sale: Sale,
  store: StoreConfig,
  pageWidth: number,
  logoMeta: { width: number; height: number; format: 'PNG' | 'JPEG' | 'WEBP' } | null,
  fbrQrDataUrl: string | null,
  dryRun: boolean,
  isProforma = false
): number {
  const isNarrow = pageWidth <= 60;
  // 80mm roll -> 4mm left/right margin = exact 72mm printable width; 58mm roll -> 3.5mm margin = 51mm printable
  const margin = isNarrow ? 3.5 : 4;
  const contentWidth = pageWidth - margin * 2;
  const centerX = pageWidth / 2;
  const rightX = pageWidth - margin;

  const baseFont = isNarrow ? 7.5 : 8.5;
  const smallFont = isNarrow ? 6.5 : 7.5;
  const titleFont = isNarrow ? 10.5 : 12;
  const lineH = isNarrow ? 3.5 : 4.1;

  // Always start right near top of page (no vertical centering or bottom padding offset)
  let y = 4;

  const drawDashedDivider = () => {
    y += 1.5;
    if (!dryRun) {
      doc.setDrawColor(150);
      doc.setLineWidth(0.2);
      doc.setLineDashPattern([1, 1], 0);
      doc.line(margin, y, rightX, y);
      doc.setLineDashPattern([], 0);
    }
    y += 3.2;
  };

  const drawSolidDivider = () => {
    y += 1.2;
    if (!dryRun) {
      doc.setDrawColor(60);
      doc.setLineWidth(0.3);
      doc.line(margin, y, rightX, y);
    }
    y += 3.6;
  };

  const drawKeyValue = (label: string, value: string, bold = false, fontSize = smallFont) => {
    doc.setFont('helvetica', bold ? 'bold' : 'normal');
    doc.setFontSize(fontSize);
    const maxValW = contentWidth * 0.62;
    const wrappedVal = doc.splitTextToSize(value, maxValW) as string[];
    if (!dryRun) {
      doc.text(label, margin, y);
      wrappedVal.forEach((line, idx) => {
        doc.text(line, rightX, y + idx * (lineH - 0.3), { align: 'right' });
      });
    }
    y += Math.max(1, wrappedVal.length) * (lineH - 0.3) + 0.6;
  };

  // Optional Store Logo
  if (logoMeta && store.logoDataUrl) {
    const maxW = isNarrow ? 22 : 28;
    const maxH = 14;
    const ratio = Math.min(maxW / logoMeta.width, maxH / logoMeta.height);
    const drawW = logoMeta.width * ratio;
    const drawH = logoMeta.height * ratio;
    if (!dryRun) {
      try {
        doc.addImage(store.logoDataUrl, logoMeta.format, centerX - drawW / 2, y, drawW, drawH);
      } catch {
        // Skip unsupported image formats safely
      }
    }
    y += drawH + 2.5;
  }

  // Store Header
  doc.setTextColor(15, 23, 42);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(titleFont);
  const nameLines = doc.splitTextToSize(store.name, contentWidth) as string[];
  nameLines.forEach((line) => {
    if (!dryRun) doc.text(line, centerX, y, { align: 'center' });
    y += lineH + 0.5;
  });

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(smallFont);
  doc.setTextColor(71, 85, 105);

  if (store.address) {
    const addrLines = doc.splitTextToSize(store.address, contentWidth) as string[];
    addrLines.forEach((line) => {
      if (!dryRun) doc.text(line, centerX, y, { align: 'center' });
      y += lineH - 0.5;
    });
  }
  if (store.phone) {
    if (!dryRun) doc.text(`Tel: ${store.phone}`, centerX, y, { align: 'center' });
    y += lineH - 0.4;
  }
  if (store.fbrEnabled && (store.fbrNtn || store.fbrStrn || store.fbrPosId)) {
    const fbrHeaderParts: string[] = [];
    if (store.fbrNtn) fbrHeaderParts.push(`NTN: ${store.fbrNtn}`);
    if (store.fbrStrn) fbrHeaderParts.push(`STRN: ${store.fbrStrn}`);
    if (store.fbrPosId) fbrHeaderParts.push(`POSID: ${store.fbrPosId}`);
    const fbrLine = fbrHeaderParts.join(' · ');
    const fbrLines = doc.splitTextToSize(fbrLine, contentWidth) as string[];
    fbrLines.forEach((line) => {
      if (!dryRun) doc.text(line, centerX, y, { align: 'center' });
      y += lineH - 0.5;
    });
  }

  doc.setTextColor(15, 23, 42);
  drawDashedDivider();

  // Invoice & Order Metadata
  if (isProforma) {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(baseFont);
    if (!dryRun) {
      doc.setTextColor(15, 23, 42);
      doc.text('*** CUSTOMER BILL (UNPAID) ***', centerX, y + 0.5, { align: 'center' });
    }
    y += lineH + 1;
  }
  drawKeyValue(isProforma ? 'Bill Ref' : 'Invoice', sale.invoiceNumber, true);
  drawKeyValue('Date', formatDateTime(sale.createdAt ?? new Date()));

  if (store.businessType === 'restaurant') {
    const tokenLabel = formatDailyToken(sale.tokenNumber);
    if (tokenLabel) {
      drawKeyValue('Daily Token', tokenLabel, true, baseFont);
    }
    const orderText = `${sale.orderType.replace('_', ' ').toUpperCase()}${
      sale.tableNumber ? ` · T-${sale.tableNumber}` : ''
    }`;
    drawKeyValue('Order', orderText, true);
  }
  if (sale.employeeName) {
    drawKeyValue('Staff', sale.employeeName, true);
  }
  if (sale.customerName) {
    drawKeyValue('Customer', sale.customerName);
  }
  if (sale.customerPhone) {
    drawKeyValue('Phone', sale.customerPhone);
  }
  if (sale.customerAddress) {
    drawKeyValue('Address', sale.customerAddress);
  }
  if (!isProforma && sale.status === 'voided') {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(baseFont);
    if (!dryRun) {
      doc.setTextColor(185, 28, 28);
      doc.text('*** VOIDED RECEIPT ***', centerX, y + 1, { align: 'center' });
      doc.setTextColor(15, 23, 42);
    }
    y += lineH + 1;
  }

  drawDashedDivider();

  // Items Header
  const qtyColX = rightX - (isNarrow ? 17 : 22);
  const itemColW = qtyColX - margin - 4;

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(smallFont);
  if (!dryRun) {
    doc.text('Item', margin, y);
    doc.text('Qty', qtyColX, y, { align: 'right' });
    doc.text('Total', rightX, y, { align: 'right' });
  }
  y += 1.6;
  if (!dryRun) {
    doc.setDrawColor(120);
    doc.setLineWidth(0.25);
    doc.line(margin, y, rightX, y);
  }
  y += 3.2;

  // Line Items
  sale.items.forEach((item) => {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(smallFont);
    const wrappedName = doc.splitTextToSize(item.name, itemColW) as string[];
    if (!dryRun) {
      doc.setTextColor(15, 23, 42);
      wrappedName.forEach((line, idx) => {
        doc.text(line, margin, y + idx * (lineH - 0.5));
      });
      doc.setFont('helvetica', 'normal');
      doc.text(String(item.quantity), qtyColX, y, { align: 'right' });
      doc.setFont('helvetica', 'bold');
      doc.text(formatMoney(item.lineTotal, store.currency), rightX, y, { align: 'right' });
    }
    y += wrappedName.length * (lineH - 0.5);

    if (item.note) {
      doc.setFont('helvetica', 'italic');
      doc.setFontSize(smallFont - 0.6);
      const noteLines = doc.splitTextToSize(`Note: ${item.note}`, itemColW) as string[];
      if (!dryRun) {
        doc.setTextColor(71, 85, 105);
        noteLines.forEach((line, idx) => {
          doc.text(line, margin, y + idx * (lineH - 0.6));
        });
      }
      y += noteLines.length * (lineH - 0.6);
    }

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(smallFont - 0.8);
    if (!dryRun) {
      doc.setTextColor(100, 116, 139);
      doc.text(`@ ${formatMoney(item.unitPrice, store.currency)}`, margin, y);
      doc.setTextColor(15, 23, 42);
    }
    y += lineH - 0.2;
  });

  drawDashedDivider();

  // Totals Breakdown (Subtotal -> Discount -> Service Charge -> Delivery Fee -> Tax -> Grand Total)
  drawKeyValue(
    `Subtotal (${sale.itemCount} items)`,
    formatMoney(sale.subtotal, store.currency),
    false,
    baseFont
  );
  if (sale.discount > 0) {
    drawKeyValue(
      'Discount',
      `-${formatMoney(sale.discount, store.currency)}`,
      false,
      baseFont
    );
  }
  if ((sale.serviceChargeAmount ?? 0) > 0) {
    drawKeyValue(
      `Service Charge (${sale.serviceChargeRate ?? 0}%)`,
      formatMoney(sale.serviceChargeAmount ?? 0, store.currency),
      false,
      baseFont
    );
  }
  if ((sale.deliveryFee ?? 0) > 0) {
    drawKeyValue(
      'Delivery Fee',
      formatMoney(sale.deliveryFee ?? 0, store.currency),
      false,
      baseFont
    );
  }
  drawKeyValue(
    `Tax (${sale.taxRate ?? 0}%)`,
    formatMoney(sale.taxAmount ?? 0, store.currency),
    false,
    baseFont
  );

  drawSolidDivider();

  drawKeyValue(
    isProforma ? 'TOTAL PAYABLE' : 'GRAND TOTAL',
    formatMoney(sale.total, store.currency),
    true,
    isNarrow ? 9.5 : 10.5
  );
  y += 1;

  // Payment, Cash Received & Change / Return (omitted on unpaid pre-payment bills)
  if (!isProforma) {
    if (sale.paymentMethod === 'split' && sale.paymentSplit) {
      const split = getSaleTenderBreakdown(sale);
      drawKeyValue('Payment Method', 'SPLIT (MIX)', true, baseFont);
      if (split.cash > 0) {
        drawKeyValue(
          (sale.changeDue ?? 0) > 0 ? 'Cash Applied' : 'Cash',
          formatMoney(split.cash, store.currency),
          false,
          baseFont
        );
        if ((sale.changeDue ?? 0) > 0) {
          drawKeyValue(
            'Cash Received',
            formatMoney(split.cash + (sale.changeDue ?? 0), store.currency),
            false,
            baseFont
          );
          drawKeyValue(
            'Change / Return',
            formatMoney(sale.changeDue ?? 0, store.currency),
            true,
            baseFont
          );
        }
      }
      if (split.card > 0) {
        drawKeyValue('Card', formatMoney(split.card, store.currency), false, baseFont);
      }
      if (split.bank_qr > 0) {
        drawKeyValue('Bank / QR', formatMoney(split.bank_qr, store.currency), false, baseFont);
      }
    } else if (sale.paymentMethod === 'credit') {
      const paidNow = Number(sale.creditPaidAmount ?? 0);
      const addedUdhaar = getSaleCreditAmount(sale);
      drawKeyValue('Payment Method', 'UDHAAR / CREDIT', true, baseFont);
      if (paidNow > 0) {
        drawKeyValue(
          `Paid Now (${(sale.creditInitialMethod ?? 'cash').replace('_', '/').toUpperCase()})`,
          formatMoney(paidNow, store.currency),
          false,
          baseFont
        );
      }
      drawKeyValue('Added to Udhaar', formatMoney(addedUdhaar, store.currency), true, baseFont);
    } else if (sale.paymentMethod === 'cash') {
      drawKeyValue(
        'Cash Received',
        formatMoney(sale.amountTendered, store.currency),
        false,
        baseFont
      );
      drawKeyValue(
        'Change / Return',
        formatMoney(sale.changeDue ?? 0, store.currency),
        true,
        baseFont
      );
    } else {
      const payLabel =
        sale.paymentMethod === 'bank_qr'
          ? sale.digitalProvider === 'jazzcash'
            ? 'JAZZCASH'
            : sale.digitalProvider === 'easypaisa'
            ? 'EASYPAISA'
            : 'BANK/QR'
          : sale.paymentMethod.replace('_', '/').toUpperCase();
      drawKeyValue(
        `Payment (${payLabel})`,
        formatMoney(sale.amountTendered, store.currency),
        false,
        baseFont
      );
      if (sale.digitalTxnRef) {
        drawKeyValue('Wallet Txn Ref', sale.digitalTxnRef, false, smallFont);
      }
      if (sale.digitalPayerMobile) {
        drawKeyValue('Wallet Mobile', sale.digitalPayerMobile, false, smallFont);
      }
    }
  } else {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(smallFont);
    if (!dryRun) {
      doc.text('Payment Pending — Please pay at table or counter', centerX, y + 0.5, { align: 'center' });
    }
    y += lineH;
  }

  drawDashedDivider();

  // FBR Digital Invoice & Verification QR Block
  const showFbrBlock =
    !isProforma &&
    (Boolean(sale.fbrInvoiceNumber) ||
      (store.fbrEnabled &&
        (sale.fbrStatus === 'pending' || sale.fbrStatus === 'failed')));

  if (showFbrBlock) {
    doc.setTextColor(15, 23, 42);
    if (sale.fbrInvoiceNumber) {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(smallFont);
      if (!dryRun) {
        doc.text(
          sale.fbrEnvironment === 'sandbox'
            ? 'FBR POS INVOICE (SANDBOX)'
            : 'FBR POS VERIFIED INVOICE',
          centerX,
          y,
          { align: 'center' }
        );
      }
      y += lineH - 0.2;

      doc.setFont('helvetica', 'bold');
      doc.setFontSize(smallFont);
      const invLines = doc.splitTextToSize(sale.fbrInvoiceNumber, contentWidth) as string[];
      invLines.forEach((line) => {
        if (!dryRun) doc.text(line, centerX, y, { align: 'center' });
        y += lineH - 0.3;
      });

      if (fbrQrDataUrl) {
        const qrSize = isNarrow ? 21 : 25;
        y += 1;
        if (!dryRun) {
          try {
            doc.addImage(fbrQrDataUrl, 'PNG', centerX - qrSize / 2, y, qrSize, qrSize);
          } catch {
            // Skip QR image if encoder fails
          }
        }
        y += qrSize + 2.5;
      }

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(smallFont - 0.6);
      doc.setTextColor(71, 85, 105);
      if (!dryRun) {
        doc.text('Verify via FBR Tax Asaan App', centerX, y, { align: 'center' });
      }
      y += lineH - 0.3;
    } else {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(smallFont - 0.3);
      doc.setTextColor(180, 83, 9);
      if (!dryRun) {
        doc.text('FBR FISCAL SYNC PENDING (OFFLINE QUEUE)', centerX, y, { align: 'center' });
      }
      y += lineH;
      doc.setTextColor(15, 23, 42);
    }

    drawDashedDivider();
  }

  // Footer
  const footer = store.receiptFooter || 'Thank you for your business!';
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(smallFont);
  doc.setTextColor(71, 85, 105);
  const footerLines = doc.splitTextToSize(footer, contentWidth) as string[];
  footerLines.forEach((line) => {
    if (!dryRun) doc.text(line, centerX, y, { align: 'center' });
    y += lineH - 0.4;
  });

  return y + 4;
}

export interface GeneratedReceiptPdf {
  blob: Blob;
  file: File;
  filename: string;
  pageWidthMm: number;
  printableWidthMm: number;
  pageHeightMm: number;
}

export async function generateReceiptPdfFile(
  sale: Sale,
  store: StoreConfig,
  paperWidth: '80mm' | '58mm',
  isProforma = false
): Promise<GeneratedReceiptPdf> {
  const widthMm = paperWidth === '58mm' ? 58 : 80;
  const marginMm = paperWidth === '58mm' ? 3.5 : 4;
  const printableWidthMm = Number((widthMm - marginMm * 2).toFixed(2));
  const logoMeta = store.logoDataUrl ? await loadImageDimensions(store.logoDataUrl) : null;
  const qrPayload = !isProforma ? (sale.fbrQrData || sale.fbrInvoiceNumber || '') : '';
  const fbrQrDataUrl = qrPayload ? await generateQrDataUrl(qrPayload, 220).catch(() => null) : null;

  // First pass: measure exact receipt content height dynamically (generous canvas avoids A4/297mm truncation)
  const measureDoc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: [widthMm, 1200],
  });
  const measuredHeight = renderReceiptIntoDoc(
    measureDoc,
    sale,
    store,
    widthMm,
    logoMeta,
    fbrQrDataUrl,
    true,
    isProforma
  );
  const totalHeight = Math.max(36, Math.ceil(measuredHeight));

  // Second pass: render crisp vector PDF at exact content height; match jsPDF orientation when totalHeight < widthMm so [widthMm, totalHeight] is never swapped
  const pdf = new jsPDF({
    orientation: widthMm > totalHeight ? 'landscape' : 'portrait',
    unit: 'mm',
    format: [widthMm, totalHeight],
  });
  renderReceiptIntoDoc(pdf, sale, store, widthMm, logoMeta, fbrQrDataUrl, false, isProforma);

  const safeInv = sale.invoiceNumber.replace(/[^a-zA-Z0-9_-]/g, '_');
  const filename = `${safeInv}.pdf`;
  const blob = pdf.output('blob');
  const file = new File([blob], filename, { type: 'application/pdf' });
  return {
    blob,
    file,
    filename,
    pageWidthMm: widthMm,
    printableWidthMm,
    pageHeightMm: totalHeight,
  };
}

export function triggerPdfDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}
