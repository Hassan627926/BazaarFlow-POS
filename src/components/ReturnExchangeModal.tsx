import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  Barcode,
  CheckCircle2,
  Loader2,
  Minus,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { auth } from '../firebase';
import {
  BLUEPRINT_LIMITS,
  type Customer,
  type ExchangeReplacementItem,
  type ExpensePaymentMethod,
  type LockedEmployeeInfo,
  type PrintJob,
  type Product,
  type ProductVariant,
  type ReturnMethod,
  type ReturnRecord,
  type Sale,
  type StoreConfig,
} from '../types';
import {
  isStoreFbrReady,
  reportReturnCreditNoteToFbrAndSyncFirestore,
} from '../utils/fbrClient';
import { isPermissionDeniedError } from '../utils/firestoreQueries';
import {
  findProductOrVariantByBarcode,
  formatDateTime,
  formatDishNameWithVariant,
  formatMoney,
  getLineItemKey,
  getVariantEffectiveStock,
  hasVariantStockTracking,
  isProductStockTracked,
} from '../utils/posHelpers';
import {
  calculateProportionalReturnBreakdown,
  computeUdhaarRefundSplit,
  executePartialReturnOrExchangeTx,
  getRemainingReturnableQty,
  RETURN_REASON_PRESETS,
  ReturnTxError,
} from '../utils/returnTransactions';
import { useBackHandler } from '../hooks/useBackNavigation';

interface ReturnExchangeModalProps {
  isOpen: boolean;
  sale: Sale | null;
  store: StoreConfig;
  products: Product[];
  customers: Customer[];
  ownerId: string;
  actorName?: string;
  lockedEmployee?: LockedEmployeeInfo | null;
  openShiftExpectedCash?: number;
  onClose: () => void;
  onCompleted: (
    returnRecord: ReturnRecord,
    updatedSalePatch: Pick<Sale, 'returnedQtyByKey' | 'totalReturnedAmount'>
  ) => void;
  onPrintJob: (job: PrintJob) => void;
}

interface AggregatedReturnableLine {
  lineKey: string;
  productId: string;
  name: string;
  variantId?: string;
  variantName?: string;
  note?: string;
  unitPrice: number;
  originalQty: number;
  alreadyReturnedQty: number;
  remainingQty: number;
  lineTotal: number;
}

