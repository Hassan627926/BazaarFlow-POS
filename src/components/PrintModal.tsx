import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Download,
  ExternalLink,
  FileText,
  HelpCircle,
  MessageCircle,
  Printer,
  RefreshCw,
  X,
} from 'lucide-react';
import type {
  CashShift,
  Customer,
  CustomerLedgerEntry,
  Expense,
  PrintJob,
  PurchaseBill,
  ReturnRecord,
  Sale,
  StoreConfig,
  Supplier,
  SupplierPayment,
} from '../types';
import {
  generateQrDataUrl,
  isStoreFbrReady,
  reportReturnCreditNoteToFbrAndSyncFirestore,
  reportSaleToFbrAndSyncFirestore,
  type FbrReturnCreditNotePatch,
  type FbrSyncPatch,
} from '../utils/fbrClient';
import {
  formatDailyToken,
  formatDateTime,
  formatMoney,
  formatSalePaymentLabel,
  getSaleCreditAmount,
  getSaleTenderBreakdown,
  isProductStockTracked,
} from '../utils/posHelpers';
import { getReturnCashInflow, getReturnCashOutflow } from '../utils/returnTransactions';
import {
  BLACKCOPPER_PRINTER_NAME,
  printReceiptWithQzTray,
  QZ_TRAY_SETUP_STEPS,
  QzTrayPrintError,
} from '../utils/escposReceipt';
import { BarcodeSvg } from './BarcodeSvg';

interface PrintModalProps {
  job: PrintJob | null;
  store: StoreConfig;
  onClose: () => void;
  onMarkKotPrinted?: (kotId: string) => void;
  onMarkCounterPrintDone?: (printQueueId: string) => void;
  onSendToCounterPrint?: (job: PrintJob, paperWidth: '80mm' | '58mm') => Promise<void>;
}

function formatWhatsAppNumber(raw: string, currency: string): string {
  let digits = raw.replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('00')) {
    digits = digits.slice(2);
  }
  // Auto-prepend Pakistan country code for 11-digit local mobile numbers (03XXXXXXXXX) when store uses PKR
  if (currency.toUpperCase() === 'PKR' && digits.length === 11 && digits.startsWith('03')) {
    digits = `92${digits.slice(1)}`;
  }
  return digits;
}

function buildWhatsAppReceiptText(sale: Sale, store: StoreConfig, isProforma = false): string {
  const lines: string[] = [];
  lines.push(`*${store.name}*`);
  if (store.address) lines.push(store.address);
  if (store.phone) lines.push(`Tel: ${store.phone}`);
  lines.push('────────────────────');
  if (isProforma) {
    lines.push('*CUSTOMER BILL (UNPAID)*');
  }
  lines.push(`*${isProforma ? 'Bill Ref' : 'Invoice'}:* ${sale.invoiceNumber}`);
  lines.push(`*Date:* ${formatDateTime(sale.createdAt ?? new Date())}`);
  if (store.businessType === 'restaurant') {
    const tokenLabel = formatDailyToken(sale.tokenNumber);
    if (tokenLabel) {
      lines.push(`*Token:* ${tokenLabel}`);
    }
    const orderLabel = sale.orderType.replace('_', ' ').toUpperCase();
    lines.push(`*Order:* ${orderLabel}${sale.tableNumber ? ` · Table ${sale.tableNumber}` : ''}`);
  }
  if (sale.employeeName) lines.push(`*Staff:* ${sale.employeeName}`);
  if (sale.customerName) lines.push(`*Customer:* ${sale.customerName}`);
  if (sale.customerPhone) lines.push(`*Phone:* ${sale.customerPhone}`);
  if (sale.customerAddress) lines.push(`*Address:* ${sale.customerAddress}`);
  if (!isProforma && sale.status === 'voided') lines.push('*STATUS: VOIDED RECEIPT*');
  lines.push('────────────────────');
  lines.push('*Items:*');
  sale.items.forEach((item, idx) => {
    lines.push(`${idx + 1}. ${item.name}`);
    if (item.note) {
      lines.push(`   Note: ${item.note}`);
    }
    lines.push(
      `   ${item.quantity} × ${formatMoney(item.unitPrice, store.currency)} = ${formatMoney(
        item.lineTotal,
        store.currency
      )}`
    );
  });
  lines.push('────────────────────');
  lines.push(`Subtotal (${sale.itemCount} items): ${formatMoney(sale.subtotal, store.currency)}`);
  if (sale.discount > 0) {
    lines.push(`Discount: -${formatMoney(sale.discount, store.currency)}`);
  }
  if ((sale.serviceChargeAmount ?? 0) > 0) {
    lines.push(
      `Service Charge (${sale.serviceChargeRate ?? 0}%): ${formatMoney(
        sale.serviceChargeAmount ?? 0,
        store.currency
      )}`
    );
  }
  if ((sale.deliveryFee ?? 0) > 0) {
    lines.push(`Delivery Fee: ${formatMoney(sale.deliveryFee ?? 0, store.currency)}`);
  }
  lines.push(`Tax (${sale.taxRate ?? 0}%): ${formatMoney(sale.taxAmount ?? 0, store.currency)}`);
  lines.push(`*${isProforma ? 'TOTAL PAYABLE' : 'GRAND TOTAL'}: ${formatMoney(sale.total, store.currency)}*`);
  if (!isProforma) {
    if (sale.paymentMethod === 'split' && sale.paymentSplit) {
      const split = getSaleTenderBreakdown(sale);
      lines.push('*Payment: SPLIT (MIX)*');
      if (split.cash > 0) {
        if ((sale.changeDue ?? 0) > 0) {
          lines.push(
            `  Cash Received: ${formatMoney(split.cash + (sale.changeDue ?? 0), store.currency)} (Applied ${formatMoney(split.cash, store.currency)})`
          );
          lines.push(`  *Change / Return: ${formatMoney(sale.changeDue ?? 0, store.currency)}*`);
        } else {
          lines.push(`  Cash: ${formatMoney(split.cash, store.currency)}`);
        }
      }
      if (split.card > 0) lines.push(`  Card: ${formatMoney(split.card, store.currency)}`);
      if (split.bank_qr > 0) lines.push(`  Bank / QR: ${formatMoney(split.bank_qr, store.currency)}`);
    } else if (sale.paymentMethod === 'cash') {
      lines.push(`Cash Received: ${formatMoney(sale.amountTendered, store.currency)}`);
      lines.push(`*Change / Return: ${formatMoney(sale.changeDue ?? 0, store.currency)}*`);
    } else if (sale.paymentMethod === 'credit') {
      const paidNow = Number(sale.creditPaidAmount ?? 0);
      const creditAdded = getSaleCreditAmount(sale);
      lines.push('*Payment: UDHAAR / CREDIT*');
      if (paidNow > 0) {
        lines.push(
          `Paid Now (${(sale.creditInitialMethod ?? 'cash').replace('_', '/').toUpperCase()}): ${formatMoney(
            paidNow,
            store.currency
          )}`
        );
      }
      lines.push(`*Added to Udhaar: ${formatMoney(creditAdded, store.currency)}*`);
    } else {
      const payLabel =
        sale.paymentMethod === 'bank_qr'
          ? sale.digitalProvider === 'jazzcash'
            ? 'JAZZCASH'
            : sale.digitalProvider === 'easypaisa'
            ? 'EASYPAISA'
            : 'BANK/QR'
          : sale.paymentMethod.replace('_', '/').toUpperCase();
      lines.push(
        `Payment (${payLabel}): ${formatMoney(
          sale.amountTendered,
          store.currency
        )}`
      );
      if (sale.digitalTxnRef) {
        lines.push(`Wallet Ref #: ${sale.digitalTxnRef}`);
      }
      if (sale.digitalPayerMobile) {
        lines.push(`Wallet Mobile: ${sale.digitalPayerMobile}`);
      }
    }
  } else {
    lines.push('_Payment Pending_');
  }
  if (!isProforma && sale.fbrInvoiceNumber) {
    lines.push('────────────────────');
    lines.push(
      `*FBR Invoice #:* ${sale.fbrInvoiceNumber}${
        sale.fbrEnvironment === 'sandbox' ? ' (SANDBOX)' : ''
      }`
    );
  }
  lines.push('────────────────────');
  lines.push(store.receiptFooter || 'Thank you for your business!');
  return lines.join('\n');
}

function buildWhatsAppUdhaarText(
  customer: Customer,
  entry: CustomerLedgerEntry,
  store: StoreConfig
): string {
  const isPayment = entry.type === 'payment';
  const lines: string[] = [];
  lines.push(`*${store.name}*`);
  if (store.phone) lines.push(`Tel: ${store.phone}`);
  lines.push('────────────────────');
  lines.push(isPayment ? '*UDHAAR WASOOLI RECEIPT*' : '*UDHAAR KHATA SLIP*');
  lines.push(`*Customer:* ${customer.name}`);
  if (customer.phone) lines.push(`*Phone:* ${customer.phone}`);
  lines.push(`*Date:* ${formatDateTime(entry.createdAt ?? new Date())}`);
  if (entry.invoiceNumber) lines.push(`*Invoice:* ${entry.invoiceNumber}`);
  lines.push('────────────────────');
  if (isPayment) {
    lines.push(`*Amount Received:* ${formatMoney(entry.amount, store.currency)}`);
    if (entry.paymentMethod) {
      lines.push(`*Mode:* ${entry.paymentMethod.replace('_', '/').toUpperCase()}`);
    }
  } else if (entry.type === 'adjustment') {
    lines.push(`*Adjustment / Void Reversal:* -${formatMoney(entry.amount, store.currency)}`);
  } else {
    lines.push(`*Udhaar Added:* ${formatMoney(entry.amount, store.currency)}`);
  }
  lines.push(`*Remaining Udhaar Balance:* ${formatMoney(entry.balanceAfter, store.currency)}`);
  if (entry.note) lines.push(`*Note:* ${entry.note}`);
  lines.push('────────────────────');
  lines.push(store.receiptFooter || 'Thank you for your business!');
  return lines.join('\n');
}

function buildWhatsAppPurchaseBillText(bill: PurchaseBill, store: StoreConfig): string {
  const lines: string[] = [];
  lines.push(`*${store.name}*`);
  if (store.phone) lines.push(`Tel: ${store.phone}`);
  lines.push('────────────────────');
  lines.push('*SUPPLIER PURCHASE BILL*');
  lines.push(`*Bill #:* ${bill.billNumber}`);
  lines.push(`*Date:* ${bill.dateKey}`);
  lines.push(`*Supplier:* ${bill.supplierName}`);
  if (bill.status === 'voided') lines.push('*STATUS: VOIDED BILL*');
  lines.push('────────────────────');
  bill.items.forEach((it, idx) => {
    lines.push(`${idx + 1}. ${it.name}`);
    lines.push(
      `   ${it.quantity} ${it.unit} × ${formatMoney(it.unitCost, store.currency)} = ${formatMoney(
        it.lineTotal,
        store.currency
      )}`
    );
  });
  lines.push('────────────────────');
  lines.push(`Subtotal: ${formatMoney(bill.subtotal, store.currency)}`);
  if (bill.discount > 0) lines.push(`Discount: -${formatMoney(bill.discount, store.currency)}`);
  if (bill.otherCharges > 0)
    lines.push(`Freight / Charges: +${formatMoney(bill.otherCharges, store.currency)}`);
  lines.push(`*Total Bill: ${formatMoney(bill.total, store.currency)}*`);
  lines.push(`Paid Now: ${formatMoney(bill.paidAmount, store.currency)}`);
  lines.push(`*Balance Due: ${formatMoney(bill.balanceDue, store.currency)}*`);
  if (bill.note) lines.push(`*Note:* ${bill.note}`);
  return lines.join('\n');
}

function buildWhatsAppSupplierSlipText(
  supplier: Supplier,
  entry: SupplierPayment,
  store: StoreConfig
): string {
  const isPay = entry.type === 'payment';
  const lines: string[] = [];
  lines.push(`*${store.name}*`);
  if (store.phone) lines.push(`Tel: ${store.phone}`);
  lines.push('────────────────────');
  lines.push(isPay ? '*SUPPLIER PAYMENT VOUCHER*' : '*SUPPLIER KHATA SLIP*');
  lines.push(`*Supplier:* ${supplier.name}`);
  if (supplier.phone) lines.push(`*Phone:* ${supplier.phone}`);
  lines.push(`*Date:* ${entry.dateKey}`);
  if (entry.billNumber) lines.push(`*Bill #:* ${entry.billNumber}`);
  lines.push('────────────────────');
  if (isPay) {
    lines.push(`*Amount Paid:* ${formatMoney(entry.amount, store.currency)}`);
    if (entry.paymentMethod) {
      lines.push(`*Mode:* ${entry.paymentMethod.replace('_', '/').toUpperCase()}`);
    }
  } else if (entry.type === 'adjustment') {
    lines.push(`*Void Adjustment:* -${formatMoney(entry.amount, store.currency)}`);
  } else {
    lines.push(`*Payable Added:* ${formatMoney(entry.amount, store.currency)}`);
  }
  lines.push(`*Remaining Payable:* ${formatMoney(entry.balanceAfter, store.currency)}`);
  if (entry.note) lines.push(`*Note:* ${entry.note}`);
  return lines.join('\n');
}

