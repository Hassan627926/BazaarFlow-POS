import React, { useMemo, useState } from 'react';
import { AlertTriangle, Printer, RefreshCw, Search } from 'lucide-react';
import { doc, serverTimestamp, writeBatch } from 'firebase/firestore';
import { commitFirestoreWrite, db, handleFirestoreError, OperationType } from '../firebase';
import type {
  BarcodeLabelPrintItem,
  PrintJob,
  Product,
  ProductVariant,
  StoreConfig,
} from '../types';
import {
  findDuplicateBarcodesInStore,
  formatMoney,
  generateEAN13Barcode,
} from '../utils/posHelpers';
import { BarcodeSvg } from './BarcodeSvg';

interface BarcodeStudioViewProps {
  store: StoreConfig;
  products: Product[];
  onPrintJob: (job: PrintJob) => void;
}

interface BarcodeCardEntry {
  key: string;
  product: Product;
  variant?: ProductVariant;
  displayName: string;
  sku: string;
  barcode: string;
  price: number;
  stockLabel: string;
}

function generateUniqueStoreEAN13(usedLower: Set<string>): string {
  for (let attempt = 0; attempt < 25; attempt++) {
    const candidate = generateEAN13Barcode();
    if (!usedLower.has(candidate.toLowerCase())) {
      usedLower.add(candidate.toLowerCase());
      return candidate;
    }
  }
  const fallback = generateEAN13Barcode();
  usedLower.add(fallback.toLowerCase());
  return fallback;
}