export const ReturnExchangeModal: React.FC<ReturnExchangeModalProps> = ({
  isOpen,
  sale,
  store,
  products,
  customers,
  ownerId,
  actorName,
  lockedEmployee = null,
  openShiftExpectedCash,
  onClose,
  onCompleted,
  onPrintJob,
}) => {
  const isRetail = store.businessType === 'retail';
  const [mode, setMode] = useState<'return' | 'exchange'>('return');
  const [qtyByKey, setQtyByKey] = useState<Record<string, number>>({});
  const [refundMethod, setRefundMethod] = useState<ReturnMethod>('cash');
  const [udhaarOverflowMethod, setUdhaarOverflowMethod] = useState<'cash' | 'credit_note'>('cash');
  const [exchangeNetMethod, setExchangeNetMethod] = useState<ExpensePaymentMethod>('cash');
  const [exchangeRefundChoice, setExchangeRefundChoice] = useState<'cash' | 'credit_note'>('cash');
  const [reason, setReason] = useState('');

  const [exchangeSearch, setExchangeSearch] = useState('');
  const [exchangeItems, setExchangeItems] = useState<ExchangeReplacementItem[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useBackHandler(isOpen, () => {
    if (!submitting) onClose();
  }, 88);

  // Reset modal state whenever opened for a bill
  useEffect(() => {
    if (!isOpen || !sale) return;
    setMode('return');
    setQtyByKey({});
    setRefundMethod(sale.paymentMethod === 'credit' ? 'udhaar_adjust' : 'cash');
    setUdhaarOverflowMethod('cash');
    setExchangeNetMethod('cash');
    setExchangeRefundChoice('cash');
    setReason('');
    setExchangeSearch('');
    setExchangeItems([]);
    setErrorMsg(null);
    submittingRef.current = false;
  }, [isOpen, sale?.id]);

  // Matched customer (for Udhaar adjustment)
  const matchedCustomer = useMemo(() => {
    if (!sale) return null;
    if (sale.customerId) {
      const byId = customers.find((c) => c.id === sale.customerId);
      if (byId) return byId;
    }
    const digits = String(sale.customerPhone ?? '').replace(/\D/g, '');
    if (digits.length >= 4) {
      const byPhone = customers.find((c) => c.phoneDigits === digits || c.id === `cust_${digits}`);
      if (byPhone) return byPhone;
    }
    return null;
  }, [sale, customers]);

  const canUseUdhaarAdjust = useMemo(() => {
    if (!sale) return false;
    return (
      sale.paymentMethod === 'credit' ||
      (matchedCustomer !== null && (matchedCustomer.creditBalance ?? 0) > 0)
    );
  }, [sale, matchedCustomer]);

  // Deduplicated returnable lines
  const returnableLines = useMemo<AggregatedReturnableLine[]>(() => {
    if (!sale) return [];
    const map = new Map<string, AggregatedReturnableLine>();
    for (const item of sale.items) {
      const key = getLineItemKey(item);
      const prev = map.get(key);
      const qty = Math.max(0, Number(item.quantity) || 0);
      const lTotal = Math.max(0, Number(item.lineTotal) || 0);
      if (!prev) {
        map.set(key, {
          lineKey: key,
          productId: item.productId,
          name: item.name,
          variantId: item.variantId,
          variantName: item.variantName,
          note: item.note,
          unitPrice: qty > 0 ? Number((lTotal / qty).toFixed(2)) : item.unitPrice,
          originalQty: qty,
          alreadyReturnedQty: 0,
          remainingQty: 0,
          lineTotal: lTotal,
        });
      } else {
        const mergedQty = Number((prev.originalQty + qty).toFixed(2));
        const mergedTotal = Number((prev.lineTotal + lTotal).toFixed(2));
        map.set(key, {
          ...prev,
          originalQty: mergedQty,
          lineTotal: mergedTotal,
          unitPrice: mergedQty > 0 ? Number((mergedTotal / mergedQty).toFixed(2)) : prev.unitPrice,
        });
      }
    }

    return Array.from(map.values()).map((line) => {
      const already = Math.max(0, Number(sale.returnedQtyByKey?.[line.lineKey] ?? 0));
      const remaining = getRemainingReturnableQty(sale, {
        productId: line.productId,
        variantId: line.variantId,
        variantName: line.variantName,
        note: line.note,
        quantity: line.originalQty,
      });
      return {
        ...line,
        alreadyReturnedQty: already,
        remainingQty: remaining,
      };
    });
  }, [sale]);

  // Selected lines array
  const selectedLines = useMemo(() => {
    return Object.entries(qtyByKey)
      .filter(([, q]) => Number(q) > 0)
      .map(([lineKey, returnQty]) => ({ lineKey, returnQty: Number(returnQty) }));
  }, [qtyByKey]);

  // Live proportional return math
  const returnBreakdown = useMemo(() => {
    if (!sale || selectedLines.length === 0) return null;
    try {
      return calculateProportionalReturnBreakdown({
        sale,
        selectedLines,
      });
    } catch {
      return null;
    }
  }, [sale, selectedLines]);

  // Map of stock being restored right now in this return so self-exchange respects restored qty
  const pendingRestoreByProductVariant = useMemo(() => {
    const map = new Map<string, number>();
    for (const line of returnableLines) {
      const qty = Number(qtyByKey[line.lineKey] ?? 0);
      if (qty <= 0) continue;
      const k = `${line.productId}::${(line.variantId || line.variantName || '').trim().toLowerCase()}`;
      map.set(k, Number(((map.get(k) ?? 0) + qty).toFixed(2)));
    }
    return map;
  }, [returnableLines, qtyByKey]);

  const getAvailableExchangeStock = (product: Product, variant?: ProductVariant): number => {
    if (!isProductStockTracked(product)) return 999999;
    const baseStock = variant
      ? getVariantEffectiveStock(product, variant)
      : Math.max(0, Number(product.stock) || 0);
    const k = variant
      ? `${product.id}::${(variant.id || variant.name || '').trim().toLowerCase()}`
      : `${product.id}::`;
    const restored = pendingRestoreByProductVariant.get(k) ?? 0;
    const inExchangeCart = exchangeItems
      .filter(
        (it) =>
          it.productId === product.id &&
          (variant
            ? it.variantId === variant.id || it.variantName === variant.name
            : !it.variantId && !it.variantName)
      )
      .reduce((acc, it) => acc + (Number(it.quantity) || 0), 0);
    return Math.max(0, Number((baseStock + restored - inExchangeCart).toFixed(2)));
  };

  // Filtered catalog for Exchange Picker
  const filteredExchangeProducts = useMemo(() => {
    const q = exchangeSearch.trim().toLowerCase();
    return products
      .filter((p) => p.active !== false)
      .filter((p) => {
        if (!q) return true;
        if (
          p.name.toLowerCase().includes(q) ||
          (p.sku || '').toLowerCase().includes(q) ||
          (p.barcode || '').toLowerCase().includes(q) ||
          p.category.toLowerCase().includes(q)
        ) {
          return true;
        }
        return (p.variants ?? []).some(
          (v) =>
            v.name.toLowerCase().includes(q) ||
            (v.sku || '').toLowerCase().includes(q) ||
            (v.barcode || '').toLowerCase().includes(q)
        );
      })
      .slice(0, 24);
  }, [products, exchangeSearch]);

  const addExchangeItem = (product: Product, variant?: ProductVariant) => {
    setErrorMsg(null);
    const available = getAvailableExchangeStock(product, variant);
    if (isProductStockTracked(product) && available < 1) {
      setErrorMsg(
        `${formatDishNameWithVariant(product.name, variant?.name)} is out of stock.`
      );
      return;
    }

    const unitPrice = variant ? variant.price : product.sellingPrice;
    const costPrice = variant && typeof variant.costPrice === 'number'
      ? variant.costPrice
      : product.costPrice;
    const displayName = formatDishNameWithVariant(product.name, variant?.name);

    setExchangeItems((prev) => {
      const idx = prev.findIndex(
        (it) =>
          it.productId === product.id &&
          (variant
            ? it.variantId === variant.id || it.variantName === variant.name
            : !it.variantId && !it.variantName)
      );
      if (idx >= 0) {
        const updated = [...prev];
        const nextQty = Number((updated[idx].quantity + 1).toFixed(2));
        updated[idx] = {
          ...updated[idx],
          quantity: nextQty,
          lineTotal: Number((nextQty * updated[idx].unitPrice).toFixed(2)),
        };
        return updated;
      }
      return [
        ...prev,
        {
          productId: product.id,
          name: displayName,
          ...(variant ? { variantId: variant.id, variantName: variant.name } : {}),
          quantity: 1,
          unitPrice,
          costPrice,
          lineTotal: Number(unitPrice.toFixed(2)),
          sku: variant?.sku || product.sku || '',
          barcode: variant?.barcode || product.barcode || '',
        },
      ];
    });
  };

  const handleExchangeBarcodeSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const q = exchangeSearch.trim();
    if (!q) return;
    const match = findProductOrVariantByBarcode(
      products.filter((p) => p.active !== false),
      q
    );
    if (match) {
      if (match.variant) {
        addExchangeItem(match.product, match.variant);
        setExchangeSearch('');
      } else if (!match.product.variants || match.product.variants.length === 0) {
        addExchangeItem(match.product);
        setExchangeSearch('');
      }
    }
  };

  const updateExchangeItemQty = (idx: number, delta: number) => {
    setErrorMsg(null);
    const target = exchangeItems[idx];
    if (!target) return;
    const nextQty = Number((target.quantity + delta).toFixed(2));
    if (nextQty <= 0) {
      setExchangeItems((prev) => prev.filter((_, i) => i !== idx));
      return;
    }
    if (delta > 0) {
      const product = products.find((p) => p.id === target.productId);
      if (product) {
        const variant = target.variantId || target.variantName
          ? (product.variants ?? []).find(
              (v) => v.id === target.variantId || v.name === target.variantName
            )
          : undefined;
        const available = getAvailableExchangeStock(product, variant);
        if (isProductStockTracked(product) && available < delta) {
          setErrorMsg(
            `Only ${available} more ${product.unit} available for ${target.name}.`
          );
          return;
        }
      }
    }
    setExchangeItems((prev) =>
      prev.map((it, i) =>
        i === idx
          ? {
              ...it,
              quantity: nextQty,
              lineTotal: Number((nextQty * it.unitPrice).toFixed(2)),
            }
          : it
      )
    );
  };

  // Exchange financial math
  const exchangeTotals = useMemo(() => {
    const newSubtotal = Number(
      exchangeItems.reduce((acc, it) => acc + it.lineTotal, 0).toFixed(2)
    );
    const taxRate =
      sale && Number(sale.taxAmount ?? 0) > 0 ? Number(sale.taxRate ?? 0) : 0;
    const newTax =
      taxRate > 0 ? Number(((newSubtotal * taxRate) / 100).toFixed(2)) : 0;
    const newTotal = Number((newSubtotal + newTax).toFixed(2));
    const returnTotal = returnBreakdown?.refundTotal ?? 0;
    const netDelta = Number((newTotal - returnTotal).toFixed(2));
    return {
      newSubtotal,
      taxRate,
      newTax,
      newTotal,
      netDelta,
    };
  }, [exchangeItems, sale, returnBreakdown]);

  // Udhaar split preview
  const udhaarPreview = useMemo(() => {
    if (!returnBreakdown || refundMethod !== 'udhaar_adjust') return null;
    return computeUdhaarRefundSplit({
      customerCreditBalance: matchedCustomer?.creditBalance ?? 0,
      refundTotal: returnBreakdown.refundTotal,
      overflowMethod: udhaarOverflowMethod,
    });
  }, [returnBreakdown, refundMethod, matchedCustomer, udhaarOverflowMethod]);

  // Cash drawer outflow check
  const estimatedCashOutflow = useMemo(() => {
    if (!returnBreakdown) return 0;
    if (mode === 'exchange') {
      if (exchangeTotals.netDelta < 0 && exchangeRefundChoice === 'cash') {
        return Number(Math.abs(exchangeTotals.netDelta).toFixed(2));
      }
      return 0;
    }
    if (refundMethod === 'cash') return returnBreakdown.refundTotal;
    if (refundMethod === 'udhaar_adjust' && udhaarPreview) {
      return udhaarPreview.cashRefundedAmount;
    }
    return 0;
  }, [mode, returnBreakdown, refundMethod, udhaarPreview, exchangeTotals.netDelta, exchangeRefundChoice]);

  const drawerInsufficientCash =
    typeof openShiftExpectedCash === 'number' &&
    estimatedCashOutflow > 0 &&
    estimatedCashOutflow > openShiftExpectedCash + 0.001;

  if (!isOpen || !sale) return null;

  const setLineQty = (line: AggregatedReturnableLine, rawNext: number) => {
    setErrorMsg(null);
    const clamped = Math.max(0, Math.min(line.remainingQty, Number(rawNext) || 0));
    setQtyByKey((prev) => {
      const next = { ...prev };
      if (clamped <= 0) {
        delete next[line.lineKey];
      } else {
        next[line.lineKey] = Number(clamped.toFixed(2));
      }
      return next;
    });
  };

  const handleSelectAllRemaining = () => {
    setErrorMsg(null);
    const next: Record<string, number> = {};
    returnableLines.forEach((line) => {
      if (line.remainingQty > 0) {
        next[line.lineKey] = line.remainingQty;
      }
    });
    setQtyByKey(next);
  };

  const handleSubmit = async () => {
    if (submittingRef.current) return;
    setErrorMsg(null);

    if (selectedLines.length === 0 || !returnBreakdown) {
      setErrorMsg('Please select at least one item quantity to return.');
      return;
    }
    if (mode === 'exchange' && exchangeItems.length === 0) {
      setErrorMsg('Add at least one replacement item for exchange, or switch to Return Only.');
      return;
    }
    if (reason.trim().length < 3) {
      setErrorMsg('Please select or type a reason (minimum 3 characters).');
      return;
    }

    const currentUser = auth.currentUser;
    if (!currentUser) {
      setErrorMsg('Session expired. Please sign in again.');
      return;
    }

    const resolvedActorName = (
      lockedEmployee?.name ||
      actorName ||
      currentUser.displayName ||
      currentUser.email ||
      'Authorized Staff'
    ).slice(0, BLUEPRINT_LIMITS.AUDIT_ACTOR_NAME_MAX);

    submittingRef.current = true;
    setSubmitting(true);

    try {
      const res = await executePartialReturnOrExchangeTx({
        storeId: store.id,
        storeName: store.name,
        ownerId,
        saleId: sale.id,
        selectedLines,
        exchangeItems: mode === 'exchange' ? exchangeItems : undefined,
        refundMethod: mode === 'exchange' ? 'exchange_net' : refundMethod,
        udhaarOverflowMethod:
          mode === 'exchange' ? exchangeRefundChoice : udhaarOverflowMethod,
        exchangeNetMethod:
          mode === 'exchange'
            ? exchangeTotals.netDelta < 0
              ? 'cash'
              : exchangeNetMethod
            : undefined,
        reason: reason.trim(),
        actorUid: currentUser.uid,
        actorName: resolvedActorName,
        employeeId: lockedEmployee?.id,
        employeeName: lockedEmployee?.name,
        fbrEnabled: isStoreFbrReady(store),
        fbrEnvironment: store.fbrEnvironment,
        matchedCustomerIdHint: matchedCustomer?.id,
      });

      let finalRecord = res.returnRecord;

      if (res.needsFbrCreditNote) {
        const fbrPatch = await reportReturnCreditNoteToFbrAndSyncFirestore({
          store,
          returnRecord: res.returnRecord,
          originalSale: sale,
        });
        finalRecord = {
          ...res.returnRecord,
          ...fbrPatch,
        };
      }

      onCompleted(finalRecord, res.updatedSalePatch);
      onPrintJob({
        type: 'return_slip',
        returnRecord: finalRecord,
        originalSale: {
          ...sale,
          returnedQtyByKey: res.updatedSalePatch.returnedQtyByKey,
          totalReturnedAmount: res.updatedSalePatch.totalReturnedAmount,
        },
      });
      onClose();
    } catch (err) {
      const msg =
        err instanceof ReturnTxError
          ? err.message
          : isPermissionDeniedError(err)
          ? 'Firestore denied permission for returns. Please deploy the updated firestore.rules to your Firebase project and verify staff return/void access.'
          : err instanceof Error
          ? err.message
          : 'Unable to complete return/exchange. Please try again.';
      setErrorMsg(msg);
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 p-3 sm:p-4 overflow-y-auto"
      role="dialog"
      aria-modal="true"
    >
      <div className="w-full max-w-3xl rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-2xl my-auto flex flex-col max-h-[92vh]">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <RotateCcw className="w-4 h-4 brand-text" />
              <h3 className="text-base font-bold font-display text-slate-900 dark:text-slate-100">
                Return / Exchange · {sale.invoiceNumber}
              </h3>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              {formatDateTime(sale.createdAt)} · Customer:{' '}
              <span className="font-medium text-slate-700 dark:text-slate-200">
                {sale.customerName || 'Walk-in Customer'}
              </span>{' '}
              · Bill Total:{' '}
              <span className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                {formatMoney(sale.total, store.currency)}
              </span>
              {(sale.totalReturnedAmount ?? 0) > 0 && (
                <span className="ml-2 text-amber-700 dark:text-amber-400 font-semibold">
                  (Already Returned: {formatMoney(sale.totalReturnedAmount ?? 0, store.currency)})
                </span>
              )}
            </p>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Mode Toggle */}
        <div className="px-5 pt-3 pb-2 border-b border-slate-100 dark:border-slate-800/80 flex items-center justify-between gap-3 flex-wrap">
          <div className="inline-flex rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-950 p-1">
            <button
              type="button"
              onClick={() => setMode('return')}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer ${
                mode === 'return'
                  ? 'brand-bg text-white shadow-sm'
                  : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Partial Return</span>
            </button>
            <button
              type="button"
              onClick={() => setMode('exchange')}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer ${
                mode === 'exchange'
                  ? 'brand-bg text-white shadow-sm'
                  : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <ArrowLeftRight className="w-3.5 h-3.5" />
              <span>Exchange Items</span>
            </button>
          </div>

          <button
            type="button"
            onClick={handleSelectAllRemaining}
            className="text-xs font-semibold brand-text hover:underline cursor-pointer"
          >
            Select All Remaining Items
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="p-5 overflow-y-auto space-y-5 flex-1">
          {errorMsg && (
            <div className="rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 px-4 py-3 text-xs text-red-700 dark:text-red-300 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}

          {/* Step 1: Select Return Items & Quantities */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                1. Items Being Returned
              </h4>
              <span className="text-[11px] text-slate-500 dark:text-slate-400">
                Stock will automatically restore on tracked items
              </span>
            </div>

            <div className="rounded-xl border border-slate-200 dark:border-slate-800 divide-y divide-slate-100 dark:divide-slate-800 overflow-hidden">
              {returnableLines.map((line) => {
                const selectedQty = qtyByKey[line.lineKey] ?? 0;
                const exhausted = line.remainingQty <= 0;
                return (
                  <div
                    key={line.lineKey}
                    className={`p-3 flex flex-wrap items-center justify-between gap-3 ${
                      selectedQty > 0
                        ? 'bg-teal-50/40 dark:bg-teal-950/20'
                        : exhausted
                        ? 'bg-slate-50/70 dark:bg-slate-950/30 opacity-65'
                        : 'bg-white dark:bg-slate-900'
                    }`}
                  >
                    <div className="min-w-[180px] flex-1">
                      <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                        {line.name}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono flex flex-wrap gap-x-3 gap-y-0.5 mt-0.5">
                        <span>Sold: {line.originalQty}</span>
                        {line.alreadyReturnedQty > 0 && (
                          <span className="text-amber-700 dark:text-amber-400">
                            Returned: {line.alreadyReturnedQty}
                          </span>
                        )}
                        <span className="font-semibold text-slate-700 dark:text-slate-300">
                          Remaining: {line.remainingQty}
                        </span>
                        <span>@ {formatMoney(line.unitPrice, store.currency)}</span>
                      </div>
                      {line.note && (
                        <div className="text-[11px] italic text-amber-700 dark:text-amber-300 mt-0.5">
                          Note: {line.note}
                        </div>
                      )}
                    </div>

                    {exhausted ? (
                      <span className="text-[11px] font-semibold px-2.5 py-1 rounded-lg bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-400">
                        Fully Returned
                      </span>
                    ) : (
                      <div className="flex items-center gap-2">
                        <div className="inline-flex items-center rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950">
                          <button
                            type="button"
                            onClick={() => setLineQty(line, selectedQty - 1)}
                            disabled={selectedQty <= 0}
                            className="p-1.5 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 cursor-pointer"
                          >
                            <Minus className="w-3.5 h-3.5" />
                          </button>
                          <input
                            type="number"
                            min={0}
                            max={line.remainingQty}
                            step="any"
                            value={selectedQty === 0 ? '' : selectedQty}
                            placeholder="0"
                            onChange={(e) => setLineQty(line, Number(e.target.value))}
                            className="w-14 text-center text-xs font-mono font-bold text-slate-900 dark:text-slate-100 bg-transparent focus:outline-none py-1"
                          />
                          <button
                            type="button"
                            onClick={() => setLineQty(line, selectedQty + 1)}
                            disabled={selectedQty >= line.remainingQty}
                            className="p-1.5 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 cursor-pointer"
                          >
                            <Plus className="w-3.5 h-3.5" />
                          </button>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            setLineQty(
                              line,
                              selectedQty >= line.remainingQty ? 0 : line.remainingQty
                            )
                          }
                          className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-[11px] font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                        >
                          {selectedQty >= line.remainingQty ? 'Clear' : 'Max'}
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Step 2 (Exchange Mode Only): Replacement Item Picker */}
          {mode === 'exchange' && (
            <div className="space-y-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-950/40 p-4">
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  2. Replacement Items (Given to Customer)
                </h4>
                <span className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                  {exchangeItems.length} line{exchangeItems.length === 1 ? '' : 's'} added
                </span>
              </div>

              <form onSubmit={handleExchangeBarcodeSubmit} className="relative">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={exchangeSearch}
                  onChange={(e) => setExchangeSearch(e.target.value)}
                  placeholder={
                    isRetail
                      ? 'Search item name, SKU, or scan barcode & press Enter...'
                      : 'Search menu item or SKU...'
                  }
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 pl-9 pr-9 py-2 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-teal-500/30"
                />
                {isRetail && (
                  <Barcode className="w-4 h-4 text-slate-400 absolute right-3 top-1/2 -translate-y-1/2" />
                )}
              </form>

              {/* Picker Grid */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-48 overflow-y-auto pr-1">
                {filteredExchangeProducts.map((p) => {
                  const hasVars = Array.isArray(p.variants) && p.variants.length > 0;
                  const tracked = isProductStockTracked(p);
                  if (hasVars) {
                    return (
                      <div
                        key={p.id}
                        className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-2.5 space-y-1.5"
                      >
                        <div className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                          {p.name}
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {(p.variants ?? []).map((v) => {
                            const avail = getAvailableExchangeStock(p, v);
                            const oos = tracked && hasVariantStockTracking(p) ? avail < 1 : tracked && avail < 1;
                            return (
                              <button
                                key={v.id}
                                type="button"
                                disabled={oos}
                                onClick={() => addExchangeItem(p, v)}
                                className="px-2 py-1 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 hover:border-teal-500 text-[11px] font-medium text-slate-800 dark:text-slate-200 disabled:opacity-45 cursor-pointer flex items-center gap-1"
                              >
                                <span>{v.name}</span>
                                <span className="font-mono text-slate-500">
                                  {formatMoney(v.price, store.currency)}
                                </span>
                                {tracked && (
                                  <span
                                    className={`font-mono text-[10px] ${
                                      avail <= 0
                                        ? 'text-red-600 dark:text-red-400 font-bold'
                                        : 'text-emerald-700 dark:text-emerald-400'
                                    }`}
                                  >
                                    ({avail})
                                  </span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    );
                  }

                  const avail = getAvailableExchangeStock(p);
                  const oos = tracked && avail < 1;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      disabled={oos}
                      onClick={() => addExchangeItem(p)}
                      className="text-left rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 hover:border-teal-500 p-2.5 flex items-center justify-between gap-2 disabled:opacity-45 cursor-pointer"
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-slate-900 dark:text-slate-100 truncate">
                          {p.name}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono">
                          {formatMoney(p.sellingPrice, store.currency)}
                          {tracked && (
                            <span
                              className={`ml-2 ${
                                oos ? 'text-red-600 dark:text-red-400 font-semibold' : ''
                              }`}
                            >
                              {oos ? 'OOS' : `Stock: ${avail}`}
                            </span>
                          )}
                        </div>
                      </div>
                      <Plus className="w-4 h-4 brand-text shrink-0" />
                    </button>
                  );
                })}
              </div>

              {/* Selected Replacement Cart */}
              {exchangeItems.length > 0 && (
                <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 divide-y divide-slate-100 dark:divide-slate-800">
                  {exchangeItems.map((ex, idx) => (
                    <div
                      key={`${ex.productId}-${ex.variantId || ex.variantName || 'base'}-${idx}`}
                      className="px-3 py-2 flex items-center justify-between gap-2 text-xs"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="font-semibold text-slate-900 dark:text-slate-100 truncate">
                          {ex.name}
                        </div>
                        <div className="text-[11px] font-mono text-slate-500">
                          {formatMoney(ex.unitPrice, store.currency)} × {ex.quantity} ={' '}
                          <span className="font-semibold text-slate-800 dark:text-slate-200">
                            {formatMoney(ex.lineTotal, store.currency)}
                          </span>
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => updateExchangeItemQty(idx, -1)}
                          className="p-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                        >
                          <Minus className="w-3 h-3" />
                        </button>
                        <span className="w-6 text-center font-mono font-bold">{ex.quantity}</span>
                        <button
                          type="button"
                          onClick={() => updateExchangeItemQty(idx, 1)}
                          className="p-1 rounded border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                        >
                          <Plus className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setExchangeItems((prev) => prev.filter((_, i) => i !== idx))
                          }
                          className="p-1 text-red-500 hover:bg-red-50 dark:hover:bg-red-950/30 rounded cursor-pointer ml-1"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Step 3: Financial Breakdown & Settlement */}
          {returnBreakdown && (
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 p-4 space-y-3">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                <div>
                  <div className="text-slate-500">Return Subtotal</div>
                  <div className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                    {formatMoney(returnBreakdown.refundSubtotal, store.currency)}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Prop. Discount (-)</div>
                  <div className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                    -{formatMoney(returnBreakdown.refundDiscount, store.currency)}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Prop. Tax (+)</div>
                  <div className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                    +{formatMoney(returnBreakdown.refundTax, store.currency)}
                  </div>
                </div>
                <div>
                  <div className="text-slate-500">Return Credit Value</div>
                  <div className="font-mono font-bold text-teal-700 dark:text-teal-300">
                    {formatMoney(returnBreakdown.refundTotal, store.currency)}
                  </div>
                </div>
              </div>

              {mode === 'return' ? (
                <div className="pt-2 border-t border-slate-200 dark:border-slate-800 space-y-2.5">
                  <div className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                    Settlement Method
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <button
                      type="button"
                      onClick={() => setRefundMethod('cash')}
                      className={`p-2.5 rounded-lg border text-left text-xs transition cursor-pointer ${
                        refundMethod === 'cash'
                          ? 'border-teal-600 bg-teal-50 dark:bg-teal-950/40 text-teal-900 dark:text-teal-100 font-semibold'
                          : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300'
                      }`}
                    >
                      <div>Cash Refund</div>
                      <div className="text-[11px] font-normal opacity-75">
                        Paid out from drawer
                      </div>
                    </button>

                    <button
                      type="button"
                      onClick={() => setRefundMethod('credit_note')}
                      className={`p-2.5 rounded-lg border text-left text-xs transition cursor-pointer ${
                        refundMethod === 'credit_note'
                          ? 'border-teal-600 bg-teal-50 dark:bg-teal-950/40 text-teal-900 dark:text-teal-100 font-semibold'
                          : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300'
                      }`}
                    >
                      <div>Credit Note Slip</div>
                      <div className="text-[11px] font-normal opacity-75">
                        Store credit / voucher
                      </div>
                    </button>

                    <button
                      type="button"
                      disabled={!canUseUdhaarAdjust}
                      onClick={() => setRefundMethod('udhaar_adjust')}
                      className={`p-2.5 rounded-lg border text-left text-xs transition cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                        refundMethod === 'udhaar_adjust'
                          ? 'border-teal-600 bg-teal-50 dark:bg-teal-950/40 text-teal-900 dark:text-teal-100 font-semibold'
                          : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300'
                      }`}
                    >
                      <div>Adjust Udhaar</div>
                      <div className="text-[11px] font-normal opacity-75">
                        {matchedCustomer
                          ? `Bal: ${formatMoney(matchedCustomer.creditBalance ?? 0, store.currency)}`
                          : 'Requires Khata customer'}
                      </div>
                    </button>
                  </div>

                  {refundMethod === 'udhaar_adjust' && udhaarPreview && (
                    <div className="rounded-lg border border-amber-200 dark:border-amber-900/60 bg-amber-50/70 dark:bg-amber-950/30 p-3 text-xs space-y-2">
                      <div className="flex justify-between">
                        <span>Udhaar Credit Reversed:</span>
                        <span className="font-mono font-bold">
                          {formatMoney(udhaarPreview.creditReversed, store.currency)}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span>Customer Remaining Balance:</span>
                        <span className="font-mono font-semibold">
                          {formatMoney(udhaarPreview.nextCreditBalance, store.currency)}
                        </span>
                      </div>
                      {returnBreakdown.refundTotal > udhaarPreview.creditReversed + 0.001 && (
                        <div className="pt-1.5 border-t border-amber-200/80 dark:border-amber-800 space-y-1.5">
                          <div className="font-semibold text-amber-900 dark:text-amber-200">
                            Excess Refund (
                            {formatMoney(
                              returnBreakdown.refundTotal - udhaarPreview.creditReversed,
                              store.currency
                            )}
                            ) Settlement:
                          </div>
                          <div className="flex gap-2">
                            <button
                              type="button"
                              onClick={() => setUdhaarOverflowMethod('cash')}
                              className={`px-3 py-1 rounded border text-xs font-semibold cursor-pointer ${
                                udhaarOverflowMethod === 'cash'
                                  ? 'brand-bg text-white border-transparent'
                                  : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700'
                              }`}
                            >
                              Cash Refund
                            </button>
                            <button
                              type="button"
                              onClick={() => setUdhaarOverflowMethod('credit_note')}
                              className={`px-3 py-1 rounded border text-xs font-semibold cursor-pointer ${
                                udhaarOverflowMethod === 'credit_note'
                                  ? 'brand-bg text-white border-transparent'
                                  : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700'
                              }`}
                            >
                              Credit Note
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              ) : (
                <div className="pt-2 border-t border-slate-200 dark:border-slate-800 space-y-2.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <span className="text-slate-500">New Items Total (incl. tax):</span>{' '}
                      <span className="font-mono font-bold text-slate-900 dark:text-slate-100">
                        {formatMoney(exchangeTotals.newTotal, store.currency)}
                      </span>
                    </div>
                    <div>
                      {exchangeTotals.netDelta > 0 ? (
                        <span className="font-bold text-emerald-700 dark:text-emerald-400">
                          Customer Pays: {formatMoney(exchangeTotals.netDelta, store.currency)}
                        </span>
                      ) : exchangeTotals.netDelta < 0 ? (
                        <span className="font-bold text-red-600 dark:text-red-400">
                          Refund to Customer:{' '}
                          {formatMoney(Math.abs(exchangeTotals.netDelta), store.currency)}
                        </span>
                      ) : (
                        <span className="font-bold text-slate-700 dark:text-slate-300">
                          Even Exchange (Rs 0.00 difference)
                        </span>
                      )}
                    </div>
                  </div>

                  {exchangeTotals.netDelta > 0 && (
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-slate-600 dark:text-slate-400 font-semibold">
                        Collect Balance Via:
                      </span>
                      {(['cash', 'card', 'bank_qr'] as ExpensePaymentMethod[]).map((m) => (
                        <button
                          key={m}
                          type="button"
                          onClick={() => setExchangeNetMethod(m)}
                          className={`px-3 py-1 rounded-lg border text-xs font-semibold uppercase cursor-pointer ${
                            exchangeNetMethod === m
                              ? 'brand-bg text-white border-transparent'
                              : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700'
                          }`}
                        >
                          {m === 'bank_qr' ? 'Bank / QR' : m}
                        </button>
                      ))}
                    </div>
                  )}

                  {exchangeTotals.netDelta < 0 && (
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-slate-600 dark:text-slate-400 font-semibold">
                        Refund Balance Via:
                      </span>
                      <button
                        type="button"
                        onClick={() => setExchangeRefundChoice('cash')}
                        className={`px-3 py-1 rounded-lg border text-xs font-semibold cursor-pointer ${
                          exchangeRefundChoice === 'cash'
                            ? 'brand-bg text-white border-transparent'
                            : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700'
                        }`}
                      >
                        Cash Refund
                      </button>
                      <button
                        type="button"
                        onClick={() => setExchangeRefundChoice('credit_note')}
                        className={`px-3 py-1 rounded-lg border text-xs font-semibold cursor-pointer ${
                          exchangeRefundChoice === 'credit_note'
                            ? 'brand-bg text-white border-transparent'
                            : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-700'
                        }`}
                      >
                        Credit Note
                      </button>
                    </div>
                  )}
                </div>
              )}

              {drawerInsufficientCash && (
                <div className="rounded-lg border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/40 px-3 py-2 text-xs text-amber-800 dark:text-amber-300 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>
                    Cash Drawer Warning: Cash refund{' '}
                    <strong>{formatMoney(estimatedCashOutflow, store.currency)}</strong> exceeds
                    expected open shift drawer cash (
                    <strong>{formatMoney(openShiftExpectedCash ?? 0, store.currency)}</strong>).
                  </span>
                </div>
              )}
            </div>
          )}

          {/* Step 4: Mandatory Reason */}
          <div className="space-y-2">
            <label className="block text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              {mode === 'exchange' ? '3.' : '2.'} Reason (Mandatory, min 3 chars)
            </label>
            <div className="flex flex-wrap gap-1.5">
              {RETURN_REASON_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => setReason(preset)}
                  className={`px-2.5 py-1 rounded-lg border text-xs font-medium transition cursor-pointer ${
                    reason === preset
                      ? 'brand-bg text-white border-transparent'
                      : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  {preset}
                </button>
              ))}
            </div>
            <input
              type="text"
              maxLength={BLUEPRINT_LIMITS.RETURN_REASON_MAX}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Enter exact return or exchange reason..."
              className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-teal-500/30"
            />
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 flex items-center justify-between gap-3">
          <div className="text-xs text-slate-500 dark:text-slate-400">
            {isStoreFbrReady(store) && sale.fbrStatus === 'verified' ? (
              <span>FBR Credit Note (InvoiceType 3) will auto-sync.</span>
            ) : (
              <span>Printable Credit Note slip will open after saving.</span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              className="px-4 py-2 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={
                submitting ||
                !returnBreakdown ||
                selectedLines.length === 0 ||
                (mode === 'exchange' && exchangeItems.length === 0) ||
                reason.trim().length < 3
              }
              onClick={() => void handleSubmit()}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg brand-bg text-xs font-semibold text-white hover:opacity-95 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
            >
              {submitting ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <CheckCircle2 className="w-3.5 h-3.5" />
              )}
              <span>
                {submitting
                  ? 'Saving...'
                  : mode === 'exchange'
                  ? 'Confirm Exchange & Print Slip'
                  : 'Confirm Return & Print Slip'}
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