function buildWhatsAppReturnText(returnRecord: ReturnRecord, store: StoreConfig): string {
  const lines: string[] = [];
  lines.push(`*${store.name}*`);
  if (store.address) lines.push(store.address);
  if (store.phone) lines.push(`Tel: ${store.phone}`);
  lines.push('────────────────────');
  lines.push('*RETURN / CREDIT NOTE SLIP*');
  lines.push(`*Credit Note #:* ${returnRecord.creditNoteNumber}`);
  lines.push(`*Original Bill:* ${returnRecord.originalInvoiceNumber}`);
  lines.push(`*Date:* ${formatDateTime(returnRecord.createdAt ?? new Date())}`);
  if (returnRecord.customerName) lines.push(`*Customer:* ${returnRecord.customerName}`);
  lines.push('────────────────────');
  lines.push('*Returned Items:*');
  returnRecord.items.forEach((it, idx) => {
    lines.push(`${idx + 1}. ${it.name} (${it.returnQty}x) - ${formatMoney(it.lineRefundTotal, store.currency)}`);
  });
  if (returnRecord.exchangeItems && returnRecord.exchangeItems.length > 0) {
    lines.push('────────────────────');
    lines.push('*Exchange Items:*');
    returnRecord.exchangeItems.forEach((it, idx) => {
      lines.push(`${idx + 1}. ${it.name} (${it.quantity}x) - ${formatMoney(it.lineTotal, store.currency)}`);
    });
  }
  lines.push('────────────────────');
  lines.push(`*Total Refund Value:* ${formatMoney(returnRecord.refundTotal, store.currency)}`);
  if (returnRecord.refundMethod === 'exchange_net') {
    const delta = returnRecord.netExchangeDelta ?? 0;
    lines.push(
      delta >= 0
        ? `*Net Balance Paid:* ${formatMoney(delta, store.currency)}`
        : `*Net Refund Paid:* ${formatMoney(Math.abs(delta), store.currency)}`
    );
  } else if (returnRecord.refundMethod === 'credit_note') {
    lines.push(`*Store Credit Note:* ${formatMoney(returnRecord.refundTotal, store.currency)}`);
  } else if (returnRecord.refundMethod === 'udhaar_adjust') {
    lines.push(`*Udhaar Adjusted:* ${formatMoney(returnRecord.creditReversed ?? 0, store.currency)}`);
    if ((returnRecord.cashRefundedAmount ?? 0) > 0) {
      lines.push(`*Cash Refunded:* ${formatMoney(returnRecord.cashRefundedAmount ?? 0, store.currency)}`);
    }
    if ((returnRecord.creditNoteAmount ?? 0) > 0) {
      lines.push(`*Credit Note Issued:* ${formatMoney(returnRecord.creditNoteAmount ?? 0, store.currency)}`);
    }
  } else {
    lines.push(`*Cash Refunded:* ${formatMoney(returnRecord.refundTotal, store.currency)}`);
  }
  lines.push(`*Reason:* ${returnRecord.reason}`);
  if (returnRecord.fbrCreditNoteNumber) {
    lines.push(`*FBR Credit Note #:* ${returnRecord.fbrCreditNoteNumber}`);
  }
  lines.push('────────────────────');
  lines.push(store.receiptFooter || 'Thank you for your business!');
  return lines.join('\n');
}

