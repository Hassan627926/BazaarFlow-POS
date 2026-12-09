import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpDown,
  Barcode,
  Download,
  Edit3,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { deleteDoc, doc, serverTimestamp, setDoc, writeBatch } from 'firebase/firestore';
import { commitFirestoreWrite, db, handleFirestoreError, OperationType } from '../firebase';
import {
  BLUEPRINT_LIMITS,
  type Product,
  type ProductVariant,
  type StockLog,
  type StockReason,
  type StoreConfig,
} from '../types';
import {
  exportInventoryCSV,
  findDuplicateBarcodesInStore,
  formatDateTime,
  formatMoney,
  generateEAN13Barcode,
  generateSafeId,
  hasVariantStockTracking,
  isProductStockTracked,
  recomputeParentMinStockFromVariants,
  recomputeParentStockFromVariants,
} from '../utils/posHelpers';
import { BarcodeSvg } from './BarcodeSvg';
import { useBackHandler } from '../hooks/useBackNavigation';

interface InventoryViewProps {
  store: StoreConfig;
  products: Product[];
  stockLogs: StockLog[];
  ownerId: string;
}

export const InventoryView: React.FC<InventoryViewProps> = ({
  store,
  products,
  stockLogs,
  ownerId,
}) => {
  const isRetail = store.businessType === 'retail';
  const [subTab, setSubTab] = useState<'items' | 'logs'>('items');
  const [search, setSearch] = useState('');
  const [stockFilter, setStockFilter] = useState<'all' | 'low' | 'out'>('all');

  // Product Form Modal State
  const [formOpen, setFormOpen] = useState(false);
  const [editingProduct, setEditingProduct] = useState<Product | null>(null);
  const [name, setName] = useState('');
  const [sku, setSku] = useState('');
  const [barcode, setBarcode] = useState('');
  const [category, setCategory] = useState(isRetail ? 'Groceries' : 'Main Course');
  const [isAddingNewCategory, setIsAddingNewCategory] = useState(false);
  const [lastUsedCategory, setLastUsedCategory] = useState('');
  const [costPrice, setCostPrice] = useState('');
  const [sellingPrice, setSellingPrice] = useState('');
  const [stock, setStock] = useState('0');
  const [minStock, setMinStock] = useState('5');
  const [unit, setUnit] = useState(isRetail ? 'pcs' : 'plate');
  const [trackStock, setTrackStock] = useState<boolean>(isRetail);
  const [variants, setVariants] = useState<
    Array<{
      id: string;
      name: string;
      sku: string;
      barcode: string;
      price: string;
      costPrice: string;
      stock: string;
      minStock: string;
    }>
  >([]);
  const [active, setActive] = useState(true);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Quick Stock Adjustment Modal State
  const [adjustingProduct, setAdjustingProduct] = useState<Product | null>(null);
  const [adjustVariantId, setAdjustVariantId] = useState<string>('');
  const [adjustReason, setAdjustReason] = useState<StockReason>('restock');
  const [adjustQty, setAdjustQty] = useState('10');
  const [adjustNote, setAdjustNote] = useState('');
  const [adjustSaving, setAdjustSaving] = useState(false);

  useBackHandler(adjustingProduct !== null, () => setAdjustingProduct(null), 84);
  useBackHandler(formOpen, () => setFormOpen(false), 82);
  useBackHandler(subTab === 'logs', () => setSubTab('items'), 72);

  const duplicateBarcodesMap = useMemo(
    () => (isRetail ? findDuplicateBarcodesInStore(products) : new Map<string, string[]>()),
    [products, isRetail]
  );

  const draftDuplicateBarcodes = useMemo(() => {
    if (!isRetail || !formOpen) return new Set<string>();
    const counts = new Map<string, number>();
    const addCode = (raw: string) => {
      const c = raw.trim().toLowerCase();
      if (!c) return;
      counts.set(c, (counts.get(c) ?? 0) + 1);
    };
    for (const p of products) {
      if (editingProduct && p.id === editingProduct.id) continue;
      addCode(p.barcode);
      if (Array.isArray(p.variants)) {
        for (const v of p.variants) addCode(v.barcode || '');
      }
    }
    addCode(barcode);
    for (const v of variants) addCode(v.barcode);
    const dupes = new Set<string>();
    counts.forEach((cnt, code) => {
      if (cnt > 1) dupes.add(code);
    });
    return dupes;
  }, [isRetail, formOpen, products, editingProduct, barcode, variants]);

  const metrics = useMemo(() => {
    const totalSkus = products.length;
    const trackedProducts = products.filter((p) => isProductStockTracked(p));
    const unlimitedCount = totalSkus - trackedProducts.length;
    const totalUnits = trackedProducts.reduce((a, p) => a + p.stock, 0);
    const costValue = trackedProducts.reduce((a, p) => a + p.costPrice * p.stock, 0);
    const retailValue = trackedProducts.reduce((a, p) => a + p.sellingPrice * p.stock, 0);
    const lowStock = trackedProducts.filter((p) => {
      if (p.stock <= 0) return false;
      const varLow =
        isRetail &&
        hasVariantStockTracking(p) &&
        p.variants!.some((v) => typeof v.stock === 'number' && v.stock <= (v.minStock ?? 0));
      return p.stock <= p.minStock || varLow;
    }).length;
    const outStock = trackedProducts.filter((p) => p.stock <= 0).length;
    return { totalSkus, unlimitedCount, totalUnits, costValue, retailValue, lowStock, outStock };
  }, [products, isRetail]);

  const filteredProducts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return products.filter((p) => {
      const tracked = isProductStockTracked(p);
      const varLow =
        isRetail &&
        hasVariantStockTracking(p) &&
        p.variants!.some((v) => typeof v.stock === 'number' && v.stock <= (v.minStock ?? 0));
      if (stockFilter === 'low' && !(tracked && p.stock > 0 && (p.stock <= p.minStock || varLow))) {
        return false;
      }
      if (stockFilter === 'out' && !(tracked && p.stock <= 0)) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        p.category.toLowerCase().includes(q) ||
        p.sku.toLowerCase().includes(q) ||
        (isRetail && p.barcode.toLowerCase().includes(q)) ||
        (Array.isArray(p.variants) &&
          p.variants.some(
            (v) =>
              v.name.toLowerCase().includes(q) ||
              (v.sku || '').toLowerCase().includes(q) ||
              (isRetail && (v.barcode || '').toLowerCase().includes(q))
          ))
      );
    });
  }, [products, search, stockFilter, isRetail]);

  const existingCategories = useMemo(() => {
    const set = new Set<string>();
    products.forEach((p) => {
      const c = p.category.trim();
      if (c) set.add(c);
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [products]);

  const openCreateModal = () => {
    setEditingProduct(null);
    setName('');
    setSku('');
    setBarcode(isRetail ? generateEAN13Barcode() : '');
    if (existingCategories.length > 0) {
      const preferred =
        lastUsedCategory && existingCategories.includes(lastUsedCategory)
          ? lastUsedCategory
          : existingCategories[0];
      setCategory(preferred);
      setIsAddingNewCategory(false);
    } else {
      setCategory('');
      setIsAddingNewCategory(true);
    }
    const defaultTracked = isRetail;
    setTrackStock(defaultTracked);
    setVariants([]);
    setCostPrice('');
    setSellingPrice('');
    setStock(defaultTracked ? '20' : '0');
    setMinStock(defaultTracked ? '5' : '0');
    setUnit(isRetail ? 'pcs' : 'plate');
    setActive(true);
    setFormError(null);
    setFormOpen(true);
  };

  const openEditModal = (product: Product) => {
    const tracked = isProductStockTracked(product);
    setEditingProduct(product);
    setName(product.name);
    setSku(product.sku);
    setBarcode(isRetail ? product.barcode : '');
    setCategory(product.category);
    setIsAddingNewCategory(!existingCategories.includes(product.category));
    setTrackStock(tracked);
    setVariants(
      Array.isArray(product.variants)
        ? product.variants.map((v) => ({
            id: v.id || generateSafeId('var'),
            name: v.name,
            sku: v.sku || '',
            barcode: isRetail ? v.barcode || '' : '',
            price: String(v.price),
            costPrice: v.costPrice && v.costPrice > 0 ? String(v.costPrice) : '',
            stock:
              typeof v.stock === 'number' && Number.isFinite(v.stock)
                ? String(v.stock)
                : isRetail
                ? '0'
                : '',
            minStock:
              typeof v.minStock === 'number' && Number.isFinite(v.minStock)
                ? String(v.minStock)
                : isRetail
                ? '2'
                : '',
          }))
        : []
    );
    setCostPrice(product.costPrice > 0 ? String(product.costPrice) : '');
    setSellingPrice(String(product.sellingPrice));
    setStock(String(product.stock));
    setMinStock(String(product.minStock));
    setUnit(product.unit);
    setActive(product.active);
    setFormError(null);
    setFormOpen(true);
  };

  const applyVariantPreset = (names: string[]) => {
    const existingPrice = sellingPrice.trim();
    const existingCost = costPrice.trim();
    const baseSku = sku.trim();
    setVariants(
      names.map((label, idx) => ({
        id: generateSafeId(`var${idx}`),
        name: label,
        sku: isRetail && baseSku ? `${baseSku}-${label.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 8)}` : '',
        barcode: isRetail ? generateEAN13Barcode() : '',
        price: isRetail ? existingPrice : idx === 0 ? existingPrice : '',
        costPrice: isRetail ? existingCost : idx === 0 ? existingCost : '',
        stock: isRetail ? '0' : '',
        minStock: isRetail ? '2' : '',
      }))
    );
  };

  const addCustomVariant = () => {
    if (variants.length >= BLUEPRINT_LIMITS.VARIANTS_MAX) return;
    setVariants((prev) => [
      ...prev,
      {
        id: generateSafeId('var'),
        name: '',
        sku: '',
        barcode: isRetail ? generateEAN13Barcode() : '',
        price: isRetail ? sellingPrice.trim() : '',
        costPrice: isRetail ? costPrice.trim() : '',
        stock: isRetail ? '0' : '',
        minStock: isRetail ? '2' : '',
      },
    ]);
  };

  const handleSaveProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = name.trim();
    const cleanCat = category.trim();
    const effectiveTrackStock = isRetail ? true : trackStock;
    let parsedCost = costPrice.trim() === '' ? 0 : Number(costPrice);
    let parsedSell = Number(sellingPrice || 0);
    let parsedStock = effectiveTrackStock ? Number(stock || 0) : 0;
    let parsedMin = effectiveTrackStock ? Number(minStock || 0) : 0;

    if (!cleanName || !cleanCat) {
      setFormError('Item name and category are required.');
      return;
    }

    let sanitizedVariants: ProductVariant[] = [];
    if (variants.length > 0) {
      if (variants.length > BLUEPRINT_LIMITS.VARIANTS_MAX) {
        setFormError(
          `Maximum ${BLUEPRINT_LIMITS.VARIANTS_MAX} variants allowed per ${isRetail ? 'product' : 'dish'}.`
        );
        return;
      }
      for (const v of variants) {
        const vName = v.name.trim().slice(0, BLUEPRINT_LIMITS.VARIANT_NAME_MAX);
        const vPrice = Number(v.price);
        const vCost = v.costPrice.trim() === '' ? 0 : Number(v.costPrice);
        const vSku = v.sku.trim().slice(0, BLUEPRINT_LIMITS.SKU_MAX);
        const vBarcode = isRetail ? v.barcode.trim().slice(0, BLUEPRINT_LIMITS.BARCODE_MAX) : '';
        const vStock = isRetail ? Number(v.stock.trim() === '' ? 0 : v.stock) : undefined;
        const vMin = isRetail ? Number(v.minStock.trim() === '' ? 0 : v.minStock) : undefined;
        if (!vName) {
          setFormError(
            `Every ${isRetail ? 'variant' : 'dish size'} must have a name (e.g. ${isRetail ? 'M, 500g, Black' : 'Half, Full, Large'}).`
          );
          return;
        }
        if (v.price.trim() === '' || !Number.isFinite(vPrice) || vPrice < 0) {
          setFormError(`Enter a valid price for "${vName}".`);
          return;
        }
        if (!Number.isFinite(vCost) || vCost < 0) {
          setFormError(`Cost price for "${vName}" must be 0 or greater.`);
          return;
        }
        if (isRetail && (vStock === undefined || !Number.isFinite(vStock) || vStock < 0 || vStock > 10_000_000)) {
          setFormError(`Stock for variant "${vName}" must be a valid number (0 or more).`);
          return;
        }
        if (isRetail && (vMin === undefined || !Number.isFinite(vMin) || vMin < 0 || vMin > 1_000_000)) {
          setFormError(`Min stock for variant "${vName}" must be a valid number (0 or more).`);
          return;
        }
        sanitizedVariants.push({
          id: v.id || generateSafeId('var'),
          name: vName,
          ...(vSku ? { sku: vSku } : {}),
          ...(isRetail && vBarcode ? { barcode: vBarcode } : {}),
          price: Number(vPrice.toFixed(2)),
          costPrice: Number(vCost.toFixed(2)),
          ...(isRetail && vStock !== undefined ? { stock: Number(vStock.toFixed(2)) } : {}),
          ...(isRetail && vMin !== undefined ? { minStock: Number(vMin.toFixed(2)) } : {}),
        });
      }
      parsedSell = Math.min(...sanitizedVariants.map((v) => v.price));
      if (isRetail) {
        parsedStock = recomputeParentStockFromVariants(sanitizedVariants, parsedStock);
        parsedMin = recomputeParentMinStockFromVariants(sanitizedVariants, parsedMin);
        if (costPrice.trim() === '') {
          const positiveCosts = sanitizedVariants
            .map((v) => v.costPrice ?? 0)
            .filter((c) => c > 0);
          if (positiveCosts.length > 0) {
            parsedCost = Math.min(...positiveCosts);
          }
        }
      }
    }

    if (
      [parsedCost, parsedSell, parsedStock, parsedMin].some((v) => !Number.isFinite(v) || v < 0)
    ) {
      setFormError('Prices and stock levels must be valid non-negative numbers.');
      return;
    }

    setSaving(true);
    setFormError(null);

    const productId = editingProduct ? editingProduct.id : generateSafeId('prod');
    const path = `stores/${store.id}/products/${productId}`;
    const safeBarcode = isRetail ? barcode.trim().slice(0, BLUEPRINT_LIMITS.BARCODE_MAX) : '';

    try {
      const ref = doc(db, 'stores', store.id, 'products', productId);
      if (editingProduct) {
        const batch = writeBatch(db);
        batch.update(ref, {
          name: cleanName.slice(0, BLUEPRINT_LIMITS.PRODUCT_NAME_MAX),
          sku: sku.trim().slice(0, BLUEPRINT_LIMITS.SKU_MAX),
          barcode: safeBarcode,
          category: cleanCat.slice(0, BLUEPRINT_LIMITS.CATEGORY_MAX),
          costPrice: parsedCost,
          sellingPrice: parsedSell,
          stock: parsedStock,
          minStock: parsedMin,
          unit: unit.trim().slice(0, BLUEPRINT_LIMITS.UNIT_MAX) || 'pcs',
          trackStock: effectiveTrackStock,
          variants: sanitizedVariants,
          active,
          updatedAt: serverTimestamp(),
        });

        if (effectiveTrackStock && parsedStock !== editingProduct.stock) {
          const logId = generateSafeId('log');
          batch.set(doc(db, 'stores', store.id, 'stockLogs', logId), {
            ownerId,
            storeId: store.id,
            productId,
            productName: cleanName.slice(0, BLUEPRINT_LIMITS.PRODUCT_NAME_MAX),
            change: Number((parsedStock - editingProduct.stock).toFixed(2)),
            previousStock: editingProduct.stock,
            newStock: parsedStock,
            reason: 'adjustment',
            note: 'Updated from product editor',
            createdAt: serverTimestamp(),
          });
        }
        await commitFirestoreWrite(() => batch.commit());
      } else {
        await commitFirestoreWrite(() =>
          setDoc(ref, {
            ownerId,
            storeId: store.id,
            name: cleanName.slice(0, BLUEPRINT_LIMITS.PRODUCT_NAME_MAX),
            sku: sku.trim().slice(0, BLUEPRINT_LIMITS.SKU_MAX),
            barcode: safeBarcode,
            category: cleanCat.slice(0, BLUEPRINT_LIMITS.CATEGORY_MAX),
            costPrice: parsedCost,
            sellingPrice: parsedSell,
            stock: parsedStock,
            minStock: parsedMin,
            unit: unit.trim().slice(0, BLUEPRINT_LIMITS.UNIT_MAX) || 'pcs',
            trackStock: effectiveTrackStock,
            variants: sanitizedVariants,
            active,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          })
        );
      }
      setLastUsedCategory(cleanCat);
      setFormOpen(false);
    } catch (err) {
      handleFirestoreError(err, editingProduct ? OperationType.UPDATE : OperationType.CREATE, path);
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteProduct = async (product: Product) => {
    const path = `stores/${store.id}/products/${product.id}`;
    try {
      await commitFirestoreWrite(() =>
        deleteDoc(doc(db, 'stores', store.id, 'products', product.id))
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.DELETE, path);
    }
  };

  const handleAdjustStock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adjustingProduct) return;
    const qty = Number(adjustQty);
    if (!Number.isFinite(qty) || (adjustReason === 'adjustment' ? qty < 0 : qty <= 0)) return;

    const productVariants = Array.isArray(adjustingProduct.variants) ? adjustingProduct.variants : [];
    const adjustingWithVariants =
      isRetail && productVariants.length > 0 && hasVariantStockTracking(adjustingProduct);
    const targetVarIdx = adjustingWithVariants
      ? Math.max(
          0,
          productVariants.findIndex((v) => v.id === adjustVariantId)
        )
      : -1;
    const targetVariant = targetVarIdx >= 0 ? productVariants[targetVarIdx] : null;

    const currentStock = targetVariant
      ? typeof targetVariant.stock === 'number' && Number.isFinite(targetVariant.stock)
        ? Math.max(0, targetVariant.stock)
        : 0
      : adjustingProduct.stock;

    let newTargetStock = currentStock;
    let delta = 0;

    if (adjustReason === 'restock') {
      delta = qty;
      newTargetStock = Number((currentStock + qty).toFixed(2));
    } else if (adjustReason === 'damage') {
      delta = -Math.min(qty, currentStock);
      newTargetStock = Math.max(0, Number((currentStock - qty).toFixed(2)));
    } else {
      newTargetStock = Math.max(0, qty);
      delta = Number((newTargetStock - currentStock).toFixed(2));
    }

    let nextVariantsPayload: ProductVariant[] | undefined;
    let nextParentStock = newTargetStock;

    if (targetVariant && targetVarIdx >= 0) {
      nextVariantsPayload = productVariants.map((v, idx) =>
        idx === targetVarIdx ? { ...v, stock: newTargetStock } : v
      );
      nextParentStock = recomputeParentStockFromVariants(
        nextVariantsPayload,
        adjustingProduct.stock
      );
    }

    setAdjustSaving(true);
    const path = `stores/${store.id}/products/${adjustingProduct.id}`;
    try {
      const batch = writeBatch(db);
      batch.update(doc(db, 'stores', store.id, 'products', adjustingProduct.id), {
        stock: nextParentStock,
        ...(nextVariantsPayload ? { variants: nextVariantsPayload } : {}),
        updatedAt: serverTimestamp(),
      });
      const logId = generateSafeId('log');
      batch.set(doc(db, 'stores', store.id, 'stockLogs', logId), {
        ownerId,
        storeId: store.id,
        productId: adjustingProduct.id,
        productName: adjustingProduct.name.slice(0, BLUEPRINT_LIMITS.PRODUCT_NAME_MAX),
        ...(targetVariant
          ? {
              variantId: targetVariant.id.slice(0, 128),
              variantName: targetVariant.name.slice(0, BLUEPRINT_LIMITS.VARIANT_NAME_MAX),
            }
          : {}),
        change: delta,
        previousStock: currentStock,
        newStock: newTargetStock,
        reason: adjustReason,
        note: (
          adjustNote.trim() ||
          (targetVariant ? `${adjustReason} · ${targetVariant.name}` : adjustReason)
        ).slice(0, BLUEPRINT_LIMITS.STOCK_NOTE_MAX),
        createdAt: serverTimestamp(),
      });
      await commitFirestoreWrite(() => batch.commit());
      setAdjustingProduct(null);
      setAdjustVariantId('');
      setAdjustNote('');
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, path);
    } finally {
      setAdjustSaving(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* KPI Summary Row */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">
            Total {isRetail ? 'Products' : 'Menu Dishes'}
          </div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
            {metrics.totalSkus}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            {isRetail
              ? `${metrics.totalUnits} total units`
              : `${metrics.unlimitedCount} made-to-order · ${metrics.totalUnits} stocked`}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">Stock Cost Value</div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
            {formatMoney(metrics.costValue, store.currency)}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">At purchase cost</div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">Potential Retail Value</div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
            {formatMoney(metrics.retailValue, store.currency)}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">At selling price</div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">Attention Needed</div>
          <div className="mt-1 text-2xl font-bold font-mono tabular-nums text-amber-600 dark:text-amber-400">
            {metrics.lowStock + metrics.outStock}
          </div>
          <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            {metrics.lowStock} low · {metrics.outStock} out of stock
          </div>
        </div>
      </div>

      {/* Controls Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1 p-1 rounded-lg bg-slate-200/70 dark:bg-slate-800">
          <button
            type="button"
            onClick={() => setSubTab('items')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
              subTab === 'items'
                ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                : 'text-slate-600 dark:text-slate-400'
            }`}
          >
            Catalog & Stock ({products.length})
          </button>
          <button
            type="button"
            onClick={() => setSubTab('logs')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
              subTab === 'logs'
                ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                : 'text-slate-600 dark:text-slate-400'
            }`}
          >
            Stock Movement Log ({stockLogs.length})
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => exportInventoryCSV(store, products)}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3.5 py-2 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Export Inventory CSV</span>
          </button>
          <button
            type="button"
            onClick={openCreateModal}
            className="inline-flex items-center gap-2 rounded-lg brand-bg px-4 py-2 text-xs font-semibold text-white whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>Add {isRetail ? 'Product' : 'Menu Item'}</span>
          </button>
        </div>
      </div>

      {subTab === 'items' ? (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
          {isRetail && duplicateBarcodesMap.size > 0 && (
            <div className="mx-4 mt-4 rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-3.5 py-2.5 flex items-start gap-2.5 text-xs text-amber-900 dark:text-amber-200">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
              <div className="space-y-0.5">
                <div className="font-semibold">
                  Duplicate Barcodes Detected ({duplicateBarcodesMap.size})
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

          <div className="flex flex-wrap items-center justify-between gap-3 p-4 border-b border-slate-200 dark:border-slate-800">
            <div className="relative flex-1 min-w-[220px] max-w-md">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={isRetail ? 'Filter by name, variant, SKU, or barcode...' : 'Filter by dish or category...'}
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 pl-9 pr-3 py-2 text-xs text-slate-900 dark:text-slate-100"
              />
            </div>

            <div className="flex items-center gap-1 p-1 rounded-lg bg-slate-100 dark:bg-slate-800">
              {(
                [
                  { id: 'all', label: 'All' },
                  { id: 'low', label: 'Low Stock' },
                  { id: 'out', label: 'Out of Stock' },
                ] as const
              ).map((f) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => setStockFilter(f.id)}
                  className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                    stockFilter === f.id
                      ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-slate-100 shadow-xs'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400 bg-slate-50/80 dark:bg-slate-950/40">
                  <th className="py-3 px-4">Item</th>
                  <th className="py-3 px-4">Category</th>
                  {isRetail && <th className="py-3 px-4">Barcode</th>}
                  <th className="py-3 px-4 text-right">Cost</th>
                  <th className="py-3 px-4 text-right">Price</th>
                  <th className="py-3 px-4 text-right">Stock</th>
                  <th className="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-sm">
                {filteredProducts.length === 0 ? (
                  <tr>
                    <td
                      colSpan={isRetail ? 7 : 6}
                      className="py-10 text-center text-sm text-slate-500 dark:text-slate-400"
                    >
                      No inventory items found.
                    </td>
                  </tr>
                ) : (
                  filteredProducts.map((p) => {
                    const tracked = isProductStockTracked(p);
                    const varLow =
                      tracked &&
                      isRetail &&
                      hasVariantStockTracking(p) &&
                      p.variants!.some(
                        (v) => typeof v.stock === 'number' && v.stock <= (v.minStock ?? 0)
                      );
                    const isOut = tracked && p.stock <= 0;
                    const isLow = tracked && p.stock > 0 && (p.stock <= p.minStock || varLow);
                    const hasVariants = Array.isArray(p.variants) && p.variants.length > 0;
                    const parentDupe =
                      isRetail &&
                      p.barcode.trim() &&
                      duplicateBarcodesMap.has(p.barcode.trim().toLowerCase());
                    return (
                      <tr
                        key={p.id}
                        className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors"
                      >
                        <td className="py-3 px-4">
                          <div className="font-medium text-slate-900 dark:text-slate-100">
                            {p.name}
                          </div>
                          <div className="text-xs text-slate-500 dark:text-slate-400">
                            {p.sku || 'No SKU'} · {p.active ? 'Active' : 'Hidden'}
                            {hasVariants ? ` · ${p.variants!.length} variants` : ''}
                          </div>
                          {hasVariants && (
                            <div className="mt-1 flex flex-wrap gap-1">
                              {p.variants!.map((v) => {
                                const vStock =
                                  typeof v.stock === 'number' && Number.isFinite(v.stock)
                                    ? v.stock
                                    : null;
                                const vOut = isRetail && vStock !== null && vStock <= 0;
                                const vDupe =
                                  isRetail &&
                                  (v.barcode || '').trim() &&
                                  duplicateBarcodesMap.has((v.barcode || '').trim().toLowerCase());
                                return (
                                  <span
                                    key={v.id}
                                    title={[v.sku ? `SKU: ${v.sku}` : '', v.barcode ? `Barcode: ${v.barcode}` : '']
                                      .filter(Boolean)
                                      .join(' · ')}
                                    className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] font-mono ${
                                      vOut
                                        ? 'border-red-200 dark:border-red-900/60 bg-red-50/70 dark:bg-red-950/30 text-red-700 dark:text-red-300'
                                        : vDupe
                                        ? 'border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-200'
                                        : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-300'
                                    }`}
                                  >
                                    <span>
                                      {v.name}: {formatMoney(v.price, store.currency)}
                                    </span>
                                    {isRetail && vStock !== null && (
                                      <span className="opacity-75">· {vStock}</span>
                                    )}
                                  </span>
                                );
                              })}
                            </div>
                          )}
                        </td>
                        <td className="py-3 px-4 text-xs text-slate-600 dark:text-slate-300">
                          {p.category}
                        </td>
                        {isRetail && (
                          <td className="py-3 px-4 font-mono text-xs text-slate-600 dark:text-slate-300">
                            <div>{p.barcode || '—'}</div>
                            {parentDupe && (
                              <div className="text-[10px] text-amber-600 dark:text-amber-400 font-semibold">
                                Duplicate barcode
                              </div>
                            )}
                          </td>
                        )}
                        <td className="py-3 px-4 text-right font-mono text-xs tabular-nums text-slate-600 dark:text-slate-400">
                          {p.costPrice > 0 ? formatMoney(p.costPrice, store.currency) : '—'}
                        </td>
                        <td className="py-3 px-4 text-right font-mono text-xs font-semibold tabular-nums text-slate-900 dark:text-slate-100">
                          {hasVariants ? (
                            <span>From {formatMoney(p.sellingPrice, store.currency)}</span>
                          ) : (
                            formatMoney(p.sellingPrice, store.currency)
                          )}
                        </td>
                        <td className="py-3 px-4 text-right font-mono text-xs tabular-nums">
                          {!tracked ? (
                            <>
                              <span className="inline-flex items-center rounded-md bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                                Unlimited
                              </span>
                              <div className="text-[11px] text-slate-400 mt-0.5">
                                Made-to-order · {p.unit}
                              </div>
                            </>
                          ) : (
                            <>
                              <span
                                className={
                                  isOut
                                    ? 'text-red-600 dark:text-red-400 font-semibold'
                                    : isLow
                                    ? 'text-amber-600 dark:text-amber-400 font-semibold'
                                    : 'text-slate-900 dark:text-slate-100'
                                }
                              >
                                {p.stock} {p.unit}
                              </span>
                              <div className="text-[11px] text-slate-400">
                                {isOut ? 'Out of stock' : isLow ? 'Low stock' : `Min ${p.minStock}`}
                              </div>
                            </>
                          )}
                        </td>
                        <td className="py-3 px-4 text-right">
                          <div className="inline-flex items-center gap-1">
                            {tracked && (
                              <button
                                type="button"
                                onClick={() => {
                                  setAdjustingProduct(p);
                                  setAdjustVariantId(
                                    isRetail && hasVariantStockTracking(p)
                                      ? p.variants![0]?.id || ''
                                      : ''
                                  );
                                  setAdjustReason('restock');
                                  setAdjustQty('10');
                                  setAdjustNote('');
                                }}
                                className="rounded-lg px-2.5 py-1.5 text-xs font-medium border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 whitespace-nowrap cursor-pointer"
                                title="Adjust Stock"
                              >
                                <ArrowUpDown className="w-3.5 h-3.5 inline mr-1" />
                                Stock
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => openEditModal(p)}
                              className="rounded-lg p-2 text-slate-500 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                              aria-label={`Edit ${p.name}`}
                            >
                              <Edit3 className="w-4 h-4" />
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleDeleteProduct(p)}
                              className="rounded-lg p-2 text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 cursor-pointer"
                              aria-label={`Delete ${p.name}`}
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 dark:border-slate-800 text-xs font-medium text-slate-500 dark:text-slate-400 bg-slate-50/80 dark:bg-slate-950/40">
                  <th className="py-3 px-4">Timestamp</th>
                  <th className="py-3 px-4">Item</th>
                  <th className="py-3 px-4">Reason</th>
                  <th className="py-3 px-4 text-right">Change</th>
                  <th className="py-3 px-4 text-right">New Stock</th>
                  <th className="py-3 px-4">Note</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                {stockLogs.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-10 text-center text-slate-500 dark:text-slate-400">
                      No stock movement records yet.
                    </td>
                  </tr>
                ) : (
                  stockLogs.slice(0, 80).map((log) => (
                    <tr key={log.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                      <td className="py-2.5 px-4 font-mono text-slate-500 dark:text-slate-400 whitespace-nowrap">
                        {formatDateTime(log.createdAt)}
                      </td>
                      <td className="py-2.5 px-4 font-medium text-slate-900 dark:text-slate-100">
                        <span>{log.productName}</span>
                        {log.variantName && (
                          <span className="ml-1.5 inline-flex items-center rounded bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5 text-[10px] font-mono text-slate-700 dark:text-slate-300">
                            {log.variantName}
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-4 capitalize text-slate-600 dark:text-slate-300">
                        {log.reason.replace('_', ' ')}
                      </td>
                      <td
                        className={`py-2.5 px-4 text-right font-mono font-semibold tabular-nums ${
                          log.change >= 0
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : 'text-red-600 dark:text-red-400'
                        }`}
                      >
                        {log.change > 0 ? `+${log.change}` : log.change}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-900 dark:text-slate-100">
                        {log.newStock}
                      </td>
                      <td className="py-2.5 px-4 text-slate-500 dark:text-slate-400">{log.note}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Add / Edit Product Modal */}
      {formOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 p-4 overflow-y-auto"
          role="dialog"
          aria-modal="true"
        >
          <div
            className={`w-full ${
              isRetail ? 'max-w-2xl' : 'max-w-lg'
            } rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 shadow-2xl my-auto`}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-lg font-bold font-display text-slate-900 dark:text-slate-100">
                {editingProduct
                  ? `Edit ${isRetail ? 'Product' : 'Menu Item'}`
                  : `Add ${isRetail ? 'Product' : 'Menu Item'}`}
              </h3>
              <button
                type="button"
                onClick={() => setFormOpen(false)}
                className="rounded-lg p-2 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSaveProduct} className="mt-4 space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div className="sm:col-span-2">
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    {isRetail ? 'Product Name' : 'Dish / Item Name'}
                  </label>
                  <input
                    type="text"
                    required
                    maxLength={BLUEPRINT_LIMITS.PRODUCT_NAME_MAX}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                  />
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                      Category
                    </label>
                    {existingCategories.length > 0 && isAddingNewCategory && (
                      <button
                        type="button"
                        onClick={() => {
                          setIsAddingNewCategory(false);
                          setCategory(existingCategories[0]);
                        }}
                        className="text-[11px] font-medium brand-text hover:underline cursor-pointer"
                      >
                        Select existing
                      </button>
                    )}
                  </div>

                  {existingCategories.length > 0 && !isAddingNewCategory ? (
                    <select
                      required
                      value={category}
                      onChange={(e) => {
                        if (e.target.value === '__new__') {
                          setIsAddingNewCategory(true);
                          setCategory('');
                        } else {
                          setCategory(e.target.value);
                        }
                      }}
                      className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                    >
                      {existingCategories.map((cat) => (
                        <option key={cat} value={cat}>
                          {cat}
                        </option>
                      ))}
                      <option value="__new__">+ Add New Category...</option>
                    </select>
                  ) : (
                    <input
                      type="text"
                      required
                      autoFocus={isAddingNewCategory && existingCategories.length > 0}
                      maxLength={BLUEPRINT_LIMITS.CATEGORY_MAX}
                      value={category}
                      onChange={(e) => setCategory(e.target.value)}
                      placeholder={isRetail ? 'e.g. Groceries, Apparel' : 'e.g. BBQ, Burgers, Drinks'}
                      className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                    />
                  )}
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    SKU / Code
                  </label>
                  <input
                    type="text"
                    maxLength={BLUEPRINT_LIMITS.SKU_MAX}
                    value={sku}
                    onChange={(e) => setSku(e.target.value)}
                    placeholder="e.g. ITEM-104"
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm font-mono text-slate-900 dark:text-slate-100"
                  />
                </div>

                {/* Barcode Generator: STRICTLY Retail Shops Only — Hidden for Restaurants */}
                {isRetail && (
                  <div className="sm:col-span-2 space-y-2">
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                      Product Barcode (EAN-13 / Code128)
                    </label>
                    <div className="flex gap-2">
                      <div className="relative flex-1">
                        <Barcode className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                        <input
                          type="text"
                          maxLength={BLUEPRINT_LIMITS.BARCODE_MAX}
                          value={barcode}
                          onChange={(e) => setBarcode(e.target.value)}
                          placeholder="Scan or generate barcode"
                          className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 pl-9 pr-3 py-2 text-sm font-mono text-slate-900 dark:text-slate-100"
                        />
                      </div>
                      <button
                        type="button"
                        onClick={() => setBarcode(generateEAN13Barcode())}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-3 py-2 text-xs font-semibold text-slate-800 dark:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-700 whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        <span>Generate</span>
                      </button>
                    </div>
                    {barcode.trim() && (
                      <div className="space-y-1.5">
                        <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white p-2.5 flex justify-center">
                          <BarcodeSvg value={barcode} height={38} width={1.45} fontSize={11} />
                        </div>
                        {draftDuplicateBarcodes.has(barcode.trim().toLowerCase()) && (
                          <div className="text-[11px] font-medium text-amber-700 dark:text-amber-400 flex items-center gap-1">
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                            <span>
                              This parent barcode is already assigned to another item or variant in this store.
                            </span>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    Cost Price ({store.currency}) <span className="text-slate-400 font-normal">· Optional</span>
                  </label>
                  <input
                    type="number"
                    min="0"
                    step="any"
                    value={costPrice}
                    onChange={(e) => setCostPrice(e.target.value)}
                    placeholder="Optional"
                    className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm font-mono tabular-nums text-slate-900 dark:text-slate-100"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                    {variants.length > 0
                      ? `Starting Price (${store.currency})`
                      : `Selling Price (${store.currency})`}
                  </label>
                  {variants.length > 0 ? (
                    <div className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950/60 px-3 py-2 text-sm font-mono tabular-nums text-slate-600 dark:text-slate-300">
                      {(() => {
                        const nums = variants.map((v) => Number(v.price)).filter((n) => Number.isFinite(n) && n >= 0);
                        return nums.length > 0
                          ? `Auto: ${formatMoney(Math.min(...nums), store.currency)}`
                          : 'Set variant prices below';
                      })()}
                    </div>
                  ) : (
                    <input
                      type="number"
                      required
                      min="0"
                      step="any"
                      value={sellingPrice}
                      onChange={(e) => setSellingPrice(e.target.value)}
                      className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm font-mono tabular-nums text-slate-900 dark:text-slate-100"
                    />
                  )}
                </div>

                <div className="sm:col-span-2 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 p-3 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                        {isRetail
                          ? `Variants: Size / Color / Pack (${variants.length}/${BLUEPRINT_LIMITS.VARIANTS_MAX})`
                          : 'Sizes / Portions (Optional)'}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400">
                        {isRetail
                          ? 'Per-variant SKU, barcode, price, cost, and stock — parent stock sums automatically'
                          : 'Add Half / Full or Small / Medium / Large pricing'}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {variants.length === 0 && !isRetail && (
                        <>
                          <button
                            type="button"
                            onClick={() => applyVariantPreset(['Half', 'Full'])}
                            className="rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                          >
                            + Half / Full
                          </button>
                          <button
                            type="button"
                            onClick={() => applyVariantPreset(['Small', 'Medium', 'Large'])}
                            className="rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                          >
                            + S / M / L
                          </button>
                        </>
                      )}
                      {variants.length === 0 && isRetail && (
                        <>
                          <button
                            type="button"
                            onClick={() => applyVariantPreset(['S', 'M', 'L', 'XL'])}
                            className="rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                          >
                            + S / M / L / XL
                          </button>
                          <button
                            type="button"
                            onClick={() => applyVariantPreset(['250g', '500g', '1kg'])}
                            className="rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                          >
                            + 250g / 500g / 1kg
                          </button>
                          <button
                            type="button"
                            onClick={() => applyVariantPreset(['Red', 'Blue', 'Black'])}
                            className="rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-[11px] font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                          >
                            + Red / Blue / Black
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        disabled={variants.length >= BLUEPRINT_LIMITS.VARIANTS_MAX}
                        onClick={addCustomVariant}
                        className="inline-flex items-center gap-1 rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-2.5 py-1 text-[11px] font-semibold brand-text hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 cursor-pointer"
                      >
                        <Plus className="w-3 h-3" />
                        <span>{isRetail ? 'Add Variant' : 'Add Size'}</span>
                      </button>
                    </div>
                  </div>

                  {variants.length > 0 && !isRetail && (
                    <div className="space-y-2">
                      {variants.map((v, idx) => (
                        <div key={v.id} className="grid grid-cols-12 gap-2 items-center">
                          <input
                            type="text"
                            required
                            maxLength={BLUEPRINT_LIMITS.VARIANT_NAME_MAX}
                            value={v.name}
                            onChange={(e) =>
                              setVariants((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, name: e.target.value } : item
                                )
                              )
                            }
                            placeholder="Size (e.g. Half)"
                            className="col-span-5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs text-slate-900 dark:text-slate-100"
                          />
                          <input
                            type="number"
                            required
                            min="0"
                            step="any"
                            value={v.price}
                            onChange={(e) =>
                              setVariants((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, price: e.target.value } : item
                                )
                              )
                            }
                            placeholder={`Price (${store.currency})`}
                            className="col-span-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
                          />
                          <input
                            type="number"
                            min="0"
                            step="any"
                            value={v.costPrice}
                            onChange={(e) =>
                              setVariants((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, costPrice: e.target.value } : item
                                )
                              )
                            }
                            placeholder="Cost (opt)"
                            className="col-span-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-2.5 py-1.5 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
                          />
                          <button
                            type="button"
                            onClick={() =>
                              setVariants((prev) => prev.filter((_, i) => i !== idx))
                            }
                            className="col-span-1 flex items-center justify-center rounded-lg p-1.5 text-slate-400 hover:text-red-600 dark:hover:text-red-400 cursor-pointer"
                            aria-label={`Remove size ${v.name || idx + 1}`}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  {variants.length > 0 && isRetail && (
                    <div className="space-y-2.5">
                      {variants.map((v, idx) => {
                        const vBarDupe =
                          v.barcode.trim() &&
                          draftDuplicateBarcodes.has(v.barcode.trim().toLowerCase());
                        return (
                          <div
                            key={v.id}
                            className="rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-2.5 space-y-2"
                          >
                            <div className="grid grid-cols-12 gap-2 items-center">
                              <div className="col-span-4">
                                <label className="block text-[10px] font-medium text-slate-500 dark:text-slate-400 mb-0.5">
                                  Variant Name *
                                </label>
                                <input
                                  type="text"
                                  required
                                  maxLength={BLUEPRINT_LIMITS.VARIANT_NAME_MAX}
                                  value={v.name}
                                  onChange={(e) =>
                                    setVariants((prev) =>
                                      prev.map((item, i) =>
                                        i === idx ? { ...item, name: e.target.value } : item
                                      )
                                    )
                                  }
                                  placeholder="e.g. Medium / Black"
                                  className="w-full rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2 py-1 text-xs text-slate-900 dark:text-slate-100"
                                />
                              </div>
                              <div className="col-span-3">
                                <label className="block text-[10px] font-medium text-slate-500 dark:text-slate-400 mb-0.5">
                                  Variant SKU
                                </label>
                                <input
                                  type="text"
                                  maxLength={BLUEPRINT_LIMITS.SKU_MAX}
                                  value={v.sku}
                                  onChange={(e) =>
                                    setVariants((prev) =>
                                      prev.map((item, i) =>
                                        i === idx ? { ...item, sku: e.target.value } : item
                                      )
                                    )
                                  }
                                  placeholder="Optional SKU"
                                  className="w-full rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2 py-1 text-xs font-mono text-slate-900 dark:text-slate-100"
                                />
                              </div>
                              <div className="col-span-4">
                                <label className="block text-[10px] font-medium text-slate-500 dark:text-slate-400 mb-0.5">
                                  Variant Barcode
                                </label>
                                <div className="flex gap-1">
                                  <input
                                    type="text"
                                    maxLength={BLUEPRINT_LIMITS.BARCODE_MAX}
                                    value={v.barcode}
                                    onChange={(e) =>
                                      setVariants((prev) =>
                                        prev.map((item, i) =>
                                          i === idx ? { ...item, barcode: e.target.value } : item
                                        )
                                      )
                                    }
                                    placeholder="EAN-13 / Scan"
                                    className={`w-full rounded border px-2 py-1 text-xs font-mono text-slate-900 dark:text-slate-100 ${
                                      vBarDupe
                                        ? 'border-amber-400 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/30'
                                        : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950'
                                    }`}
                                  />
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setVariants((prev) =>
                                        prev.map((item, i) =>
                                          i === idx
                                            ? { ...item, barcode: generateEAN13Barcode() }
                                            : item
                                        )
                                      )
                                    }
                                    title="Generate EAN-13 barcode"
                                    className="rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-1.5 py-1 text-slate-600 dark:text-slate-300 hover:bg-slate-100 cursor-pointer shrink-0"
                                  >
                                    <RefreshCw className="w-3 h-3" />
                                  </button>
                                </div>
                              </div>
                              <div className="col-span-1 flex justify-end pt-4">
                                <button
                                  type="button"
                                  onClick={() =>
                                    setVariants((prev) => prev.filter((_, i) => i !== idx))
                                  }
                                  className="rounded p-1 text-slate-400 hover:text-red-600 dark:hover:text-red-400 cursor-pointer"
                                  aria-label={`Remove variant ${v.name || idx + 1}`}
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </div>

                            <div className="grid grid-cols-4 gap-2">
                              <div>
                                <label className="block text-[10px] font-medium text-slate-500 dark:text-slate-400 mb-0.5">
                                  Sell Price ({store.currency}) *
                                </label>
                                <input
                                  type="number"
                                  required
                                  min="0"
                                  step="any"
                                  value={v.price}
                                  onChange={(e) =>
                                    setVariants((prev) =>
                                      prev.map((item, i) =>
                                        i === idx ? { ...item, price: e.target.value } : item
                                      )
                                    )
                                  }
                                  className="w-full rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2 py-1 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
                                />
                              </div>
                              <div>
                                <label className="block text-[10px] font-medium text-slate-500 dark:text-slate-400 mb-0.5">
                                  Cost Price
                                </label>
                                <input
                                  type="number"
                                  min="0"
                                  step="any"
                                  value={v.costPrice}
                                  onChange={(e) =>
                                    setVariants((prev) =>
                                      prev.map((item, i) =>
                                        i === idx ? { ...item, costPrice: e.target.value } : item
                                      )
                                    )
                                  }
                                  placeholder="Opt"
                                  className="w-full rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2 py-1 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
                                />
                              </div>
                              <div>
                                <label className="block text-[10px] font-medium text-slate-500 dark:text-slate-400 mb-0.5">
                                  Stock *
                                </label>
                                <input
                                  type="number"
                                  required
                                  min="0"
                                  step="any"
                                  value={v.stock}
                                  onChange={(e) =>
                                    setVariants((prev) =>
                                      prev.map((item, i) =>
                                        i === idx ? { ...item, stock: e.target.value } : item
                                      )
                                    )
                                  }
                                  className="w-full rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2 py-1 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
                                />
                              </div>
                              <div>
                                <label className="block text-[10px] font-medium text-slate-500 dark:text-slate-400 mb-0.5">
                                  Min Stock
                                </label>
                                <input
                                  type="number"
                                  min="0"
                                  step="any"
                                  value={v.minStock}
                                  onChange={(e) =>
                                    setVariants((prev) =>
                                      prev.map((item, i) =>
                                        i === idx ? { ...item, minStock: e.target.value } : item
                                      )
                                    )
                                  }
                                  className="w-full rounded border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 px-2 py-1 text-xs font-mono tabular-nums text-slate-900 dark:text-slate-100"
                                />
                              </div>
                            </div>

                            {vBarDupe && (
                              <div className="text-[11px] font-medium text-amber-700 dark:text-amber-400 flex items-center gap-1">
                                <AlertTriangle className="w-3 h-3 shrink-0" />
                                <span>Duplicate barcode across store catalog — click generate for a unique EAN-13.</span>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {!isRetail && (
                  <div className="sm:col-span-2 space-y-1.5">
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                      Availability &amp; Stock Mode
                    </label>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => setTrackStock(false)}
                        className={`rounded-lg border px-3 py-2 text-left transition-colors cursor-pointer ${
                          !trackStock
                            ? 'brand-border brand-soft-bg'
                            : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950'
                        }`}
                      >
                        <div
                          className={`text-xs font-semibold ${
                            !trackStock ? 'brand-text' : 'text-slate-800 dark:text-slate-100'
                          }`}
                        >
                          Made-to-Order (Unlimited)
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400">
                          Freshly cooked dishes — never blocked
                        </div>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setTrackStock(true);
                          if (stock === '0' && !editingProduct) setStock('20');
                          if (minStock === '0' && !editingProduct) setMinStock('5');
                        }}
                        className={`rounded-lg border px-3 py-2 text-left transition-colors cursor-pointer ${
                          trackStock
                            ? 'brand-border brand-soft-bg'
                            : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950'
                        }`}
                      >
                        <div
                          className={`text-xs font-semibold ${
                            trackStock ? 'brand-text' : 'text-slate-800 dark:text-slate-100'
                          }`}
                        >
                          Track Stock Count
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-slate-400">
                          Drinks, bottled water &amp; packed items
                        </div>
                      </button>
                    </div>
                  </div>
                )}

                {(isRetail || trackStock) && (
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      {isRetail && variants.length > 0
                        ? 'Total Stock (Sum of Variants)'
                        : 'Opening / Current Stock'}
                    </label>
                    {isRetail && variants.length > 0 ? (
                      <div className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950/60 px-3 py-2 text-sm font-mono tabular-nums text-slate-600 dark:text-slate-300">
                        Auto:{' '}
                        {variants
                          .reduce(
                            (acc, v) =>
                              acc + (Number.isFinite(Number(v.stock)) && Number(v.stock) > 0 ? Number(v.stock) : 0),
                            0
                          )
                          .toFixed(0)}{' '}
                        {unit}
                      </div>
                    ) : (
                      <input
                        type="number"
                        required
                        min="0"
                        step="any"
                        value={stock}
                        onChange={(e) => setStock(e.target.value)}
                        className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm font-mono tabular-nums text-slate-900 dark:text-slate-100"
                      />
                    )}
                  </div>
                )}

                <div className={isRetail || trackStock ? 'grid grid-cols-2 gap-2' : 'sm:col-span-2'}>
                  {(isRetail || trackStock) && (
                    <div>
                      <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                        Low Alert
                      </label>
                      {isRetail && variants.length > 0 ? (
                        <div className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950/60 px-3 py-2 text-sm font-mono tabular-nums text-slate-600 dark:text-slate-300">
                          Auto:{' '}
                          {variants
                            .reduce(
                              (acc, v) =>
                                acc +
                                (Number.isFinite(Number(v.minStock)) && Number(v.minStock) > 0
                                  ? Number(v.minStock)
                                  : 0),
                              0
                            )
                            .toFixed(0)}
                        </div>
                      ) : (
                        <input
                          type="number"
                          required
                          min="0"
                          step="any"
                          value={minStock}
                          onChange={(e) => setMinStock(e.target.value)}
                          className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm font-mono tabular-nums text-slate-900 dark:text-slate-100"
                        />
                      )}
                    </div>
                  )}
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Unit
                    </label>
                    <input
                      type="text"
                      required
                      maxLength={BLUEPRINT_LIMITS.UNIT_MAX}
                      value={unit}
                      onChange={(e) => setUnit(e.target.value)}
                      placeholder={isRetail ? 'pcs' : 'plate'}
                      className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                    />
                  </div>
                </div>
              </div>

              <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={active}
                  onChange={(e) => setActive(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-300"
                />
                <span>Available for sale on POS Billing terminal</span>
              </label>

              {formError && (
                <div className="rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 px-3 py-2 text-xs text-red-700 dark:text-red-300">
                  {formError}
                </div>
              )}

              <div className="flex justify-end gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={() => setFormOpen(false)}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 px-4 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="rounded-lg brand-bg px-5 py-2 text-xs font-semibold text-white disabled:opacity-60 cursor-pointer"
                >
                  {saving ? 'Saving...' : editingProduct ? 'Save Changes' : 'Add Item'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Stock Adjustment Modal */}
      {adjustingProduct && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/65 p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-md rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 shadow-2xl">
            <div className="flex items-start justify-between">
              <div>
                <h3 className="text-base font-bold font-display text-slate-900 dark:text-slate-100">
                  Adjust Stock · {adjustingProduct.name}
                </h3>
                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400 font-mono">
                  Total stock: {adjustingProduct.stock} {adjustingProduct.unit}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setAdjustingProduct(null)}
                className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleAdjustStock} className="mt-4 space-y-4">
              {isRetail &&
                adjustingProduct.variants &&
                adjustingProduct.variants.length > 0 &&
                hasVariantStockTracking(adjustingProduct) && (
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                      Select Variant *
                    </label>
                    <select
                      value={adjustVariantId}
                      onChange={(e) => setAdjustVariantId(e.target.value)}
                      className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs font-mono text-slate-900 dark:text-slate-100"
                    >
                      {adjustingProduct.variants.map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.name} (Stock: {v.stock ?? 0} {adjustingProduct.unit})
                        </option>
                      ))}
                    </select>
                  </div>
                )}

              <div className="grid grid-cols-3 gap-1.5">
                {(
                  [
                    { id: 'restock', label: 'Restock (+)' },
                    { id: 'damage', label: 'Damage (-)' },
                    { id: 'adjustment', label: 'Set Exact' },
                  ] as const
                ).map((r) => (
                  <button
                    key={r.id}
                    type="button"
                    onClick={() => setAdjustReason(r.id)}
                    className={`rounded-lg border py-2 px-2 text-xs font-medium cursor-pointer ${
                      adjustReason === r.id
                        ? 'brand-border brand-soft-bg brand-text'
                        : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'
                    }`}
                  >
                    {r.label}
                  </button>
                ))}
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  {adjustReason === 'adjustment' ? 'New Exact Stock Quantity' : 'Quantity'}
                </label>
                <input
                  type="number"
                  required
                  min={adjustReason === 'adjustment' ? '0' : '0.01'}
                  step="any"
                  value={adjustQty}
                  onChange={(e) => setAdjustQty(e.target.value)}
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm font-mono tabular-nums text-slate-900 dark:text-slate-100"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
                  Audit Note (optional)
                </label>
                <input
                  type="text"
                  maxLength={BLUEPRINT_LIMITS.STOCK_NOTE_MAX}
                  value={adjustNote}
                  onChange={(e) => setAdjustNote(e.target.value)}
                  placeholder="Supplier delivery #42, damaged pack, etc."
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-slate-100"
                />
              </div>

              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setAdjustingProduct(null)}
                  className="rounded-lg border border-slate-200 dark:border-slate-700 px-4 py-2 text-xs font-medium text-slate-700 dark:text-slate-300 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={adjustSaving}
                  className="rounded-lg brand-bg px-4 py-2 text-xs font-semibold text-white disabled:opacity-60 cursor-pointer"
                >
                  {adjustSaving ? 'Updating...' : 'Apply Stock Update'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