export const BarcodeStudioView: React.FC<BarcodeStudioViewProps> = ({
  store,
  products,
  onPrintJob,
}) => {
  const [search, setSearch] = useState('');
  const [copiesMap, setCopiesMap] = useState<Record<string, number>>({});
  const [generatingMissing, setGeneratingMissing] = useState(false);

  const duplicateBarcodesMap = useMemo(
    () => findDuplicateBarcodesInStore(products),
    [products]
  );

  const entries = useMemo<BarcodeCardEntry[]>(() => {
    const list: BarcodeCardEntry[] = [];
    for (const p of products) {
      if (Array.isArray(p.variants) && p.variants.length > 0) {
        for (const v of p.variants) {
          const vStock =
            typeof v.stock === 'number' && Number.isFinite(v.stock) ? v.stock : p.stock;
          list.push({
            key: `${p.id}::${v.id}`,
            product: p,
            variant: v,
            displayName: `${p.name} - ${v.name}`,
            sku: v.sku || p.sku,
            barcode: (v.barcode || '').trim(),
            price: v.price,
            stockLabel: `${vStock} ${p.unit}`,
          });
        }
      } else {
        list.push({
          key: p.id,
          product: p,
          displayName: p.name,
          sku: p.sku,
          barcode: (p.barcode || '').trim(),
          price: p.sellingPrice,
          stockLabel: `${p.stock} ${p.unit}`,
        });
      }
    }
    return list;
  }, [products]);

  const missingCount = useMemo(
    () => entries.filter((e) => !e.barcode).length,
    [entries]
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter(
      (e) =>
        e.displayName.toLowerCase().includes(q) ||
        e.sku.toLowerCase().includes(q) ||
        e.barcode.toLowerCase().includes(q) ||
        e.product.category.toLowerCase().includes(q)
    );
  }, [entries, search]);

  const selectedLabels = useMemo<BarcodeLabelPrintItem[]>(() => {
    return entries
      .filter((e) => Boolean(e.barcode) && (copiesMap[e.key] ?? 0) > 0)
      .map((e) => ({
        product: e.product,
        ...(e.variant ? { variant: e.variant } : {}),
        copies: copiesMap[e.key],
      }));
  }, [entries, copiesMap]);

  const totalLabelsSelected = useMemo(
    () => selectedLabels.reduce((acc, item) => acc + item.copies, 0),
    [selectedLabels]
  );

  const handleGenerateMissingBarcodes = async () => {
    if (missingCount === 0) return;

    const usedLower = new Set<string>();
    for (const p of products) {
      if (p.barcode.trim()) usedLower.add(p.barcode.trim().toLowerCase());
      if (Array.isArray(p.variants)) {
        for (const v of p.variants) {
          if ((v.barcode || '').trim()) usedLower.add((v.barcode || '').trim().toLowerCase());
        }
      }
    }

    setGeneratingMissing(true);
    const path = `stores/${store.id}/products`;
    try {
      const batch = writeBatch(db);
      let hasWrites = false;

      for (const p of products) {
        if (Array.isArray(p.variants) && p.variants.length > 0) {
          const needsVar = p.variants.some((v) => !(v.barcode || '').trim());
          if (!needsVar) continue;
          const nextVariants = p.variants.map((v) =>
            (v.barcode || '').trim()
              ? v
              : { ...v, barcode: generateUniqueStoreEAN13(usedLower) }
          );
          batch.update(doc(db, 'stores', store.id, 'products', p.id), {
            variants: nextVariants,
            updatedAt: serverTimestamp(),
          });
          hasWrites = true;
        } else if (!p.barcode.trim()) {
          batch.update(doc(db, 'stores', store.id, 'products', p.id), {
            barcode: generateUniqueStoreEAN13(usedLower),
            updatedAt: serverTimestamp(),
          });
          hasWrites = true;
        }
      }

      if (hasWrites) {
        await commitFirestoreWrite(() => batch.commit());
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, path);
    } finally {
      setGeneratingMissing(false);
    }
  };

  const handleRegenerateSingle = async (entry: BarcodeCardEntry) => {
    const usedLower = new Set<string>();
    for (const p of products) {
      if (p.barcode.trim()) usedLower.add(p.barcode.trim().toLowerCase());
      if (Array.isArray(p.variants)) {
        for (const v of p.variants) {
          if ((v.barcode || '').trim()) usedLower.add((v.barcode || '').trim().toLowerCase());
        }
      }
    }
    const nextCode = generateUniqueStoreEAN13(usedLower);
    const path = `stores/${store.id}/products/${entry.product.id}`;
    try {
      const batch = writeBatch(db);
      if (entry.variant && Array.isArray(entry.product.variants)) {
        const nextVariants = entry.product.variants.map((v) =>
          v.id === entry.variant!.id ? { ...v, barcode: nextCode } : v
        );
        batch.update(doc(db, 'stores', store.id, 'products', entry.product.id), {
          variants: nextVariants,
          updatedAt: serverTimestamp(),
        });
      } else {
        batch.update(doc(db, 'stores', store.id, 'products', entry.product.id), {
          barcode: nextCode,
          updatedAt: serverTimestamp(),
        });
      }
      await commitFirestoreWrite(() => batch.commit());
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, path);
    }
  };

  const setCopies = (entryKey: string, count: number) => {
    setCopiesMap((prev) => ({
      ...prev,
      [entryKey]: Math.max(0, Math.min(60, count)),
    }));
  };

  const handlePrintSelected = () => {
    if (selectedLabels.length === 0) return;
    onPrintJob({ type: 'barcodes', labels: selectedLabels });
  };

  return (
    <div className="space-y-5">
      {duplicateBarcodesMap.size > 0 && (
        <div className="rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-4 py-3 flex items-start gap-2.5 text-xs text-amber-900 dark:text-amber-200">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
          <div className="space-y-0.5">
            <div className="font-semibold">
              Duplicate Barcodes Across Catalog ({duplicateBarcodesMap.size})
            </div>
            <div className="text-[11px] text-amber-800 dark:text-amber-300">
              {Array.from(duplicateBarcodesMap.entries())
                .slice(0, 3)
                .map(([code, owners]) => `${code} -> ${owners.join(' vs ')}`)
                .join(' · ')}
              {duplicateBarcodesMap.size > 3
                ? ` (+${duplicateBarcodesMap.size - 3} more)`
                : ''}
            </div>
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
        <div className="relative flex-1 min-w-[220px] max-w-md">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search retail products, variants, SKU, or barcodes..."
            className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 pl-9 pr-3 py-2 text-xs text-slate-900 dark:text-slate-100"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {missingCount > 0 && (
            <button
              type="button"
              disabled={generatingMissing}
              onClick={() => void handleGenerateMissingBarcodes()}
              className="inline-flex items-center gap-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3.5 py-2 text-xs font-semibold text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-700 whitespace-nowrap cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>
                {generatingMissing
                  ? 'Generating...'
                  : `Auto-Generate ${missingCount} Missing`}
              </span>
            </button>
          )}

          <button
            type="button"
            disabled={totalLabelsSelected === 0}
            onClick={handlePrintSelected}
            className="inline-flex items-center gap-2 rounded-lg brand-bg px-4 py-2 text-xs font-semibold text-white disabled:opacity-50 whitespace-nowrap cursor-pointer"
          >
            <Printer className="w-4 h-4" />
            <span>Print Selected Labels ({totalLabelsSelected})</span>
          </button>
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-10 text-center text-sm text-slate-500 dark:text-slate-400">
          Add retail products in Inventory to generate scannable EAN-13 barcode labels.
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {filtered.map((entry) => {
            const qty = copiesMap[entry.key] ?? 0;
            const isDupe =
              Boolean(entry.barcode) &&
              duplicateBarcodesMap.has(entry.barcode.toLowerCase());
            return (
              <div
                key={entry.key}
                className={`rounded-xl border bg-white dark:bg-slate-900 p-4 flex flex-col justify-between gap-3 ${
                  isDupe
                    ? 'border-amber-300 dark:border-amber-700'
                    : 'border-slate-200 dark:border-slate-800'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                      {entry.displayName}
                    </div>
                    <div className="text-xs text-slate-500 dark:text-slate-400">
                      {entry.product.category}
                      {entry.sku ? ` · ${entry.sku}` : ''} · {formatMoney(entry.price, store.currency)} ·{' '}
                      {entry.stockLabel}
                    </div>
                    {isDupe && (
                      <div className="text-[10px] font-semibold text-amber-700 dark:text-amber-400 mt-0.5">
                        Duplicate barcode across catalog — regenerate recommended
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleRegenerateSingle(entry)}
                    className="rounded-lg p-1.5 text-slate-400 hover:text-slate-800 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer shrink-0"
                    title="Generate new EAN-13 barcode"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                  </button>
                </div>

                <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white p-3 flex items-center justify-center min-h-[78px]">
                  <BarcodeSvg value={entry.barcode} height={42} width={1.45} fontSize={11} />
                </div>

                <div className="flex items-center justify-between gap-2 pt-1">
                  <div className="flex items-center gap-1.5">
                    <label
                      htmlFor={`copies-${entry.key}`}
                      className="text-xs text-slate-500 dark:text-slate-400"
                    >
                      Labels:
                    </label>
                    <input
                      id={`copies-${entry.key}`}
                      type="number"
                      min="0"
                      max="60"
                      value={qty}
                      onChange={(e) => setCopies(entry.key, Number(e.target.value))}
                      className="w-16 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2 py-1 text-center font-mono text-xs tabular-nums text-slate-900 dark:text-slate-100"
                    />
                  </div>

                  <button
                    type="button"
                    disabled={!entry.barcode}
                    onClick={() =>
                      onPrintJob({
                        type: 'barcodes',
                        labels: [
                          {
                            product: entry.product,
                            ...(entry.variant ? { variant: entry.variant } : {}),
                            copies: Math.max(1, qty || 4),
                          },
                        ],
                      })
                    }
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40 whitespace-nowrap cursor-pointer"
                  >
                    <Printer className="w-3.5 h-3.5" />
                    <span>Quick Print {qty > 0 ? `(${qty})` : '(4)'}</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