export const PrintModal: React.FC<PrintModalProps> = ({
  job,
  store,
  onClose,
  onMarkKotPrinted,
  onMarkCounterPrintDone,
  onSendToCounterPrint,
}) => {
  const [paperWidth, setPaperWidth] = useState<'80mm' | '58mm'>('80mm');
  const [whatsappPhone, setWhatsappPhone] = useState<string>('');
  const [pdfBusy, setPdfBusy] = useState<boolean>(false);
  const [pdfNotice, setPdfNotice] = useState<{ filename: string; mode: 'shared' | 'downloaded' } | null>(null);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [printBlockedNotice, setPrintBlockedNotice] = useState<string | null>(null);
  const [counterPrintSending, setCounterPrintSending] = useState<boolean>(false);
  const [counterPrintSent, setCounterPrintSent] = useState<boolean>(false);
  const [counterPrintError, setCounterPrintError] = useState<string | null>(null);
  const [fbrQrDataUrl, setFbrQrDataUrl] = useState<string>('');
  const [fbrOverride, setFbrOverride] = useState<{ saleId: string; patch: FbrSyncPatch } | null>(null);
  const [fbrReturnOverride, setFbrReturnOverride] = useState<{
    returnId: string;
    patch: FbrReturnCreditNotePatch;
  } | null>(null);
  const [fbrSyncing, setFbrSyncing] = useState<boolean>(false);
  const [fbrReturnSyncing, setFbrReturnSyncing] = useState<boolean>(false);
  const [qzPrinting, setQzPrinting] = useState<boolean>(false);
  const [qzPrintSuccess, setQzPrintSuccess] = useState<string | null>(null);
  const [qzPrintError, setQzPrintError] = useState<string | null>(null);
  const [showQzSetupGuide, setShowQzSetupGuide] = useState<boolean>(false);
  const autoPrintedKeyRef = useRef<string | null>(null);
  const autoSyncedFbrSaleIdsRef = useRef<Set<string>>(new Set());

  const effectiveReceiptSale: Sale | null =
    job && job.type === 'receipt'
      ? fbrOverride && fbrOverride.saleId === job.sale.id
        ? { ...job.sale, ...fbrOverride.patch }
        : job.sale
      : null;

  const effectiveReturnRecord: ReturnRecord | null =
    job && job.type === 'return_slip'
      ? fbrReturnOverride && fbrReturnOverride.returnId === job.returnRecord.id
        ? { ...job.returnRecord, ...fbrReturnOverride.patch }
        : job.returnRecord
      : null;

  const receiptQrText =
    effectiveReceiptSale && job?.type === 'receipt' && !job.isProforma
      ? effectiveReceiptSale.fbrQrData || effectiveReceiptSale.fbrInvoiceNumber || ''
      : effectiveReturnRecord && job?.type === 'return_slip'
      ? effectiveReturnRecord.fbrQrData || effectiveReturnRecord.fbrCreditNoteNumber || ''
      : '';

  useEffect(() => {
    let active = true;
    if (!receiptQrText) {
      setFbrQrDataUrl('');
      return;
    }
    void generateQrDataUrl(receiptQrText, 180)
      .then((url) => {
        if (active) setFbrQrDataUrl(url);
      })
      .catch(() => {
        if (active) setFbrQrDataUrl('');
      });
    return () => {
      active = false;
    };
  }, [receiptQrText]);

  useEffect(() => {
    setPrintBlockedNotice(null);
    setCounterPrintSending(false);
    setCounterPrintSent(false);
    setCounterPrintError(null);
    setQzPrinting(false);
    setQzPrintSuccess(null);
    setQzPrintError(null);
    setShowQzSetupGuide(false);
    if (
      job &&
      (job.type === 'receipt' || job.type === 'kot' || job.type === 'return_slip') &&
      job.initialPaperWidth
    ) {
      setPaperWidth(job.initialPaperWidth);
    }
    if (job && job.type === 'receipt') {
      setWhatsappPhone(job.sale.customerPhone || '');
      setPdfNotice(null);
      setPdfError(null);
    } else if (job && job.type === 'return_slip') {
      setWhatsappPhone(job.returnRecord.customerPhone || '');
      setPdfNotice(null);
      setPdfError(null);
    } else if (job && job.type === 'udhaar_slip') {
      setWhatsappPhone(job.customer.phone || '');
      setPdfNotice(null);
      setPdfError(null);
    } else if (job && job.type === 'purchase_bill') {
      setWhatsappPhone(job.bill.supplierPhone || '');
      setPdfNotice(null);
      setPdfError(null);
    } else if (job && job.type === 'supplier_slip') {
      setWhatsappPhone(job.supplier.phone || '');
      setPdfNotice(null);
      setPdfError(null);
    }
  }, [job]);

  const activeModalSaleIdRef = useRef<string | null>(null);
  activeModalSaleIdRef.current =
    job && job.type === 'receipt' && !job.isProforma ? job.sale.id : null;

  // Automatic FBR sync safety net when opening any pending receipt while online
  useEffect(() => {
    if (
      !job ||
      job.type !== 'receipt' ||
      job.isProforma ||
      !effectiveReceiptSale ||
      !isStoreFbrReady(store) ||
      effectiveReceiptSale.status !== 'completed' ||
      effectiveReceiptSale.fbrInvoiceNumber ||
      effectiveReceiptSale.fbrStatus === 'failed' ||
      effectiveReceiptSale.fbrError ||
      (typeof navigator !== 'undefined' && !navigator.onLine)
    ) {
      return;
    }

    const saleId = effectiveReceiptSale.id;
    if (autoSyncedFbrSaleIdsRef.current.has(saleId)) return;
    autoSyncedFbrSaleIdsRef.current.add(saleId);

    setFbrSyncing(true);
    void reportSaleToFbrAndSyncFirestore({
      store,
      sale: effectiveReceiptSale,
      onResult: (patch) => {
        if (activeModalSaleIdRef.current === saleId) {
          setFbrOverride({ saleId, patch });
        }
      },
    }).finally(() => {
      if (activeModalSaleIdRef.current === saleId) {
        setFbrSyncing(false);
      }
    });
  }, [job, effectiveReceiptSale, store]);

  // Automatic print trigger for dedicated Counter/Kitchen Auto-Print & remote Waiter Counter Print requests
  useEffect(() => {
    const canAutoPrint =
      !onSendToCounterPrint &&
      !fbrSyncing &&
      job &&
      (job.type === 'kot' || job.type === 'receipt') &&
      job.autoPrint;

    if (!canAutoPrint || !job || (job.type !== 'kot' && job.type !== 'receipt')) {
      autoPrintedKeyRef.current = null;
      return;
    }

    const key =
      job.printQueueId || (job.type === 'kot' ? job.kotId : undefined) || job.sale.id;
    if (autoPrintedKeyRef.current === key) return;
    autoPrintedKeyRef.current = key;

    let cancelled = false;
    let beforePrintFired = false;
    const markDone = () => {
      if (job.type === 'kot' && job.kotId && onMarkKotPrinted) {
        onMarkKotPrinted(job.kotId);
      }
      if (job.printQueueId && onMarkCounterPrintDone) {
        onMarkCounterPrintDone(job.printQueueId);
      }
    };

    if (job.type === 'receipt' && effectiveReceiptSale) {
      const timer = window.setTimeout(() => {
        setQzPrinting(true);
        setQzPrintError(null);
        setQzPrintSuccess(null);
        void printReceiptWithQzTray(effectiveReceiptSale, store, {
          isProforma: !!job.isProforma,
          paperWidth,
        })
          .then((res) => {
            if (cancelled) return;
            markDone();
            setQzPrintSuccess(
              `Receipt sent to "${res.printerName}" (${res.columns} chars/line) via QZ Tray.`
            );
            onClose();
          })
          .catch((err) => {
            if (cancelled) return;
            const msg =
              err instanceof Error
                ? err.message
                : `QZ Tray is not running or could not reach "${BLACKCOPPER_PRINTER_NAME}".`;
            setQzPrintError(msg);
            if (err instanceof QzTrayPrintError) {
              setShowQzSetupGuide(true);
            }
          })
          .finally(() => {
            if (!cancelled) setQzPrinting(false);
          });
      }, 240);

      return () => {
        cancelled = true;
        window.clearTimeout(timer);
      };
    }

    const handleBeforePrint = () => {
      beforePrintFired = true;
      markDone();
    };

    const handleAfterPrint = () => {
      markDone();
      onClose();
    };

    window.addEventListener('beforeprint', handleBeforePrint);
    window.addEventListener('afterprint', handleAfterPrint);

    let fallbackNoticeTimer: number | null = null;
    const timer = window.setTimeout(() => {
      try {
        window.print();
      } catch {
        // Handled by beforePrintFired check below
      }
      fallbackNoticeTimer = window.setTimeout(() => {
        if (!beforePrintFired) {
          setPrintBlockedNotice(
            'Waiter print request ready — click the Print button above to send it to your counter printer.'
          );
        }
      }, 450);
    }, 240);

    return () => {
      window.clearTimeout(timer);
      if (fallbackNoticeTimer !== null) {
        window.clearTimeout(fallbackNoticeTimer);
      }
      window.removeEventListener('beforeprint', handleBeforePrint);
      window.removeEventListener('afterprint', handleAfterPrint);
    };
  }, [
    job,
    effectiveReceiptSale,
    store,
    paperWidth,
    fbrSyncing,
    onClose,
    onMarkKotPrinted,
    onMarkCounterPrintDone,
    onSendToCounterPrint,
  ]);

  if (!job) return null;

  const isRemoteCounterPrint = Boolean(
    onSendToCounterPrint && (job.type === 'receipt' || job.type === 'kot')
  );

  const handlePrint = async () => {
    setPrintBlockedNotice(null);
    setCounterPrintError(null);
    setQzPrintError(null);
    setQzPrintSuccess(null);

    if (isRemoteCounterPrint && onSendToCounterPrint) {
      setCounterPrintSending(true);
      try {
        await onSendToCounterPrint(job, paperWidth);
        setCounterPrintSent(true);
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : String(err ?? '');
        setCounterPrintError(
          rawMsg.toLowerCase().includes('permission')
            ? 'Firestore permission denied: please publish the latest firestore.rules in Firebase Console → Firestore Database → Rules.'
            : rawMsg || 'Could not send print request to Main Admin Counter system.'
        );
      } finally {
        setCounterPrintSending(false);
      }
      return;
    }

    if (job.type === 'receipt' && effectiveReceiptSale) {
      setQzPrinting(true);
      try {
        const res = await printReceiptWithQzTray(effectiveReceiptSale, store, {
          isProforma: !!job.isProforma,
          paperWidth,
        });
        if (job.printQueueId && onMarkCounterPrintDone) {
          onMarkCounterPrintDone(job.printQueueId);
        }
        setQzPrintSuccess(
          `Receipt sent to "${res.printerName}" (${res.columns} chars/line, ESC/POS + 3-line feed & cut).`
        );
        setShowQzSetupGuide(false);
      } catch (err) {
        const msg =
          err instanceof Error
            ? err.message
            : `QZ Tray is not running or could not reach "${BLACKCOPPER_PRINTER_NAME}".`;
        setQzPrintError(msg);
        if (err instanceof QzTrayPrintError) {
          setShowQzSetupGuide(true);
        }
      } finally {
        setQzPrinting(false);
      }
      return;
    }

    if (job.type === 'kot' && job.kotId && onMarkKotPrinted) {
      onMarkKotPrinted(job.kotId);
    }
    if (job.type === 'kot' && job.printQueueId && onMarkCounterPrintDone) {
      onMarkCounterPrintDone(job.printQueueId);
    }

    let printEventFired = false;
    const onBeforePrint = () => {
      printEventFired = true;
    };
    window.addEventListener('beforeprint', onBeforePrint, { once: true });

    const startedAt = Date.now();
    try {
      window.print();
    } catch {
      // Blocked or unsupported in embedded webview/iframe
    }
    const syncElapsed = Date.now() - startedAt;

    if (printEventFired || syncElapsed > 150) {
      window.removeEventListener('beforeprint', onBeforePrint);
      return;
    }

    // Give async print dialogs (Android/iOS/Chromium print preview) a moment to fire beforeprint
    await new Promise((resolve) => window.setTimeout(resolve, 260));
    if (printEventFired) {
      window.removeEventListener('beforeprint', onBeforePrint);
      return;
    }

    // Secondary legacy print trigger check
    try {
      const execTriggered = document.execCommand?.('print', false);
      if (execTriggered) {
        await new Promise((resolve) => window.setTimeout(resolve, 120));
      }
    } catch {
      // Ignore unsupported execCommand
    }
    window.removeEventListener('beforeprint', onBeforePrint);

    if (printEventFired) return;

    setPrintBlockedNotice(
      'Direct print is blocked in this embedded preview. Open the Shared App URL directly in Chrome or Edge to print.'
    );
  };

  const isProformaReceipt = job.type === 'receipt' && !!job.isProforma;

  const receiptWhatsAppText =
    job.type === 'receipt' && effectiveReceiptSale
      ? buildWhatsAppReceiptText(effectiveReceiptSale, store, isProformaReceipt)
      : job.type === 'return_slip' && effectiveReturnRecord
      ? buildWhatsAppReturnText(effectiveReturnRecord, store)
      : job.type === 'udhaar_slip'
      ? buildWhatsAppUdhaarText(job.customer, job.entry, store)
      : job.type === 'purchase_bill'
      ? buildWhatsAppPurchaseBillText(job.bill, store)
      : job.type === 'supplier_slip'
      ? buildWhatsAppSupplierSlipText(job.supplier, job.entry, store)
      : '';
  const isWhatsAppSupportedJob =
    job.type === 'receipt' ||
    job.type === 'return_slip' ||
    job.type === 'udhaar_slip' ||
    job.type === 'purchase_bill' ||
    job.type === 'supplier_slip';
  const formattedWaDigits = isWhatsAppSupportedJob
    ? formatWhatsAppNumber(whatsappPhone, store.currency)
    : '';
  const whatsappTextUrl = isWhatsAppSupportedJob
    ? `https://wa.me/${formattedWaDigits}?text=${encodeURIComponent(receiptWhatsAppText)}`
    : '';
  const whatsappPdfCaption =
    job.type === 'receipt' && effectiveReceiptSale
      ? `${isProformaReceipt ? 'Customer Bill (Unpaid)' : 'Bill'} ${effectiveReceiptSale.invoiceNumber} from ${
          store.name
        } — ${isProformaReceipt ? 'Total Payable' : 'Grand Total'}: ${formatMoney(
          effectiveReceiptSale.total,
          store.currency
        )}. Please find the attached PDF bill.`
      : '';
  const whatsappPdfChatUrl =
    job.type === 'receipt'
      ? `https://wa.me/${formattedWaDigits}?text=${encodeURIComponent(whatsappPdfCaption)}`
      : '';

  const handleSyncFbrNow = async () => {
    if (job.type !== 'receipt' || !effectiveReceiptSale || isProformaReceipt || fbrSyncing) return;
    setFbrSyncing(true);
    try {
      await reportSaleToFbrAndSyncFirestore({
        store,
        sale: effectiveReceiptSale,
        onResult: (patch) => {
          setFbrOverride({ saleId: effectiveReceiptSale.id, patch });
        },
      });
    } finally {
      setFbrSyncing(false);
    }
  };

  const handleSyncReturnFbrNow = async () => {
    if (job.type !== 'return_slip' || !effectiveReturnRecord || fbrReturnSyncing) return;
    setFbrReturnSyncing(true);
    try {
      await reportReturnCreditNoteToFbrAndSyncFirestore({
        store,
        returnRecord: effectiveReturnRecord,
        originalSale: job.originalSale,
        onResult: (patch) => {
          setFbrReturnOverride({ returnId: effectiveReturnRecord.id, patch });
        },
      });
    } finally {
      setFbrReturnSyncing(false);
    }
  };

  const handleDownloadPdf = async () => {
    if (job.type !== 'receipt' || !effectiveReceiptSale) return;
    setPdfBusy(true);
    setPdfError(null);
    try {
      const { generateReceiptPdfFile, triggerPdfDownload } = await import('../utils/receiptPdf');
      const { blob, filename } = await generateReceiptPdfFile(
        effectiveReceiptSale,
        store,
        paperWidth,
        isProformaReceipt
      );
      triggerPdfDownload(blob, filename);
      setPdfNotice({ filename, mode: 'downloaded' });
    } catch {
      setPdfError('Could not generate PDF bill. Please try again.');
    } finally {
      setPdfBusy(false);
    }
  };

  const handleSharePdfWhatsApp = async () => {
    if (job.type !== 'receipt' || !effectiveReceiptSale) return;
    setPdfBusy(true);
    setPdfError(null);
    setPdfNotice(null);

    try {
      const { generateReceiptPdfFile, triggerPdfDownload } = await import('../utils/receiptPdf');
      const { blob, file, filename } = await generateReceiptPdfFile(
        effectiveReceiptSale,
        store,
        paperWidth,
        isProformaReceipt
      );

      // On Mobile (Android / iOS) & Web Share File-capable devices, share the real .pdf file directly to WhatsApp
      const nav = navigator as Navigator & {
        canShare?: (data?: ShareData) => boolean;
      };
      if (typeof nav.share === 'function' && typeof nav.canShare === 'function' && nav.canShare({ files: [file] })) {
        try {
          await nav.share({
            files: [file],
            title: `${store.name} — Bill ${job.sale.invoiceNumber}`,
            text: whatsappPdfCaption,
          });
          setPdfNotice({ filename, mode: 'shared' });
          return;
        } catch (shareErr) {
          // If user simply closed the share sheet, do not treat as failure
          if (shareErr instanceof Error && shareErr.name === 'AbortError') {
            return;
          }
          // Otherwise (e.g. iframe restriction or desktop browser), fall through to instant PDF download + WhatsApp chat link
        }
      }

      // Desktop / browser fallback: download the real PDF immediately and display 1-click Open WhatsApp Chat button
      triggerPdfDownload(blob, filename);
      setPdfNotice({ filename, mode: 'downloaded' });
    } catch {
      setPdfError('Could not prepare PDF bill. Please try again.');
    } finally {
      setPdfBusy(false);
    }
  };

  const renderReceipt = (
    sale: Extract<PrintJob, { type: 'receipt' }>['sale'],
    isProforma = false
  ) => {
    const isNarrow = paperWidth === '58mm';
    return (
      <div
        className={`print-receipt-sheet ${isNarrow ? 'print-receipt-58' : ''} mx-auto bg-white text-slate-950 border border-slate-200 rounded-lg p-5 font-mono text-xs leading-relaxed ${
          isNarrow ? 'max-w-[260px]' : 'max-w-[340px]'
        }`}
      >
        <div className="text-center border-b border-dashed border-slate-300 pb-3">
          {store.logoDataUrl && (
            <img
              src={store.logoDataUrl}
              alt={`${store.name} logo`}
              referrerPolicy="no-referrer"
              className="mx-auto mb-2 max-h-14 max-w-[140px] object-contain"
            />
          )}
          <div className="text-base font-bold font-display tracking-tight">{store.name}</div>
          {store.address && <div className="text-[11px] text-slate-600 mt-0.5">{store.address}</div>}
          {store.phone && <div className="text-[11px] text-slate-600">Tel: {store.phone}</div>}
          {store.fbrEnabled && (store.fbrNtn || store.fbrStrn || store.fbrPosId) && (
            <div className="text-[10px] text-slate-600 mt-0.5">
              {[
                store.fbrNtn ? `NTN: ${store.fbrNtn}` : '',
                store.fbrStrn ? `STRN: ${store.fbrStrn}` : '',
                store.fbrPosId ? `POSID: ${store.fbrPosId}` : '',
              ]
                .filter(Boolean)
                .join(' · ')}
            </div>
          )}
          {isProforma && (
            <div className="mt-2 py-1 border-y border-slate-900 text-[11px] font-bold tracking-wider uppercase">
              CUSTOMER BILL (UNPAID)
            </div>
          )}
          {!isProforma && sale.syncSource === 'offline_outbox' && (
            <div className="mt-2 py-1 px-1.5 border border-dashed border-slate-900 rounded text-[10px] font-bold tracking-wider uppercase text-slate-900">
              OFFLINE PROVISIONAL BILL · PENDING SYNC
            </div>
          )}
          {store.businessType === 'restaurant' && formatDailyToken(sale.tokenNumber) && (
            <div className="mt-2 py-1 border border-slate-900 rounded text-sm font-bold tracking-wider">
              TOKEN {formatDailyToken(sale.tokenNumber)}
            </div>
          )}
        </div>

        <div className="py-2.5 border-b border-dashed border-slate-300 space-y-1 text-[11px]">
          <div className="flex justify-between">
            <span>{isProforma ? 'Bill Ref' : 'Invoice'}</span>
            <span className="font-semibold">{sale.invoiceNumber}</span>
          </div>
          <div className="flex justify-between">
            <span>Date</span>
            <span>{formatDateTime(sale.createdAt ?? new Date())}</span>
          </div>
          {store.businessType === 'restaurant' && (
            <div className="flex justify-between">
              <span>Order</span>
              <span className="font-semibold">
                {sale.orderType.replace('_', ' ').toUpperCase()}
                {sale.tableNumber ? ` · T-${sale.tableNumber}` : ''}
              </span>
            </div>
          )}
          {sale.employeeName && (
            <div className="flex justify-between gap-2">
              <span>Staff</span>
              <span className="text-right font-semibold">{sale.employeeName}</span>
            </div>
          )}
          {sale.customerName && (
            <div className="flex justify-between gap-2">
              <span>Customer</span>
              <span className="text-right font-medium">{sale.customerName}</span>
            </div>
          )}
          {sale.customerPhone && (
            <div className="flex justify-between gap-2">
              <span>Phone</span>
              <span className="text-right">{sale.customerPhone}</span>
            </div>
          )}
          {sale.customerAddress && (
            <div className="flex justify-between gap-2">
              <span className="shrink-0">Address</span>
              <span className="text-right">{sale.customerAddress}</span>
            </div>
          )}
          {!isProforma && sale.status === 'voided' && (
            <div className="text-center font-bold text-red-700 pt-1">*** VOIDED RECEIPT ***</div>
          )}
        </div>

        <table className="w-full my-2.5 text-[11px]">
          <thead>
            <tr className="border-b border-slate-300 text-left">
              <th className="pb-1 font-semibold">Item</th>
              <th className="pb-1 text-right font-semibold">Qty</th>
              <th className="pb-1 text-right font-semibold">Total</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-dotted divide-slate-200">
            {sale.items.map((item, idx) => (
              <tr key={`${item.productId}-${idx}`}>
                <td className="py-1.5 pr-2">
                  <div className="font-medium text-slate-900">{item.name}</div>
                  {item.note && (
                    <div className="text-[10px] italic text-slate-700">Note: {item.note}</div>
                  )}
                  <div className="text-[10px] text-slate-500">
                    @ {formatMoney(item.unitPrice, store.currency)}
                  </div>
                </td>
                <td className="py-1.5 text-right align-top tabular-nums">{item.quantity}</td>
                <td className="py-1.5 text-right align-top tabular-nums font-medium">
                  {formatMoney(item.lineTotal, store.currency)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        <div className="border-t border-dashed border-slate-300 pt-2.5 space-y-1 text-[11px]">
          <div className="flex justify-between">
            <span>Subtotal ({sale.itemCount} items)</span>
            <span className="tabular-nums">{formatMoney(sale.subtotal, store.currency)}</span>
          </div>
          {sale.discount > 0 && (
            <div className="flex justify-between">
              <span>Discount</span>
              <span className="tabular-nums">-{formatMoney(sale.discount, store.currency)}</span>
            </div>
          )}
          {(sale.serviceChargeAmount ?? 0) > 0 && (
            <div className="flex justify-between">
              <span>Service Charge ({sale.serviceChargeRate ?? 0}%)</span>
              <span className="tabular-nums">
                {formatMoney(sale.serviceChargeAmount ?? 0, store.currency)}
              </span>
            </div>
          )}
          {(sale.deliveryFee ?? 0) > 0 && (
            <div className="flex justify-between">
              <span>Delivery Fee</span>
              <span className="tabular-nums">
                {formatMoney(sale.deliveryFee ?? 0, store.currency)}
              </span>
            </div>
          )}
          <div className="flex justify-between">
            <span>Tax ({sale.taxRate ?? 0}%)</span>
            <span className="tabular-nums">{formatMoney(sale.taxAmount ?? 0, store.currency)}</span>
          </div>
          <div className="flex justify-between border-t border-slate-300 pt-1.5 text-sm font-bold">
            <span>{isProforma ? 'TOTAL PAYABLE' : 'GRAND TOTAL'}</span>
            <span className="tabular-nums">{formatMoney(sale.total, store.currency)}</span>
          </div>
          {isProforma ? (
            <div className="pt-1.5 text-center text-[11px] font-semibold text-slate-700">
              Payment Pending — Please pay at table or counter
            </div>
          ) : sale.paymentMethod === 'split' && sale.paymentSplit ? (
            (() => {
              const split = getSaleTenderBreakdown(sale);
              return (
                <div className="pt-1.5 space-y-1 border-t border-dashed border-slate-200">
                  <div className="font-semibold text-slate-900">Payment: SPLIT</div>
                  {split.cash > 0 && (
                    <>
                      <div className="flex justify-between">
                        <span>{(sale.changeDue ?? 0) > 0 ? 'Cash Applied' : 'Cash'}</span>
                        <span className="tabular-nums font-medium">
                          {formatMoney(split.cash, store.currency)}
                        </span>
                      </div>
                      {(sale.changeDue ?? 0) > 0 && (
                        <>
                          <div className="flex justify-between text-slate-600">
                            <span>Cash Received</span>
                            <span className="tabular-nums">
                              {formatMoney(split.cash + (sale.changeDue ?? 0), store.currency)}
                            </span>
                          </div>
                          <div className="flex justify-between font-semibold">
                            <span>Change / Return</span>
                            <span className="tabular-nums">
                              {formatMoney(sale.changeDue ?? 0, store.currency)}
                            </span>
                          </div>
                        </>
                      )}
                    </>
                  )}
                  {split.card > 0 && (
                    <div className="flex justify-between">
                      <span>Card</span>
                      <span className="tabular-nums font-medium">
                        {formatMoney(split.card, store.currency)}
                      </span>
                    </div>
                  )}
                  {split.bank_qr > 0 && (
                    <div className="flex justify-between">
                      <span>Bank / QR</span>
                      <span className="tabular-nums font-medium">
                        {formatMoney(split.bank_qr, store.currency)}
                      </span>
                    </div>
                  )}
                </div>
              );
            })()
          ) : sale.paymentMethod === 'cash' ? (
            <>
              <div className="flex justify-between pt-1">
                <span>Cash Received</span>
                <span className="tabular-nums font-medium">
                  {formatMoney(sale.amountTendered, store.currency)}
                </span>
              </div>
              <div className="flex justify-between font-semibold">
                <span>Change / Return</span>
                <span className="tabular-nums">
                  {formatMoney(sale.changeDue ?? 0, store.currency)}
                </span>
              </div>
            </>
          ) : sale.paymentMethod === 'credit' ? (
            <div className="pt-1.5 space-y-1 border-t border-dashed border-slate-200">
              <div className="flex justify-between font-semibold">
                <span>Payment Method</span>
                <span>UDHAAR / CREDIT</span>
              </div>
              {(sale.creditPaidAmount ?? 0) > 0 && (
                <div className="flex justify-between">
                  <span>
                    Paid Now ({(sale.creditInitialMethod ?? 'cash').replace('_', '/').toUpperCase()})
                  </span>
                  <span className="tabular-nums font-medium">
                    {formatMoney(sale.creditPaidAmount ?? 0, store.currency)}
                  </span>
                </div>
              )}
              <div className="flex justify-between font-bold">
                <span>Added to Udhaar</span>
                <span className="tabular-nums">
                  {formatMoney(getSaleCreditAmount(sale), store.currency)}
                </span>
              </div>
            </div>
          ) : (
            <div className="pt-1 space-y-0.5">
              <div className="flex justify-between">
                <span>
                  Payment (
                  {sale.paymentMethod === 'bank_qr'
                    ? sale.digitalProvider === 'jazzcash'
                      ? 'JAZZCASH'
                      : sale.digitalProvider === 'easypaisa'
                      ? 'EASYPAISA'
                      : 'BANK/QR'
                    : sale.paymentMethod.replace('_', '/').toUpperCase()}
                  )
                </span>
                <span className="tabular-nums">{formatMoney(sale.amountTendered, store.currency)}</span>
              </div>
              {sale.digitalTxnRef && (
                <div className="flex justify-between text-[10px] text-slate-600">
                  <span>Wallet Ref #</span>
                  <span className="tabular-nums">{sale.digitalTxnRef}</span>
                </div>
              )}
              {sale.digitalPayerMobile && (
                <div className="flex justify-between text-[10px] text-slate-600">
                  <span>Wallet Mobile</span>
                  <span className="tabular-nums">{sale.digitalPayerMobile}</span>
                </div>
              )}
            </div>
          )}
        </div>

        {!isProforma &&
          (sale.fbrInvoiceNumber ||
            (store.fbrEnabled &&
              (sale.fbrStatus === 'pending' || sale.fbrStatus === 'failed'))) && (
            <div className="mt-3 border-t border-dashed border-slate-300 pt-3 text-center space-y-1.5">
              {sale.fbrInvoiceNumber ? (
                <>
                  <div className="text-[10px] font-bold tracking-wide uppercase text-slate-900">
                    {sale.fbrEnvironment === 'sandbox'
                      ? 'FBR POS INVOICE (SANDBOX)'
                      : 'FBR POS VERIFIED INVOICE'}
                  </div>
                  <div className="text-[11px] font-bold text-slate-950 break-all">
                    {sale.fbrInvoiceNumber}
                  </div>
                  {fbrQrDataUrl && (
                    <img
                      src={fbrQrDataUrl}
                      alt={`FBR QR ${sale.fbrInvoiceNumber}`}
                      className="mx-auto w-24 h-24 object-contain"
                    />
                  )}
                  <div className="text-[10px] text-slate-500">
                    Verify via FBR Tax Asaan App
                  </div>
                </>
              ) : (
                <div className="text-[10px] font-semibold text-amber-700">
                  FBR Fiscal Sync Pending (Saved in Retry Queue)
                </div>
              )}
            </div>
          )}

        <div className="mt-4 border-t border-dashed border-slate-300 pt-3 text-center text-[11px] text-slate-600">
          {store.receiptFooter || 'Thank you for your business!'}
        </div>
      </div>
    );
  };

  const renderKOT = (
    sale: Extract<PrintJob, { type: 'kot' }>['sale'],
    isAddOn?: boolean,
    isRevised?: boolean,
    changeNotes?: string[]
  ) => (
    <div className="print-receipt-sheet mx-auto max-w-[320px] bg-white text-slate-950 border border-slate-200 rounded-lg p-5 font-mono text-xs">
      <div className="text-center border-b-2 border-slate-900 pb-2.5">
        <div className="text-xs font-semibold tracking-wider">
          {isRevised
            ? 'REVISED KITCHEN ORDER TICKET'
            : isAddOn
            ? 'ADD-ON KITCHEN ORDER TICKET'
            : 'KITCHEN ORDER TICKET'}
        </div>
        <div className="text-lg font-bold font-display mt-0.5">{store.name}</div>
      </div>

      <div className="py-3 border-b border-dashed border-slate-400 flex items-center justify-between text-sm font-bold">
        <span>{sale.orderType.replace('_', ' ').toUpperCase()}</span>
        <span>
          {sale.tableNumber
            ? `TABLE ${sale.tableNumber}`
            : formatDailyToken(sale.tokenNumber)
            ? `TOKEN ${formatDailyToken(sale.tokenNumber)}`
            : 'COUNTER'}
        </span>
      </div>

      {formatDailyToken(sale.tokenNumber) && sale.tableNumber && (
        <div className="py-1.5 text-center border-b border-dashed border-slate-300 text-xs font-bold">
          DAILY TOKEN {formatDailyToken(sale.tokenNumber)}
        </div>
      )}

      <div className="py-2 text-[11px] flex justify-between border-b border-dashed border-slate-300">
        <span>#{sale.invoiceNumber}</span>
        <span>{formatDateTime(sale.createdAt ?? new Date())}</span>
      </div>

      {isRevised && changeNotes && changeNotes.length > 0 && (
        <div className="py-2.5 border-b border-dashed border-slate-400 space-y-1">
          <div className="text-[11px] font-bold uppercase tracking-wide">Changes Made:</div>
          {changeNotes.map((note, idx) => (
            <div key={idx} className="text-xs font-bold">
              {note}
            </div>
          ))}
        </div>
      )}

      <div className="py-3 space-y-2">
        {isRevised && (
          <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-600">
            Updated Table Order:
          </div>
        )}
        {sale.items.map((item, idx) => (
          <div key={`${item.productId}-${idx}`} className="space-y-0.5">
            <div className="flex items-start justify-between text-sm">
              <span className="font-bold pr-3 tabular-nums">{item.quantity}x</span>
              <span className="flex-1 font-medium">{item.name}</span>
            </div>
            {item.note && (
              <div className="pl-7 text-xs font-bold uppercase tracking-tight text-slate-900">
                ↳ {item.note}
              </div>
            )}
          </div>
        ))}
      </div>

      {(sale.employeeName || sale.customerName || sale.customerPhone || sale.customerAddress) && (
        <div className="border-t border-dashed border-slate-300 pt-2 space-y-0.5 text-[11px]">
          {sale.employeeName && <div className="font-bold">Staff: {sale.employeeName}</div>}
          {sale.customerName && <div>Customer: {sale.customerName}</div>}
          {sale.customerPhone && <div>Phone: {sale.customerPhone}</div>}
          {sale.customerAddress && <div>Address: {sale.customerAddress}</div>}
        </div>
      )}
    </div>
  );

  const renderBarcodeSheet = (labels: Extract<PrintJob, { type: 'barcodes' }>['labels']) => {
    const expanded = labels.flatMap(({ product, variant, copies }) =>
      Array.from({ length: Math.min(Math.max(copies, 1), 60) }, (_, idx) => ({
        key: `${product.id}-${variant?.id || 'base'}-${idx}`,
        title: variant ? `${product.name} - ${variant.name}` : product.name,
        barcodeValue: (variant?.barcode || '').trim() || product.barcode,
        price: variant ? variant.price : product.sellingPrice,
      }))
    );

    return (
      <div className="print-full-sheet bg-white text-slate-950 p-4 rounded-lg border border-slate-200">
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
          {expanded.map(({ key, title, barcodeValue, price }) => (
            <div
              key={key}
              className="border border-dashed border-slate-300 rounded p-2.5 flex flex-col items-center text-center break-inside-avoid"
            >
              <div className="text-[10px] font-semibold text-slate-600 truncate w-full">
                {store.name}
              </div>
              <div className="text-xs font-semibold text-slate-950 truncate w-full mt-0.5">
                {title}
              </div>
              <div className="my-1.5 flex justify-center w-full">
                <BarcodeSvg value={barcodeValue} height={38} width={1.35} fontSize={10} />
              </div>
              <div className="text-xs font-bold font-mono tabular-nums text-slate-950">
                {formatMoney(price, store.currency)}
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  };

  const renderShiftReport = (shift: CashShift) => {
    const isNarrow = paperWidth === '58mm';
    const isClosed = shift.status === 'closed';
    const diff = Number(shift.difference ?? 0);
    return (
      <div
        className={`print-receipt-sheet ${isNarrow ? 'print-receipt-58' : ''} mx-auto bg-white text-slate-950 border border-slate-200 rounded-lg p-5 font-mono text-xs leading-relaxed ${
          isNarrow ? 'max-w-[260px]' : 'max-w-[340px]'
        }`}
      >
        <div className="text-center border-b border-dashed border-slate-300 pb-3">
          <div className="text-base font-bold font-display tracking-tight">{store.name}</div>
          {store.address && <div className="text-[11px] text-slate-600 mt-0.5">{store.address}</div>}
          {store.phone && <div className="text-[11px] text-slate-600">Tel: {store.phone}</div>}
          <div className="mt-2 py-1 border-y border-slate-900 text-[11px] font-bold tracking-wider uppercase">
            {isClosed ? 'CASH DRAWER SHIFT SLIP' : 'LIVE DRAWER SNAPSHOT'}
          </div>
        </div>

        <div className="py-2.5 border-b border-dashed border-slate-300 space-y-1 text-[11px]">
          <div className="flex justify-between">
            <span>Shift Date</span>
            <span className="font-semibold">{shift.dateKey}</span>
          </div>
          <div className="flex justify-between">
            <span>Status</span>
            <span className="font-semibold uppercase">{shift.status}</span>
          </div>
          <div className="flex justify-between gap-2">
            <span>Opened By</span>
            <span className="text-right font-semibold">{shift.openedBy}</span>
          </div>
          <div className="flex justify-between gap-2">
            <span>Opened At</span>
            <span className="text-right">{formatDateTime(shift.openedAt ?? new Date())}</span>
          </div>
          {isClosed && (
            <>
              <div className="flex justify-between gap-2">
                <span>Closed By</span>
                <span className="text-right font-semibold">{shift.closedBy || shift.openedBy}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span>Closed At</span>
                <span className="text-right">{formatDateTime(shift.closedAt ?? new Date())}</span>
              </div>
            </>
          )}
        </div>

        <div className="py-2.5 border-b border-dashed border-slate-300 space-y-1.5 text-[11px]">
          <div className="flex justify-between">
            <span>Opening Cash Float</span>
            <span className="tabular-nums">{formatMoney(shift.openingCash, store.currency)}</span>
          </div>
          <div className="flex justify-between">
            <span>+ Cash Sales</span>
            <span className="tabular-nums">{formatMoney(shift.cashSalesTotal, store.currency)}</span>
          </div>
          {(shift.cashRecoveriesTotal ?? 0) > 0 && (
            <div className="flex justify-between">
              <span>+ Cash Wasooli</span>
              <span className="tabular-nums">
                {formatMoney(shift.cashRecoveriesTotal ?? 0, store.currency)}
              </span>
            </div>
          )}
          {(shift.cashExchangeInTotal ?? 0) > 0 && (
            <div className="flex justify-between">
              <span>+ Exchange Cash</span>
              <span className="tabular-nums">
                {formatMoney(shift.cashExchangeInTotal ?? 0, store.currency)}
              </span>
            </div>
          )}
          {(shift.cashInAdjustments ?? 0) > 0 && (
            <div className="flex justify-between">
              <span>+ Cash Added</span>
              <span className="tabular-nums">
                {formatMoney(shift.cashInAdjustments, store.currency)}
              </span>
            </div>
          )}
          <div className="flex justify-between">
            <span>- Cash Expenses</span>
            <span className="tabular-nums">
              -{formatMoney(shift.cashExpensesTotal, store.currency)}
            </span>
          </div>
          {(shift.cashSupplierPaidTotal ?? 0) > 0 && (
            <div className="flex justify-between">
              <span>- Cash Suppliers</span>
              <span className="tabular-nums">
                -{formatMoney(shift.cashSupplierPaidTotal ?? 0, store.currency)}
              </span>
            </div>
          )}
          {(shift.cashReturnsTotal ?? 0) > 0 && (
            <div className="flex justify-between">
              <span>- Cash Returns</span>
              <span className="tabular-nums">
                -{formatMoney(shift.cashReturnsTotal ?? 0, store.currency)}
              </span>
            </div>
          )}
          {(shift.cashOutAdjustments ?? 0) > 0 && (
            <div className="flex justify-between">
              <span>- Cash Drops</span>
              <span className="tabular-nums">
                -{formatMoney(shift.cashOutAdjustments, store.currency)}
              </span>
            </div>
          )}
          <div className="flex justify-between border-t border-slate-300 pt-1.5 font-bold text-xs">
            <span>Expected Drawer</span>
            <span className="tabular-nums">
              {formatMoney(shift.expectedClosingCash, store.currency)}
            </span>
          </div>
          {isClosed && (
            <>
              <div className="flex justify-between font-bold text-xs">
                <span>Actual Counted</span>
                <span className="tabular-nums">
                  {formatMoney(shift.actualClosingCash, store.currency)}
                </span>
              </div>
              <div className="flex justify-between font-bold border-t border-dashed border-slate-300 pt-1.5">
                <span>Difference</span>
                <span className="tabular-nums">
                  {Math.abs(diff) < 0.01
                    ? 'EXACT (0.00)'
                    : `${diff > 0 ? '+' : ''}${formatMoney(diff, store.currency)} ${
                        diff > 0 ? 'EXCESS' : 'SHORT'
                      }`}
                </span>
              </div>
            </>
          )}
        </div>

        {shift.notes && (
          <div className="py-2 text-[11px] text-slate-700 border-b border-dashed border-slate-300">
            <span className="font-semibold">Notes: </span>
            {shift.notes}
          </div>
        )}

        <div className="mt-3 text-center text-[10px] text-slate-500">
          Printed {formatDateTime(new Date())}
        </div>
      </div>
    );
  };

  const renderDailyReport = (
    dateKey: string,
    sales: Extract<PrintJob, { type: 'daily_report' }>['sales'],
    products: Extract<PrintJob, { type: 'daily_report' }>['products'],
    expenses: Expense[] = [],
    returns: ReturnRecord[] = []
  ) => {
    const daySales = sales.filter((s) => s.dateKey === dateKey);
    const dayExpenses = expenses.filter((e) => e.dateKey === dateKey);
    const dayReturns = returns.filter((r) => r.dateKey === dateKey);
    const completed = daySales.filter((s) => s.status === 'completed');
    const voided = daySales.filter((s) => s.status === 'voided');

    const returnRevenueDelta = dayReturns.reduce(
      (acc, r) => acc + ((r.exchangeNewTotal ?? 0) - r.refundTotal),
      0
    );
    const returnCostDelta = dayReturns.reduce(
      (acc, r) => acc + ((r.exchangeNewCostTotal ?? 0) - r.returnCostTotal),
      0
    );
    const returnProfitDelta = dayReturns.reduce((acc, r) => {
      const exProfit = (r.exchangeNewSubtotal ?? 0) - (r.exchangeNewCostTotal ?? 0);
      const retProfitLost = r.refundSubtotal - r.refundDiscount - r.returnCostTotal;
      return acc + (exProfit - retProfitLost);
    }, 0);
    const returnTaxDelta = dayReturns.reduce(
      (acc, r) => acc + ((r.exchangeNewTax ?? 0) - r.refundTax),
      0
    );
    const totalRefundsIssued = dayReturns.reduce((acc, r) => acc + r.refundTotal, 0);
    const cashReturnsOut = dayReturns.reduce((acc, r) => acc + getReturnCashOutflow(r), 0);
    const cashExchangeIn = dayReturns.reduce((acc, r) => acc + getReturnCashInflow(r), 0);

    const grossRevenue = Math.max(
      0,
      completed.reduce((acc, s) => acc + s.total, 0) + returnRevenueDelta
    );
    const totalCost = Math.max(
      0,
      completed.reduce((acc, s) => acc + s.totalCost, 0) + returnCostDelta
    );
    const grossProfit = completed.reduce((acc, s) => acc + s.profit, 0) + returnProfitDelta;
    const totalExpenses = dayExpenses.reduce((acc, e) => acc + e.amount, 0);
    const cashExpenses = dayExpenses
      .filter((e) => e.paymentMethod === 'cash')
      .reduce((acc, e) => acc + e.amount, 0);
    const netProfit = grossProfit - totalExpenses;
    const totalTax = Math.max(
      0,
      completed.reduce((acc, s) => acc + s.taxAmount, 0) + returnTaxDelta
    );
    const totalDiscount = completed.reduce((acc, s) => acc + s.discount, 0);
    const totalServiceCharge = completed.reduce((acc, s) => acc + (s.serviceChargeAmount ?? 0), 0);
    const totalDeliveryFee = completed.reduce((acc, s) => acc + (s.deliveryFee ?? 0), 0);
    const rawTenders = completed.reduce(
      (acc, s) => {
        const b = getSaleTenderBreakdown(s);
        return {
          cashSales: acc.cashSales + b.cash,
          cardSales: acc.cardSales + b.card,
          qrSales: acc.qrSales + b.bank_qr,
        };
      },
      { cashSales: 0, cardSales: 0, qrSales: 0 }
    );
    let { cashSales, cardSales, qrSales } = rawTenders;
    for (const r of dayReturns) {
      if (r.refundMethod === 'cash') {
        cashSales -= r.cashRefundedAmount ?? r.refundTotal;
      } else if (r.refundMethod === 'udhaar_adjust') {
        cashSales -= r.cashRefundedAmount ?? 0;
      } else if (r.refundMethod === 'exchange_net') {
        const delta = r.netExchangeDelta ?? 0;
        const method = r.exchangeNetMethod ?? 'cash';
        if (delta < 0) {
          if (method === 'cash') cashSales -= r.cashRefundedAmount ?? Math.abs(delta);
          else if (method === 'card') cardSales -= Math.abs(delta);
          else if (method === 'bank_qr') qrSales -= Math.abs(delta);
        } else if (delta > 0) {
          if (method === 'cash') cashSales += delta;
          else if (method === 'card') cardSales += delta;
          else if (method === 'bank_qr') qrSales += delta;
        }
      }
    }
    const creditIssued = Math.max(
      0,
      completed.reduce((acc, s) => acc + getSaleCreditAmount(s), 0) -
        dayReturns.reduce((acc, r) => acc + (r.creditReversed ?? 0), 0)
    );
    const lowStockCount = products.filter(
      (p) => isProductStockTracked(p) && p.stock <= p.minStock
    ).length;

    return (
      <div className="print-full-sheet bg-white text-slate-950 border border-slate-200 rounded-lg p-6 space-y-5">
        <div className="flex items-start justify-between border-b border-slate-200 pb-4">
          <div className="flex items-center gap-3">
            {store.logoDataUrl && (
              <img
                src={store.logoDataUrl}
                alt={store.name}
                referrerPolicy="no-referrer"
                className="w-12 h-12 object-contain"
              />
            )}
            <div>
              <h2 className="text-xl font-bold font-display">{store.name}</h2>
              <p className="text-xs text-slate-600">
                Owner Daily Summary Report (Z-Report) · {dateKey}
              </p>
            </div>
          </div>
          <div className="text-right text-xs text-slate-600 font-mono">
            <div>Generated: {new Date().toLocaleDateString()}</div>
            <div>Mode: {store.businessType === 'retail' ? 'Retail Shop' : 'Restaurant'}</div>
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
          <div className="border border-slate-200 rounded-lg p-3">
            <div className="text-xs text-slate-500">Net Revenue</div>
            <div className="text-base font-bold font-mono tabular-nums mt-1">
              {formatMoney(grossRevenue, store.currency)}
            </div>
          </div>
          <div className="border border-slate-200 rounded-lg p-3">
            <div className="text-xs text-slate-500">Gross Profit</div>
            <div className="text-base font-bold font-mono tabular-nums mt-1">
              {formatMoney(grossProfit, store.currency)}
            </div>
          </div>
          <div className="border border-slate-200 rounded-lg p-3">
            <div className="text-xs text-slate-500">Daily Expenses</div>
            <div className="text-base font-bold font-mono tabular-nums mt-1 text-red-700">
              {formatMoney(totalExpenses, store.currency)}
            </div>
          </div>
          <div className="border border-slate-200 rounded-lg p-3">
            <div className="text-xs text-slate-500">Net Profit</div>
            <div className="text-base font-bold font-mono tabular-nums mt-1 text-emerald-700">
              {formatMoney(netProfit, store.currency)}
            </div>
          </div>
          <div className="border border-slate-200 rounded-lg p-3">
            <div className="text-xs text-slate-500">Completed Orders</div>
            <div className="text-base font-bold font-mono tabular-nums mt-1">
              {completed.length}{' '}
              <span className="text-xs font-normal text-slate-500">
                ({voided.length} void · {dayReturns.length} ret · {lowStockCount} low)
              </span>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
          <div className="border border-slate-200 rounded-lg p-4 space-y-2">
            <div className="font-semibold text-sm text-slate-900">Payment Tender Breakdown</div>
            <div className="flex justify-between">
              <span>Net Cash Sales</span>
              <span className="font-mono tabular-nums">{formatMoney(cashSales, store.currency)}</span>
            </div>
            <div className="flex justify-between">
              <span>Net Card Terminal</span>
              <span className="font-mono tabular-nums">{formatMoney(cardSales, store.currency)}</span>
            </div>
            <div className="flex justify-between">
              <span>Net Bank Transfer / QR</span>
              <span className="font-mono tabular-nums">{formatMoney(qrSales, store.currency)}</span>
            </div>
            {creditIssued > 0 && (
              <div className="flex justify-between text-amber-700">
                <span>Net Udhaar / Credit Issued</span>
                <span className="font-mono tabular-nums">
                  {formatMoney(creditIssued, store.currency)}
                </span>
              </div>
            )}
            {dayReturns.length > 0 && (
              <div className="flex justify-between text-amber-700">
                <span>Returns ({dayReturns.length}) · Cash Out / Exch In</span>
                <span className="font-mono tabular-nums">
                  -{formatMoney(cashReturnsOut, store.currency)} / +{formatMoney(cashExchangeIn, store.currency)} (Val {formatMoney(totalRefundsIssued, store.currency)})
                </span>
              </div>
            )}
            <div className="flex justify-between border-t border-slate-200 pt-1.5 text-red-700">
              <span>Cash Paid Expenses</span>
              <span className="font-mono tabular-nums">-{formatMoney(cashExpenses, store.currency)}</span>
            </div>
          </div>

          <div className="border border-slate-200 rounded-lg p-4 space-y-2">
            <div className="font-semibold text-sm text-slate-900">Financial Adjustments</div>
            <div className="flex justify-between">
              <span>Cost of Goods Sold (COGS)</span>
              <span className="font-mono tabular-nums">{formatMoney(totalCost, store.currency)}</span>
            </div>
            <div className="flex justify-between">
              <span>Sales Tax Collected</span>
              <span className="font-mono tabular-nums">{formatMoney(totalTax, store.currency)}</span>
            </div>
            {store.businessType === 'restaurant' && (
              <>
                <div className="flex justify-between">
                  <span>Service Charges Collected</span>
                  <span className="font-mono tabular-nums">
                    {formatMoney(totalServiceCharge, store.currency)}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span>Delivery Fees Collected</span>
                  <span className="font-mono tabular-nums">
                    {formatMoney(totalDeliveryFee, store.currency)}
                  </span>
                </div>
              </>
            )}
            <div className="flex justify-between">
              <span>Discounts Granted</span>
              <span className="font-mono tabular-nums">{formatMoney(totalDiscount, store.currency)}</span>
            </div>
            <div className="flex justify-between font-semibold border-t border-slate-200 pt-1.5">
              <span>Total Expenses ({dayExpenses.length})</span>
              <span className="font-mono tabular-nums text-red-700">
                -{formatMoney(totalExpenses, store.currency)}
              </span>
            </div>
          </div>
        </div>

        <div>
          <div className="font-semibold text-sm text-slate-900 mb-2">
            Transactions on {dateKey} ({daySales.length})
          </div>
          <table className="w-full text-xs border-collapse">
            <thead>
              <tr className="border-b border-slate-300 text-left text-slate-600">
                <th className="py-1.5">Invoice</th>
                <th className="py-1.5">Payment</th>
                <th className="py-1.5">Status</th>
                <th className="py-1.5 text-right">Items</th>
                <th className="py-1.5 text-right">Total</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {daySales.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-4 text-center text-slate-500">
                    No sales recorded on this date.
                  </td>
                </tr>
              ) : (
                daySales.map((s) => (
                  <tr key={s.id}>
                    <td className="py-1.5 font-mono">{s.invoiceNumber}</td>
                    <td className="py-1.5 uppercase">{formatSalePaymentLabel(s, store.currency)}</td>
                    <td className="py-1.5 capitalize">{s.status}</td>
                    <td className="py-1.5 text-right font-mono tabular-nums">{s.itemCount}</td>
                    <td className="py-1.5 text-right font-mono tabular-nums font-medium">
                      {formatMoney(s.total, store.currency)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    );
  };

  const renderUdhaarSlip = (customer: Customer, entry: CustomerLedgerEntry) => {
    const isNarrow = paperWidth === '58mm';
    const isPayment = entry.type === 'payment';
    const slipTitle = isPayment
      ? 'UDHAAR WASOOLI RECEIPT'
      : entry.type === 'opening_balance'
      ? 'OPENING KHATA SLIP'
      : entry.type === 'adjustment'
      ? 'UDHAAR ADJUSTMENT SLIP'
      : 'UDHAAR KHATA SLIP';

    return (
      <div
        className={`print-receipt-sheet ${isNarrow ? 'print-receipt-58' : ''} mx-auto bg-white text-slate-950 border border-slate-200 rounded-lg p-5 font-mono text-xs leading-relaxed ${
          isNarrow ? 'max-w-[260px]' : 'max-w-[340px]'
        }`}
      >
        <div className="text-center border-b border-dashed border-slate-300 pb-3">
          {store.logoDataUrl && (
            <img
              src={store.logoDataUrl}
              alt={`${store.name} logo`}
              referrerPolicy="no-referrer"
              className="mx-auto mb-2 max-h-14 max-w-[140px] object-contain"
            />
          )}
          <div className="text-base font-bold font-display tracking-tight">{store.name}</div>
          {store.address && <div className="text-[11px] text-slate-600 mt-0.5">{store.address}</div>}
          {store.phone && <div className="text-[11px] text-slate-600">Tel: {store.phone}</div>}
          <div className="mt-2 py-1 border-y border-slate-900 text-[11px] font-bold tracking-wider uppercase">
            {slipTitle}
          </div>
        </div>

        <div className="py-2.5 border-b border-dashed border-slate-300 space-y-1 text-[11px]">
          <div className="flex justify-between gap-2">
            <span>Customer</span>
            <span className="text-right font-semibold">{customer.name}</span>
          </div>
          {customer.phone && (
            <div className="flex justify-between gap-2">
              <span>Phone</span>
              <span className="text-right">{customer.phone}</span>
            </div>
          )}
          <div className="flex justify-between gap-2">
            <span>Date</span>
            <span className="text-right">{formatDateTime(entry.createdAt ?? new Date())}</span>
          </div>
          {entry.invoiceNumber && (
            <div className="flex justify-between gap-2">
              <span>Invoice</span>
              <span className="text-right font-semibold">{entry.invoiceNumber}</span>
            </div>
          )}
          {entry.employeeName && (
            <div className="flex justify-between gap-2">
              <span>Staff</span>
              <span className="text-right">{entry.employeeName}</span>
            </div>
          )}
        </div>

        <div className="py-2.5 border-b border-dashed border-slate-300 space-y-1.5 text-[11px]">
          <div className="flex justify-between font-semibold text-xs">
            <span>
              {isPayment
                ? 'Amount Received (Wasooli)'
                : entry.type === 'adjustment'
                ? 'Adjustment / Reversal'
                : 'Udhaar Added'}
            </span>
            <span className="tabular-nums">
              {entry.type === 'adjustment' ? '-' : ''}
              {formatMoney(entry.amount, store.currency)}
            </span>
          </div>
          {isPayment && entry.paymentMethod && (
            <div className="flex justify-between">
              <span>Payment Mode</span>
              <span className="uppercase font-medium">
                {entry.paymentMethod.replace('_', '/')}
              </span>
            </div>
          )}
          <div className="flex justify-between border-t border-slate-300 pt-1.5 font-bold text-sm">
            <span>Remaining Balance</span>
            <span className="tabular-nums">{formatMoney(entry.balanceAfter, store.currency)}</span>
          </div>
        </div>

        {entry.note && (
          <div className="py-2 text-[11px] text-slate-700 border-b border-dashed border-slate-300">
            <span className="font-semibold">Note: </span>
            {entry.note}
          </div>
        )}

        <div className="mt-4 text-center text-[11px] text-slate-600">
          {store.receiptFooter || 'Thank you for your business!'}
        </div>
      </div>
    );
  };

  const renderPurchaseBill = (bill: PurchaseBill) => {
    const isNarrow = paperWidth === '58mm';
    return (
      <div
        className={`print-receipt-sheet ${isNarrow ? 'print-receipt-58' : ''} mx-auto bg-white text-slate-950 border border-slate-200 rounded-lg p-5 font-mono text-xs leading-relaxed ${
          isNarrow ? 'max-w-[260px]' : 'max-w-[340px]'
        }`}
      >
        <div className="text-center border-b border-dashed border-slate-300 pb-3">
          {store.logoDataUrl && (
            <img
              src={store.logoDataUrl}
              alt={`${store.name} logo`}
              referrerPolicy="no-referrer"
              className="mx-auto mb-2 max-h-14 max-w-[140px] object-contain"
            />
          )}
          <div className="text-base font-bold font-display tracking-tight">{store.name}</div>
          {store.address && <div className="text-[11px] text-slate-600 mt-0.5">{store.address}</div>}
          {store.phone && <div className="text-[11px] text-slate-600">Tel: {store.phone}</div>}
          <div className="mt-2 py-1 border-y border-slate-900 text-[11px] font-bold tracking-wider uppercase">
            SUPPLIER PURCHASE BILL
          </div>
        </div>

        <div className="py-2.5 border-b border-dashed border-slate-300 space-y-1 text-[11px]">
          <div className="flex justify-between">
            <span>Bill #</span>
            <span className="font-semibold">{bill.billNumber}</span>
          </div>
          <div className="flex justify-between">
            <span>Date</span>
            <span>{bill.dateKey}</span>
          </div>
          <div className="flex justify-between gap-2">
            <span>Supplier</span>
            <span className="text-right font-semibold">{bill.supplierName}</span>
          </div>
          {bill.supplierPhone && (
            <div className="flex justify-between gap-2">
              <span>Phone</span>
              <span className="text-right">{bill.supplierPhone}</span>
            </div>
          )}
          {bill.status === 'voided' && (
            <div className="text-center font-bold text-red-700 pt-1">*** VOIDED PURCHASE BILL ***</div>
          )}
        </div>

        <table className="w-full my-2.5 text-[11px]">
          <thead>
            <tr className="border-b border-slate-300 text-left">
              <th className="pb-1 font-semibold">Item</th>
              <th className="pb-1 text-right font-semibold">Qty</th>
              <th className="pb-1 text-right font-semibold">Total</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-dotted divide-slate-200">
            {bill.items.map((it, idx) => (
              <tr key={`${it.name}-${idx}`}>
                <td className="py-1.5 pr-2">
                  <div className="font-medium text-slate-900">{it.name}</div>
                  <div className="text-[10px] text-slate-500">
                    @ {formatMoney(it.unitCost, store.currency)} / {it.unit}
                  </div>
                </td>
                <td className="py-1.5 text-right align-top tabular-nums">{it.quantity}</td>
                <td className="py-1.5 text-right align-top tabular-nums font-medium">
                  {formatMoney(it.lineTotal, store.currency)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        <div className="border-t border-dashed border-slate-300 pt-2.5 space-y-1 text-[11px]">
          <div className="flex justify-between">
            <span>Subtotal ({bill.itemCount} qty)</span>
            <span className="tabular-nums">{formatMoney(bill.subtotal, store.currency)}</span>
          </div>
          {bill.discount > 0 && (
            <div className="flex justify-between">
              <span>Discount</span>
              <span className="tabular-nums">-{formatMoney(bill.discount, store.currency)}</span>
            </div>
          )}
          {bill.otherCharges > 0 && (
            <div className="flex justify-between">
              <span>Freight / Charges</span>
              <span className="tabular-nums">+{formatMoney(bill.otherCharges, store.currency)}</span>
            </div>
          )}
          <div className="flex justify-between border-t border-slate-300 pt-1.5 text-sm font-bold">
            <span>NET BILL TOTAL</span>
            <span className="tabular-nums">{formatMoney(bill.total, store.currency)}</span>
          </div>
          <div className="flex justify-between">
            <span>
              Paid ({(bill.paymentMethod === 'credit' ? bill.initialPaymentMethod ?? 'credit' : bill.paymentMethod).replace('_', '/').toUpperCase()})
            </span>
            <span className="tabular-nums font-medium">{formatMoney(bill.paidAmount, store.currency)}</span>
          </div>
          <div className="flex justify-between font-bold">
            <span>Balance Due</span>
            <span className="tabular-nums">{formatMoney(bill.balanceDue, store.currency)}</span>
          </div>
        </div>

        {bill.note && (
          <div className="mt-2 py-2 text-[11px] text-slate-700 border-t border-dashed border-slate-300">
            <span className="font-semibold">Note: </span>
            {bill.note}
          </div>
        )}

        <div className="mt-3 text-center text-[10px] text-slate-500">
          Printed {formatDateTime(new Date())}
        </div>
      </div>
    );
  };

  const renderSupplierSlip = (supplier: Supplier, entry: SupplierPayment) => {
    const isNarrow = paperWidth === '58mm';
    const isPay = entry.type === 'payment';
    const slipTitle = isPay
      ? 'SUPPLIER PAYMENT SLIP'
      : entry.type === 'opening_balance'
      ? 'OPENING PAYABLE SLIP'
      : entry.type === 'adjustment'
      ? 'SUPPLIER ADJUSTMENT SLIP'
      : 'SUPPLIER BILL SLIP';

    return (
      <div
        className={`print-receipt-sheet ${isNarrow ? 'print-receipt-58' : ''} mx-auto bg-white text-slate-950 border border-slate-200 rounded-lg p-5 font-mono text-xs leading-relaxed ${
          isNarrow ? 'max-w-[260px]' : 'max-w-[340px]'
        }`}
      >
        <div className="text-center border-b border-dashed border-slate-300 pb-3">
          {store.logoDataUrl && (
            <img
              src={store.logoDataUrl}
              alt={`${store.name} logo`}
              referrerPolicy="no-referrer"
              className="mx-auto mb-2 max-h-14 max-w-[140px] object-contain"
            />
          )}
          <div className="text-base font-bold font-display tracking-tight">{store.name}</div>
          {store.address && <div className="text-[11px] text-slate-600 mt-0.5">{store.address}</div>}
          {store.phone && <div className="text-[11px] text-slate-600">Tel: {store.phone}</div>}
          <div className="mt-2 py-1 border-y border-slate-900 text-[11px] font-bold tracking-wider uppercase">
            {slipTitle}
          </div>
        </div>

        <div className="py-2.5 border-b border-dashed border-slate-300 space-y-1 text-[11px]">
          <div className="flex justify-between gap-2">
            <span>Supplier</span>
            <span className="text-right font-semibold">{supplier.name}</span>
          </div>
          {supplier.contactPerson && (
            <div className="flex justify-between gap-2">
              <span>Contact</span>
              <span className="text-right">{supplier.contactPerson}</span>
            </div>
          )}
          {supplier.phone && (
            <div className="flex justify-between gap-2">
              <span>Phone</span>
              <span className="text-right">{supplier.phone}</span>
            </div>
          )}
          <div className="flex justify-between gap-2">
            <span>Date</span>
            <span className="text-right">{entry.dateKey}</span>
          </div>
          {entry.billNumber && (
            <div className="flex justify-between gap-2">
              <span>Bill #</span>
              <span className="text-right font-semibold">{entry.billNumber}</span>
            </div>
          )}
          {entry.employeeName && (
            <div className="flex justify-between gap-2">
              <span>Staff</span>
              <span className="text-right">{entry.employeeName}</span>
            </div>
          )}
        </div>

        <div className="py-2.5 border-b border-dashed border-slate-300 space-y-1.5 text-[11px]">
          <div className="flex justify-between font-semibold text-xs">
            <span>
              {isPay
                ? 'Amount Paid'
                : entry.type === 'adjustment'
                ? 'Adjustment / Reversal'
                : 'Payable Added'}
            </span>
            <span className="tabular-nums">
              {entry.type === 'adjustment' ? '-' : ''}
              {formatMoney(entry.amount, store.currency)}
            </span>
          </div>
          {isPay && entry.paymentMethod && (
            <div className="flex justify-between">
              <span>Payment Mode</span>
              <span className="uppercase font-medium">
                {entry.paymentMethod.replace('_', '/')}
              </span>
            </div>
          )}
          <div className="flex justify-between border-t border-slate-300 pt-1.5 font-bold text-sm">
            <span>Remaining Payable</span>
            <span className="tabular-nums">{formatMoney(entry.balanceAfter, store.currency)}</span>
          </div>
        </div>

        {entry.note && (
          <div className="py-2 text-[11px] text-slate-700 border-b border-dashed border-slate-300">
            <span className="font-semibold">Note: </span>
            {entry.note}
          </div>
        )}

        <div className="mt-3 text-center text-[10px] text-slate-500">
          Printed {formatDateTime(new Date())}
        </div>
      </div>
    );
  };

  const renderReturnSlip = (returnRecord: ReturnRecord, originalSale?: Sale) => {
    const isNarrow = paperWidth === '58mm';
    const isExchange = Boolean(returnRecord.exchangeItems && returnRecord.exchangeItems.length > 0);
    return (
      <div
        className={`print-receipt-sheet ${isNarrow ? 'print-receipt-58' : ''} mx-auto bg-white text-slate-950 border border-slate-200 rounded-lg p-5 font-mono text-xs leading-relaxed ${
          isNarrow ? 'max-w-[260px]' : 'max-w-[340px]'
        }`}
      >
        <div className="text-center border-b border-dashed border-slate-300 pb-3">
          {store.logoDataUrl && (
            <img
              src={store.logoDataUrl}
              alt={`${store.name} logo`}
              referrerPolicy="no-referrer"
              className="mx-auto mb-2 max-h-14 max-w-[140px] object-contain"
            />
          )}
          <div className="text-base font-bold font-display tracking-tight">{store.name}</div>
          {store.address && <div className="text-[11px] text-slate-600 mt-0.5">{store.address}</div>}
          {store.phone && <div className="text-[11px] text-slate-600">Tel: {store.phone}</div>}
          <div className="mt-2 py-1 border-y border-slate-900 text-[11px] font-bold tracking-wider uppercase">
            {isExchange ? 'EXCHANGE & CREDIT NOTE' : 'RETURN CREDIT NOTE'}
          </div>
        </div>

        <div className="py-2.5 border-b border-dashed border-slate-300 space-y-1 text-[11px]">
          <div className="flex justify-between gap-2">
            <span>Credit Note #</span>
            <span className="font-bold text-right">{returnRecord.creditNoteNumber}</span>
          </div>
          <div className="flex justify-between gap-2">
            <span>Original Bill</span>
            <span className="font-semibold text-right">
              {originalSale?.invoiceNumber || returnRecord.originalInvoiceNumber}
            </span>
          </div>
          <div className="flex justify-between gap-2">
            <span>Date</span>
            <span className="text-right">{formatDateTime(returnRecord.createdAt ?? new Date())}</span>
          </div>
          {returnRecord.customerName && (
            <div className="flex justify-between gap-2">
              <span>Customer</span>
              <span className="text-right font-medium">{returnRecord.customerName}</span>
            </div>
          )}
          {returnRecord.customerPhone && (
            <div className="flex justify-between gap-2">
              <span>Phone</span>
              <span className="text-right">{returnRecord.customerPhone}</span>
            </div>
          )}
          {returnRecord.employeeName && (
            <div className="flex justify-between gap-2">
              <span>Processed By</span>
              <span className="text-right">{returnRecord.employeeName}</span>
            </div>
          )}
        </div>

        <div className="pt-2 text-[10px] font-bold uppercase tracking-wide text-slate-700">
          Returned Items
        </div>
        <table className="w-full my-1.5 text-[11px]">
          <thead>
            <tr className="border-b border-slate-300 text-left">
              <th className="pb-1 font-semibold">Item</th>
              <th className="pb-1 text-right font-semibold">Qty</th>
              <th className="pb-1 text-right font-semibold">Refund</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-dotted divide-slate-200">
            {returnRecord.items.map((item, idx) => (
              <tr key={`${item.lineKey}-${idx}`}>
                <td className="py-1.5 pr-2">
                  <div className="font-medium text-slate-900">{item.name}</div>
                  <div className="text-[10px] text-slate-500">
                    @ {formatMoney(item.unitPrice, store.currency)}
                  </div>
                </td>
                <td className="py-1.5 text-right align-top tabular-nums">{item.returnQty}</td>
                <td className="py-1.5 text-right align-top tabular-nums font-medium">
                  {formatMoney(item.lineRefundSubtotal, store.currency)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        {returnRecord.exchangeItems && returnRecord.exchangeItems.length > 0 && (
          <>
            <div className="pt-2 border-t border-dashed border-slate-300 text-[10px] font-bold uppercase tracking-wide text-slate-700">
              Replacement / Exchange Items
            </div>
            <table className="w-full my-1.5 text-[11px]">
              <thead>
                <tr className="border-b border-slate-300 text-left">
                  <th className="pb-1 font-semibold">Item</th>
                  <th className="pb-1 text-right font-semibold">Qty</th>
                  <th className="pb-1 text-right font-semibold">Total</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-dotted divide-slate-200">
                {returnRecord.exchangeItems.map((item, idx) => (
                  <tr key={`${item.productId}-ex-${idx}`}>
                    <td className="py-1.5 pr-2">
                      <div className="font-medium text-slate-900">{item.name}</div>
                      <div className="text-[10px] text-slate-500">
                        @ {formatMoney(item.unitPrice, store.currency)}
                      </div>
                    </td>
                    <td className="py-1.5 text-right align-top tabular-nums">{item.quantity}</td>
                    <td className="py-1.5 text-right align-top tabular-nums font-medium">
                      {formatMoney(item.lineTotal, store.currency)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}

        <div className="border-t border-dashed border-slate-300 pt-2.5 space-y-1 text-[11px]">
          <div className="flex justify-between">
            <span>Return Subtotal</span>
            <span className="tabular-nums">{formatMoney(returnRecord.refundSubtotal, store.currency)}</span>
          </div>
          {returnRecord.refundDiscount > 0 && (
            <div className="flex justify-between">
              <span>Proportional Discount</span>
              <span className="tabular-nums">-{formatMoney(returnRecord.refundDiscount, store.currency)}</span>
            </div>
          )}
          {returnRecord.refundTax > 0 && (
            <div className="flex justify-between">
              <span>Proportional Tax</span>
              <span className="tabular-nums">{formatMoney(returnRecord.refundTax, store.currency)}</span>
            </div>
          )}
          <div className="flex justify-between border-t border-slate-300 pt-1.5 font-bold text-xs">
            <span>RETURN CREDIT VALUE</span>
            <span className="tabular-nums">{formatMoney(returnRecord.refundTotal, store.currency)}</span>
          </div>

          {isExchange && (
            <>
              <div className="flex justify-between pt-1">
                <span>Exchange Subtotal</span>
                <span className="tabular-nums">
                  {formatMoney(returnRecord.exchangeNewSubtotal ?? 0, store.currency)}
                </span>
              </div>
              {(returnRecord.exchangeNewTax ?? 0) > 0 && (
                <div className="flex justify-between">
                  <span>Exchange Tax</span>
                  <span className="tabular-nums">
                    {formatMoney(returnRecord.exchangeNewTax ?? 0, store.currency)}
                  </span>
                </div>
              )}
              <div className="flex justify-between font-semibold">
                <span>Replacement Total</span>
                <span className="tabular-nums">
                  {formatMoney(returnRecord.exchangeNewTotal ?? 0, store.currency)}
                </span>
              </div>
              <div className="flex justify-between border-t border-dashed border-slate-300 pt-1.5 font-bold text-sm">
                <span>
                  {(returnRecord.netExchangeDelta ?? 0) >= 0
                    ? 'NET PAID BY CUSTOMER'
                    : 'NET REFUND DUE'}
                </span>
                <span className="tabular-nums">
                  {formatMoney(Math.abs(returnRecord.netExchangeDelta ?? 0), store.currency)}
                </span>
              </div>
              {returnRecord.exchangeNetMethod && (
                <div className="flex justify-between text-[10px]">
                  <span>Settlement Mode</span>
                  <span className="uppercase font-semibold">
                    {returnRecord.exchangeNetMethod.replace('_', '/')}
                  </span>
                </div>
              )}
            </>
          )}

          {!isExchange && (
            <div className="pt-1.5 space-y-1 border-t border-dashed border-slate-200">
              {returnRecord.refundMethod === 'cash' && (
                <div className="flex justify-between font-bold">
                  <span>Cash Refunded</span>
                  <span className="tabular-nums">
                    {formatMoney(returnRecord.cashRefundedAmount ?? returnRecord.refundTotal, store.currency)}
                  </span>
                </div>
              )}
              {returnRecord.refundMethod === 'credit_note' && (
                <div className="flex justify-between font-bold">
                  <span>Store Credit Note Issued</span>
                  <span className="tabular-nums">
                    {formatMoney(returnRecord.creditNoteAmount ?? returnRecord.refundTotal, store.currency)}
                  </span>
                </div>
              )}
              {returnRecord.refundMethod === 'udhaar_adjust' && (
                <>
                  {(returnRecord.creditReversed ?? 0) > 0 && (
                    <div className="flex justify-between font-bold">
                      <span>Udhaar Reversed</span>
                      <span className="tabular-nums">
                        {formatMoney(returnRecord.creditReversed ?? 0, store.currency)}
                      </span>
                    </div>
                  )}
                  {(returnRecord.cashRefundedAmount ?? 0) > 0 && (
                    <div className="flex justify-between font-semibold">
                      <span>Cash Refunded (Overflow)</span>
                      <span className="tabular-nums">
                        {formatMoney(returnRecord.cashRefundedAmount ?? 0, store.currency)}
                      </span>
                    </div>
                  )}
                  {(returnRecord.creditNoteAmount ?? 0) > 0 && (
                    <div className="flex justify-between font-semibold">
                      <span>Credit Note (Overflow)</span>
                      <span className="tabular-nums">
                        {formatMoney(returnRecord.creditNoteAmount ?? 0, store.currency)}
                      </span>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>

        <div className="mt-2.5 py-2 border-t border-dashed border-slate-300 text-[11px]">
          <span className="font-semibold">Reason: </span>
          {returnRecord.reason}
        </div>

        {(returnRecord.fbrCreditNoteNumber ||
          (store.fbrEnabled &&
            (returnRecord.fbrStatus === 'pending' || returnRecord.fbrStatus === 'failed'))) && (
          <div className="mt-2 border-t border-dashed border-slate-300 pt-3 text-center space-y-1.5">
            {returnRecord.fbrCreditNoteNumber ? (
              <>
                <div className="text-[10px] font-bold tracking-wide uppercase text-slate-900">
                  {returnRecord.fbrEnvironment === 'sandbox'
                    ? 'FBR CREDIT NOTE (SANDBOX)'
                    : 'FBR VERIFIED CREDIT NOTE'}
                </div>
                <div className="text-[11px] font-bold text-slate-950 break-all">
                  {returnRecord.fbrCreditNoteNumber}
                </div>
                {fbrQrDataUrl && (
                  <img
                    src={fbrQrDataUrl}
                    alt={`FBR QR ${returnRecord.fbrCreditNoteNumber}`}
                    className="mx-auto w-24 h-24 object-contain"
                  />
                )}
              </>
            ) : (
              <div className="text-[10px] font-semibold text-amber-700">
                FBR Credit Note Sync Pending
              </div>
            )}
          </div>
        )}

        <div className="mt-3 border-t border-dashed border-slate-300 pt-2.5 text-center text-[10px] text-slate-600">
          {store.receiptFooter || 'Thank you for your business!'}
        </div>
      </div>
    );
  };

  const isThermalPrintJob = job.type !== 'barcodes' && job.type !== 'daily_report';

  return (
    <div
      className="fixed inset-0 z-50 flex flex-col bg-slate-950/70 backdrop-blur-xs print:backdrop-blur-none p-4 overflow-y-auto print:static print:inset-auto print:bg-white print:p-0 print:block print:overflow-visible print:h-auto print:min-h-0"
      role="dialog"
      aria-modal="true"
    >
      {isThermalPrintJob && (
        <style>{`@media print { @page { size: ${paperWidth === '58mm' ? '58mm' : '80mm'} auto; margin: 4mm; } }`}</style>
      )}
      <div className="mx-auto w-full max-w-3xl rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 shadow-2xl overflow-hidden my-auto print:max-w-none print:w-auto print:border-none print:shadow-none print:rounded-none print:bg-white print:overflow-visible print:m-0 print:my-0">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-5 py-3.5 no-print">
          <div className="flex items-center gap-3">
            <h3 className="text-base font-semibold text-slate-900 dark:text-slate-100">
              {job.type === 'receipt' &&
                (job.isProforma ? 'Customer Bill (Unpaid)' : 'Print Sales Bill')}
              {job.type === 'return_slip' && `Return Credit Note · ${job.returnRecord.creditNoteNumber}`}
              {job.type === 'kot' && 'Kitchen Order Ticket (KOT)'}
              {job.type === 'barcodes' && 'Print Retail Barcode Labels'}
              {job.type === 'daily_report' && `Daily Summary Z-Report · ${job.dateKey}`}
              {job.type === 'shift_report' && 'Cash Drawer Shift Report'}
              {job.type === 'udhaar_slip' && 'Customer Udhaar / Wasooli Slip'}
              {job.type === 'purchase_bill' && `Purchase Bill · ${job.bill.billNumber}`}
              {job.type === 'supplier_slip' && 'Supplier Payment / Khata Slip'}
            </h3>
            {(job.type === 'receipt' ||
              job.type === 'return_slip' ||
              job.type === 'shift_report' ||
              job.type === 'udhaar_slip' ||
              job.type === 'purchase_bill' ||
              job.type === 'supplier_slip') && (
              <div className="flex items-center gap-1 rounded-lg bg-slate-100 dark:bg-slate-800 p-1">
                {(['80mm', '58mm'] as const).map((w) => (
                  <button
                    key={w}
                    type="button"
                    onClick={() => setPaperWidth(w)}
                    className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer ${
                      paperWidth === w
                        ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-slate-100 shadow-xs'
                        : 'text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    {w}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="flex items-center gap-2">
            {job.type === 'receipt' && !isRemoteCounterPrint && (
              <button
                type="button"
                onClick={() => setShowQzSetupGuide((prev) => !prev)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 whitespace-nowrap cursor-pointer"
                title={`QZ Tray & ${BLACKCOPPER_PRINTER_NAME} setup steps`}
              >
                <HelpCircle className="w-3.5 h-3.5" />
                <span>QZ Setup</span>
              </button>
            )}
            <button
              type="button"
              disabled={pdfBusy || counterPrintSending || qzPrinting}
              onClick={() => void handlePrint()}
              className="inline-flex items-center gap-2 rounded-lg brand-bg px-4 py-2 text-xs font-semibold text-white whitespace-nowrap shrink-0 disabled:opacity-60 cursor-pointer"
            >
              <Printer className="w-4 h-4" />
              <span>
                {isRemoteCounterPrint
                  ? counterPrintSending
                    ? 'Sending to Counter...'
                    : counterPrintSent
                    ? 'Sent to Counter ✓'
                    : job.type === 'kot'
                    ? 'Print KOT (Counter)'
                    : 'Print Bill (Counter)'
                  : job.type === 'kot'
                  ? 'Print KOT'
                  : job.type === 'receipt'
                  ? qzPrinting
                    ? 'Printing...'
                    : 'Print Receipt'
                  : job.type === 'return_slip'
                  ? 'Print Credit Note'
                  : job.type === 'barcodes'
                  ? 'Print Labels'
                  : job.type === 'shift_report'
                  ? 'Print Shift Slip'
                  : job.type === 'udhaar_slip' || job.type === 'supplier_slip'
                  ? 'Print Slip'
                  : job.type === 'purchase_bill'
                  ? 'Print Purchase Bill'
                  : 'Print Report'}
              </span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-2 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100 transition-colors cursor-pointer"
              aria-label="Close print preview"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {counterPrintSent && (
          <div className="border-b border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/40 px-5 py-2.5 text-xs font-medium text-emerald-900 dark:text-emerald-200 no-print">
            Sent to Main Admin Counter System! The bill will print automatically on the counter printer.
          </div>
        )}

        {counterPrintError && (
          <div className="border-b border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 px-5 py-2.5 text-xs font-medium text-red-700 dark:text-red-300 no-print">
            {counterPrintError}
          </div>
        )}

        {job.type === 'receipt' && qzPrintSuccess && (
          <div className="border-b border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/40 px-5 py-2.5 text-xs font-medium text-emerald-900 dark:text-emerald-200 flex items-center gap-2 no-print">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span>{qzPrintSuccess}</span>
          </div>
        )}

        {job.type === 'receipt' && qzPrintError && (
          <div
            role="alert"
            className="border-b border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 px-5 py-3 text-xs text-red-800 dark:text-red-200 space-y-1.5 no-print"
          >
            <div className="flex items-start gap-2 font-semibold">
              <AlertCircle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0 mt-0.5" />
              <span>{qzPrintError}</span>
            </div>
          </div>
        )}

        {job.type === 'receipt' && !isRemoteCounterPrint && showQzSetupGuide && (
          <div className="border-b border-slate-200 dark:border-slate-800 bg-slate-100/80 dark:bg-slate-800/60 px-5 py-3 text-xs text-slate-700 dark:text-slate-200 space-y-1.5 no-print">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-slate-900 dark:text-slate-100">
                Windows Direct Thermal Setup ({BLACKCOPPER_PRINTER_NAME} · QZ Tray · ESC/POS)
              </span>
              <button
                type="button"
                onClick={() => setShowQzSetupGuide(false)}
                className="text-[11px] font-medium text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-100 cursor-pointer"
              >
                Hide
              </button>
            </div>
            <ol className="list-decimal pl-5 space-y-1">
              {QZ_TRAY_SETUP_STEPS.map((step, index) => (
                <li key={index}>{step}</li>
              ))}
            </ol>
          </div>
        )}

        {printBlockedNotice && (
          <div className="border-b border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/40 px-5 py-2.5 text-xs font-medium text-amber-900 dark:text-amber-200 no-print">
            {printBlockedNotice}
          </div>
        )}

        {job.type === 'receipt' &&
          !isProformaReceipt &&
          effectiveReceiptSale &&
          isStoreFbrReady(store) &&
          effectiveReceiptSale.status === 'completed' &&
          !effectiveReceiptSale.fbrInvoiceNumber && (
            <div className="border-b border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/40 px-5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs no-print">
              <div className="text-amber-900 dark:text-amber-200 min-w-0">
                <span className="font-semibold">
                  {fbrSyncing ? 'Syncing with FBR:' : 'FBR sync pending:'}
                </span>{' '}
                {fbrSyncing
                  ? 'Fetching FBR invoice number & verification QR automatically...'
                  : effectiveReceiptSale.fbrError || 'This receipt does not have an FBR invoice number yet.'}
              </div>
              <button
                type="button"
                disabled={fbrSyncing}
                onClick={() => void handleSyncFbrNow()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-60 cursor-pointer shrink-0"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${fbrSyncing ? 'animate-spin' : ''}`} />
                <span>{fbrSyncing ? 'Syncing...' : 'Retry FBR Sync'}</span>
              </button>
            </div>
          )}

        {job.type === 'return_slip' &&
          effectiveReturnRecord &&
          isStoreFbrReady(store) &&
          !effectiveReturnRecord.fbrCreditNoteNumber &&
          effectiveReturnRecord.fbrStatus !== 'not_required' && (
            <div className="border-b border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/40 px-5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs no-print">
              <div className="text-amber-900 dark:text-amber-200 min-w-0">
                <span className="font-semibold">
                  {fbrReturnSyncing ? 'Syncing FBR Credit Note:' : 'FBR Credit Note sync pending:'}
                </span>{' '}
                {effectiveReturnRecord.fbrError || 'Click Retry FBR Credit Note to fetch FBR CN number & QR.'}
              </div>
              <button
                type="button"
                disabled={fbrReturnSyncing}
                onClick={() => void handleSyncReturnFbrNow()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-60 cursor-pointer shrink-0"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${fbrReturnSyncing ? 'animate-spin' : ''}`} />
                <span>{fbrReturnSyncing ? 'Syncing...' : 'Retry FBR Credit Note'}</span>
              </button>
            </div>
          )}

        {/* WhatsApp Share Bar (Receipt, Udhaar Slip, Purchase Bill, or Supplier Slip) */}
        {isWhatsAppSupportedJob && (
          <div className="border-b border-slate-200 dark:border-slate-800 bg-emerald-50/70 dark:bg-emerald-950/25 px-5 py-3 space-y-2.5 no-print">
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex items-center gap-2 flex-1 min-w-[200px]">
                <MessageCircle className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                <input
                  type="tel"
                  value={whatsappPhone}
                  onChange={(e) => setWhatsappPhone(e.target.value)}
                  placeholder={
                    job.type === 'purchase_bill' || job.type === 'supplier_slip'
                      ? 'Supplier WhatsApp # (e.g. 03001234567 — optional)'
                      : 'Customer WhatsApp # (e.g. 03001234567 — optional)'
                  }
                  aria-label="WhatsApp Number"
                  className="w-full rounded-lg border border-emerald-200 dark:border-emerald-800/80 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-mono text-slate-900 dark:text-slate-100 placeholder:font-sans placeholder:text-slate-400"
                />
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                {job.type === 'receipt' && (
                  <>
                    <button
                      type="button"
                      disabled={pdfBusy}
                      onClick={() => void handleSharePdfWhatsApp()}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 px-3.5 py-1.5 text-xs font-semibold text-white whitespace-nowrap disabled:opacity-60 transition-colors cursor-pointer"
                    >
                      <FileText className="w-3.5 h-3.5" />
                      <span>{pdfBusy ? 'Creating PDF...' : 'Share PDF on WhatsApp'}</span>
                    </button>
                    <button
                      type="button"
                      disabled={pdfBusy}
                      onClick={() => void handleDownloadPdf()}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-60 whitespace-nowrap cursor-pointer"
                      title="Download thermal PDF bill"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>Download PDF</span>
                    </button>
                  </>
                )}
                <a
                  href={whatsappTextUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold whitespace-nowrap ${
                    job.type !== 'receipt'
                      ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
                      : 'text-emerald-800 dark:text-emerald-300 hover:underline font-medium px-2.5'
                  }`}
                  title="Send plain text slip on WhatsApp"
                >
                  <span>{job.type !== 'receipt' ? 'Send Slip on WhatsApp' : 'Text Bill'}</span>
                </a>
              </div>
            </div>

            {job.type === 'receipt' && pdfNotice && pdfNotice.mode === 'downloaded' && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-300 dark:border-emerald-800 bg-white dark:bg-slate-900 px-3 py-2 text-xs">
                <div className="text-slate-700 dark:text-slate-200 min-w-0">
                  PDF saved (<span className="font-mono font-semibold">{pdfNotice.filename}</span>) — open
                  WhatsApp and attach/drop this PDF file.
                </div>
                <a
                  href={whatsappPdfChatUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 hover:bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white whitespace-nowrap shrink-0 transition-colors"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>Open WhatsApp Chat</span>
                </a>
              </div>
            )}

            {job.type === 'receipt' && pdfNotice && pdfNotice.mode === 'shared' && (
              <div className="text-xs font-medium text-emerald-800 dark:text-emerald-300">
                PDF bill ({pdfNotice.filename}) shared successfully.
              </div>
            )}

            {job.type === 'receipt' && pdfError && (
              <div className="text-xs font-medium text-red-600 dark:text-red-400">{pdfError}</div>
            )}
          </div>
        )}

        <div className="p-5 max-h-[78vh] overflow-y-auto print:max-h-none print:overflow-visible print:p-0">
          {job.type === 'receipt' && effectiveReceiptSale && renderReceipt(effectiveReceiptSale, isProformaReceipt)}
          {job.type === 'return_slip' &&
            effectiveReturnRecord &&
            renderReturnSlip(effectiveReturnRecord, job.originalSale)}
          {job.type === 'kot' && renderKOT(job.sale, job.isAddOn, job.isRevised, job.changeNotes)}
          {job.type === 'barcodes' && renderBarcodeSheet(job.labels)}
          {job.type === 'daily_report' &&
            renderDailyReport(job.dateKey, job.sales, job.products, job.expenses, job.returns)}
          {job.type === 'shift_report' && renderShiftReport(job.shift)}
          {job.type === 'udhaar_slip' && renderUdhaarSlip(job.customer, job.entry)}
          {job.type === 'purchase_bill' && renderPurchaseBill(job.bill)}
          {job.type === 'supplier_slip' && renderSupplierSlip(job.supplier, job.entry)}
        </div>
      </div>
    </div>
  );
};
