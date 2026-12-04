'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import Image from 'next/image';
import toast from 'react-hot-toast';
import { useTranslations } from 'next-intl';
import Price from '@/components/Price';
import {
  applyBulkPriceAdjustment,
  HierarchicalCategoryOption,
  previewBulkPriceAdjustment,
  PreviewSampleRow,
  PriceManagerProductOption,
  searchProductsForPriceManager,
  undoLastBulkPriceAdjustment,
} from '@/actions/priceManager';
import {
  BulkPriceAdjustmentInput,
  BulkPriceHistoryEntry,
  BulkPriceScope,
  PriceAdjustmentMode,
  PriceDirection,
  PriceRoundingMode,
  PriceTargetField,
} from '@/lib/priceAdjustment';

interface LastSnapshotMeta {
  batchId: string;
  createdAt: string;
  summary: string;
  count: number;
}

interface PreviewResultState {
  totalAffected: number;
  variableCount: number;
  avgOldPrice: number;
  estimatedAvgNewPrice: number;
  sampleFloorHits: number;
  sampleRows: PreviewSampleRow[];
}

interface PriceManagerClientProps {
  totalShopProducts: number;
  categories: HierarchicalCategoryOption[];
  initialScope: BulkPriceScope;
  initialPreselectedProducts: PriceManagerProductOption[];
  initialHistory: BulkPriceHistoryEntry[];
  initialLastSnapshotMeta: LastSnapshotMeta | null;
}

export default function PriceManagerClient({
  totalShopProducts,
  categories,
  initialScope,
  initialPreselectedProducts,
  initialHistory,
  initialLastSnapshotMeta,
}: PriceManagerClientProps) {
  const t = useTranslations('AdminPriceManager');
  const router = useRouter();

  // Scope states
  const [scope, setScope] = useState<BulkPriceScope>(initialScope);
  const [selectedCategoryIds, setSelectedCategoryIds] = useState<string[]>([]);
  const [includeSubcategories, setIncludeSubcategories] = useState(true);
  const [categoryFilterText, setCategoryFilterText] = useState('');

  const [selectedProductsMap, setSelectedProductsMap] = useState<
    Record<string, PriceManagerProductOption>
  >(() => {
    const map: Record<string, PriceManagerProductOption> = {};
    for (const p of initialPreselectedProducts) {
      map[p.id] = p;
    }
    return map;
  });

  // Product picker search + pagination
  const [productQuery, setProductQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [pickerCategoryId, setPickerCategoryId] = useState('');
  const [pickerPage, setPickerPage] = useState(1);
  const [pickerLoading, setPickerLoading] = useState(false);
  const [pickerResult, setPickerResult] = useState<{
    products: PriceManagerProductOption[];
    total: number;
    page: number;
    totalPages: number;
  }>({
    products: [],
    total: 0,
    page: 1,
    totalPages: 1,
  });

  // Price adjustment configuration
  const [direction, setDirection] = useState<PriceDirection>('INCREASE');
  const [mode, setMode] = useState<PriceAdjustmentMode>('PERCENTAGE');
  const [valueInput, setValueInput] = useState<string>('10');
  const [priceTarget, setPriceTarget] = useState<PriceTargetField>('PRICE_ONLY');
  const [rounding, setRounding] = useState<PriceRoundingMode>('TWO_DECIMALS');
  const [includeVariations, setIncludeVariations] = useState(true);

  // Preview, apply, undo & history states
  const [preview, setPreview] = useState<PreviewResultState | null>(null);
  const [isPreviewLoading, setIsPreviewLoading] = useState(false);
  const [isApplying, setIsApplying] = useState(false);
  const [showConfirmModal, setShowConfirmModal] = useState(false);

  const [lastSnapshotMeta, setLastSnapshotMeta] = useState<LastSnapshotMeta | null>(
    initialLastSnapshotMeta
  );
  const [isUndoing, setIsUndoing] = useState(false);
  const [confirmUndo, setConfirmUndo] = useState(false);

  const [history, setHistory] = useState<BulkPriceHistoryEntry[]>(initialHistory);
  const [successBanner, setSuccessBanner] = useState<string | null>(null);

  const searchRequestSeq = useRef(0);

  // Debounce product search
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedQuery(productQuery);
      setPickerPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [productQuery]);

  // Fetch products when PRODUCTS scope is active
  useEffect(() => {
    if (scope !== 'PRODUCTS') return;

    const seq = ++searchRequestSeq.current;
    setPickerLoading(true);
    searchProductsForPriceManager({
      query: debouncedQuery,
      categoryId: pickerCategoryId || undefined,
      page: pickerPage,
      pageSize: 20,
    })
      .then((res) => {
        if (seq !== searchRequestSeq.current) return;
        setPickerResult(res);
      })
      .catch(() => {
        if (seq !== searchRequestSeq.current) return;
        toast.error(t('search_error'));
      })
      .finally(() => {
        if (seq === searchRequestSeq.current) {
          setPickerLoading(false);
        }
      });
  }, [scope, debouncedQuery, pickerCategoryId, pickerPage, t]);

  // Reset PROMO_FROM_CURRENT if direction changes to INCREASE
  useEffect(() => {
    if (direction === 'INCREASE' && priceTarget === 'PROMO_FROM_CURRENT') {
      setPriceTarget('PRICE_ONLY');
    }
  }, [direction, priceTarget]);

  const selectedProductList = useMemo(
    () => Object.values(selectedProductsMap),
    [selectedProductsMap]
  );

  const selectedProductIds = useMemo(
    () => Object.keys(selectedProductsMap),
    [selectedProductsMap]
  );

  const filteredCategories = useMemo(() => {
    const q = categoryFilterText.trim().toLowerCase();
    if (!q) return categories;
    return categories.filter((c) => c.name.toLowerCase().includes(q));
  }, [categories, categoryFilterText]);

  const invalidatePreview = () => {
    if (preview) setPreview(null);
    if (successBanner) setSuccessBanner(null);
  };

  const buildInput = (): BulkPriceAdjustmentInput | null => {
    const parsedVal = parseFloat(valueInput.replace(',', '.'));
    if (!Number.isFinite(parsedVal) || parsedVal <= 0) {
      toast.error(t('invalid_value_error'));
      return null;
    }
    if (mode === 'PERCENTAGE' && direction === 'DECREASE' && parsedVal >= 100) {
      toast.error(t('invalid_percent_decrease_error'));
      return null;
    }
    if (scope === 'CATEGORY' && selectedCategoryIds.length === 0) {
      toast.error(t('no_category_selected_error'));
      return null;
    }
    if (scope === 'PRODUCTS' && selectedProductIds.length === 0) {
      toast.error(t('no_product_selected_error'));
      return null;
    }

    return {
      scope,
      categoryIds: scope === 'CATEGORY' ? selectedCategoryIds : undefined,
      includeSubcategories,
      productIds: scope === 'PRODUCTS' ? selectedProductIds : undefined,
      direction,
      mode,
      value: parsedVal,
      priceTarget,
      rounding,
      includeVariations,
    };
  };

  const handleCalculatePreview = async () => {
    const input = buildInput();
    if (!input) return;

    setIsPreviewLoading(true);
    setSuccessBanner(null);
    try {
      const res = await previewBulkPriceAdjustment(input);
      if ('error' in res && res.error) {
        toast.error(res.error);
        setPreview(null);
      } else if ('success' in res && res.success) {
        setPreview({
          totalAffected: res.totalAffected,
          variableCount: res.variableCount,
          avgOldPrice: res.avgOldPrice,
          estimatedAvgNewPrice: res.estimatedAvgNewPrice,
          sampleFloorHits: res.sampleFloorHits,
          sampleRows: res.sampleRows,
        });
      }
    } catch {
      toast.error(t('preview_error'));
    } finally {
      setIsPreviewLoading(false);
    }
  };

  const handleConfirmApply = async () => {
    const input = buildInput();
    if (!input) return;

    setIsApplying(true);
    try {
      const res = await applyBulkPriceAdjustment(input);
      if ('error' in res && res.error) {
        toast.error(res.error);
      } else if ('success' in res && res.success) {
        setShowConfirmModal(false);
        setPreview(null);
        setLastSnapshotMeta(res.lastSnapshotMeta);
        setHistory((prev) => [res.historyEntry, ...prev].slice(0, 10));
        const msg = t('apply_success_banner', { count: res.updatedCount });
        setSuccessBanner(msg);
        toast.success(msg);

        // Refresh picker data if on PRODUCTS scope
        if (scope === 'PRODUCTS') {
          const refreshedPicker = await searchProductsForPriceManager({
            query: debouncedQuery,
            categoryId: pickerCategoryId || undefined,
            page: pickerPage,
            pageSize: 20,
          });
          setPickerResult(refreshedPicker);
          // Sync prices inside selectedProductsMap
          setSelectedProductsMap((prev) => {
            const next = { ...prev };
            for (const p of refreshedPicker.products) {
              if (next[p.id]) next[p.id] = p;
            }
            return next;
          });
        }
        router.refresh();
      }
    } catch {
      toast.error(t('apply_error'));
    } finally {
      setIsApplying(false);
    }
  };

  const handleUndo = async () => {
    setIsUndoing(true);
    try {
      const res = await undoLastBulkPriceAdjustment();
      if ('error' in res && res.error) {
        toast.error(res.error);
      } else if ('success' in res && res.success) {
        setLastSnapshotMeta(null);
        setConfirmUndo(false);
        setPreview(null);
        setHistory((prev) =>
          prev.map((entry) =>
            entry.batchId === res.batchId
              ? { ...entry, revertedAt: res.revertedAt }
              : entry
          )
        );
        const msg = t('undo_success', { count: res.restoredCount });
        setSuccessBanner(msg);
        toast.success(msg);
        if (scope === 'PRODUCTS') {
          const refreshedPicker = await searchProductsForPriceManager({
            query: debouncedQuery,
            categoryId: pickerCategoryId || undefined,
            page: pickerPage,
            pageSize: 20,
          });
          setPickerResult(refreshedPicker);
        }
        router.refresh();
      }
    } catch {
      toast.error(t('undo_error'));
    } finally {
      setIsUndoing(false);
    }
  };

  const toggleCategory = (catId: string) => {
    invalidatePreview();
    setSelectedCategoryIds((prev) =>
      prev.includes(catId) ? prev.filter((id) => id !== catId) : [...prev, catId]
    );
  };

  const togglePickerProduct = (prod: PriceManagerProductOption) => {
    invalidatePreview();
    setSelectedProductsMap((prev) => {
      const next = { ...prev };
      if (next[prod.id]) {
        delete next[prod.id];
      } else {
        next[prod.id] = prod;
      }
      return next;
    });
  };

  const togglePickerPageAll = (checked: boolean) => {
    invalidatePreview();
    setSelectedProductsMap((prev) => {
      const next = { ...prev };
      for (const p of pickerResult.products) {
        if (checked) {
          next[p.id] = p;
        } else {
          delete next[p.id];
        }
      }
      return next;
    });
  };

  const formatRuleLabel = (entry: Pick<BulkPriceHistoryEntry, 'direction' | 'mode' | 'value'>) => {
    const sign = entry.direction === 'INCREASE' ? '+' : '-';
    return entry.mode === 'PERCENTAGE'
      ? `${sign}${entry.value} %`
      : `${sign}${entry.value.toFixed(2).replace('.', ',')} €`;
  };

  const formatDate = (iso: string) => {
    try {
      return new Intl.DateTimeFormat('de-DE', {
        dateStyle: 'short',
        timeStyle: 'short',
      }).format(new Date(iso));
    } catch {
      return iso;
    }
  };

  const parsedNum = parseFloat(valueInput.replace(',', '.'));
  const validRuleLabel =
    Number.isFinite(parsedNum) && parsedNum > 0
      ? formatRuleLabel({ direction, mode, value: parsedNum })
      : '—';

  const quickPresets = mode === 'PERCENTAGE' ? [5, 10, 15, 20, 25] : [5, 10, 25, 50, 100];

  const allCurrentPageSelected =
    pickerResult.products.length > 0 &&
    pickerResult.products.every((p) => Boolean(selectedProductsMap[p.id]));

  return (
    <div className="max-w-6xl mx-auto space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between flex-wrap gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">{t('title')}</h1>
          <p className="text-sm text-gray-500 mt-1">{t('subtitle')}</p>
        </div>
        <Link
          href="/admin/products"
          className="text-sm font-medium text-gray-600 hover:text-orange-700 border border-gray-300 bg-white px-4 py-2 rounded-md transition"
        >
          ← {t('back_to_products')}
        </Link>
      </div>

      {/* Success Banner */}
      {successBanner && (
        <div className="bg-emerald-50 border border-emerald-200 text-emerald-800 px-4 py-3 rounded-lg flex items-center justify-between gap-4">
          <span className="text-sm font-medium">{successBanner}</span>
          <button
            type="button"
            onClick={() => setSuccessBanner(null)}
            className="text-xs text-emerald-700 hover:underline"
          >
            ✕
          </button>
        </div>
      )}

      {/* Undo Banner */}
      {lastSnapshotMeta && (
        <div className="bg-amber-50 border border-amber-200 rounded-lg px-5 py-4 flex items-center justify-between flex-wrap gap-4">
          <div className="space-y-0.5">
            <div className="text-sm font-semibold text-amber-900">
              {t('undo_banner_title', { count: lastSnapshotMeta.count })}
            </div>
            <div className="text-xs text-amber-800">
              {lastSnapshotMeta.summary} • {formatDate(lastSnapshotMeta.createdAt)}
            </div>
          </div>
          <div className="flex items-center gap-2">
            {!confirmUndo ? (
              <button
                type="button"
                onClick={() => setConfirmUndo(true)}
                disabled={isUndoing}
                className="px-4 py-2 text-sm font-semibold rounded-md bg-white border border-amber-400 text-amber-900 hover:bg-amber-100 transition disabled:opacity-50"
              >
                {t('undo_btn')}
              </button>
            ) : (
              <>
                <span className="text-xs font-medium text-amber-900 mr-1">
                  {t('undo_confirm_prompt')}
                </span>
                <button
                  type="button"
                  onClick={() => setConfirmUndo(false)}
                  disabled={isUndoing}
                  className="px-3 py-1.5 text-xs font-medium rounded border border-gray-300 bg-white text-gray-700 hover:bg-gray-50"
                >
                  {t('cancel')}
                </button>
                <button
                  type="button"
                  onClick={handleUndo}
                  disabled={isUndoing}
                  className="px-3 py-1.5 text-xs font-semibold rounded bg-amber-600 text-white hover:bg-amber-700 disabled:opacity-50"
                >
                  {isUndoing ? t('undoing') : t('undo_confirm_btn')}
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {/* Step 1: Scope */}
      <section className="bg-white rounded-lg shadow-sm border border-gray-100 p-6 space-y-5">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-bold text-gray-900">{t('step_1_title')}</h2>
          <span className="text-xs text-gray-500">
            {t('total_shop_count', { count: totalShopProducts })}
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {/* ALL */}
          <button
            type="button"
            onClick={() => {
              setScope('ALL');
              invalidatePreview();
            }}
            className={`text-left p-4 rounded-lg border-2 transition ${
              scope === 'ALL'
                ? 'border-orange-500 bg-orange-50/50'
                : 'border-gray-200 hover:border-gray-300 bg-white'
            }`}
          >
            <div className="flex items-center justify-between">
              <span className="font-semibold text-gray-900">{t('scope_all')}</span>
              <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-gray-100 text-gray-700">
                {totalShopProducts}
              </span>
            </div>
            <p className="text-xs text-gray-500 mt-1.5">{t('scope_all_desc')}</p>
          </button>

          {/* CATEGORY */}
          <button
            type="button"
            onClick={() => {
              setScope('CATEGORY');
              invalidatePreview();
            }}
            className={`text-left p-4 rounded-lg border-2 transition ${
              scope === 'CATEGORY'
                ? 'border-orange-500 bg-orange-50/50'
                : 'border-gray-200 hover:border-gray-300 bg-white'
            }`}
          >
            <div className="flex items-center justify-between">
              <span className="font-semibold text-gray-900">{t('scope_category')}</span>
              {selectedCategoryIds.length > 0 && (
                <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-orange-100 text-orange-800">
                  {selectedCategoryIds.length}
                </span>
              )}
            </div>
            <p className="text-xs text-gray-500 mt-1.5">{t('scope_category_desc')}</p>
          </button>

          {/* PRODUCTS */}
          <button
            type="button"
            onClick={() => {
              setScope('PRODUCTS');
              invalidatePreview();
            }}
            className={`text-left p-4 rounded-lg border-2 transition ${
              scope === 'PRODUCTS'
                ? 'border-orange-500 bg-orange-50/50'
                : 'border-gray-200 hover:border-gray-300 bg-white'
            }`}
          >
            <div className="flex items-center justify-between">
              <span className="font-semibold text-gray-900">{t('scope_products')}</span>
              {selectedProductIds.length > 0 && (
                <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-orange-100 text-orange-800">
                  {selectedProductIds.length}
                </span>
              )}
            </div>
            <p className="text-xs text-gray-500 mt-1.5">{t('scope_products_desc')}</p>
          </button>
        </div>

        {/* Scope Panel: CATEGORY */}
        {scope === 'CATEGORY' && (
          <div className="border border-gray-200 rounded-lg p-4 bg-gray-50/60 space-y-3">
            <div className="flex items-center justify-between flex-wrap gap-3">
              <input
                type="text"
                value={categoryFilterText}
                onChange={(e) => setCategoryFilterText(e.target.value)}
                placeholder={t('filter_categories_placeholder')}
                className="w-full sm:w-72 px-3 py-1.5 text-sm border border-gray-300 rounded-md bg-white focus:ring-orange-500 focus:border-orange-500"
              />
              <div className="flex items-center gap-3 text-xs">
                <button
                  type="button"
                  onClick={() => {
                    invalidatePreview();
                    setSelectedCategoryIds(categories.map((c) => c.id));
                  }}
                  className="text-orange-700 hover:underline font-medium"
                >
                  {t('select_all')}
                </button>
                <span className="text-gray-300">|</span>
                <button
                  type="button"
                  onClick={() => {
                    invalidatePreview();
                    setSelectedCategoryIds([]);
                  }}
                  className="text-gray-600 hover:underline font-medium"
                >
                  {t('select_none')}
                </button>
              </div>
            </div>

            <div className="max-h-64 overflow-y-auto border border-gray-200 rounded-md bg-white divide-y divide-gray-100">
              {filteredCategories.length === 0 ? (
                <div className="p-4 text-sm text-gray-500 text-center">
                  {t('no_categories_found')}
                </div>
              ) : (
                filteredCategories.map((cat) => (
                  <label
                    key={cat.id}
                    className="flex items-center justify-between px-3 py-2 hover:bg-orange-50/40 cursor-pointer text-sm"
                  >
                    <span className="flex items-center gap-2.5 text-gray-800">
                      <input
                        type="checkbox"
                        checked={selectedCategoryIds.includes(cat.id)}
                        onChange={() => toggleCategory(cat.id)}
                        className="rounded border-gray-300 text-orange-600 focus:ring-orange-500"
                      />
                      <span className={cat.depth === 0 ? 'font-medium' : 'text-gray-700'}>
                        {cat.displayName}
                      </span>
                    </span>
                    <span className="text-xs px-2 py-0.5 rounded bg-gray-100 text-gray-600 font-medium">
                      {cat.directCount}
                    </span>
                  </label>
                ))
              )}
            </div>

            <label className="inline-flex items-center gap-2 text-sm text-gray-700 cursor-pointer pt-1">
              <input
                type="checkbox"
                checked={includeSubcategories}
                onChange={(e) => {
                  invalidatePreview();
                  setIncludeSubcategories(e.target.checked);
                }}
                className="rounded border-gray-300 text-orange-600 focus:ring-orange-500"
              />
              <span>{t('include_subcategories')}</span>
            </label>
          </div>
        )}

        {/* Scope Panel: PRODUCTS */}
        {scope === 'PRODUCTS' && (
          <div className="border border-gray-200 rounded-lg p-4 bg-gray-50/60 space-y-4">
            {/* Selected Products Summary */}
            <div className="bg-white border border-gray-200 rounded-md p-3 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold uppercase tracking-wide text-gray-600">
                  {t('selected_products_count', { count: selectedProductList.length })}
                </span>
                {selectedProductList.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      invalidatePreview();
                      setSelectedProductsMap({});
                    }}
                    className="text-xs text-red-600 hover:underline font-medium"
                  >
                    {t('clear_selection')}
                  </button>
                )}
              </div>
              {selectedProductList.length === 0 ? (
                <p className="text-xs text-gray-500 italic">{t('no_products_selected_yet')}</p>
              ) : (
                <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto">
                  {selectedProductList.map((p) => (
                    <span
                      key={p.id}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-orange-100 text-orange-900"
                    >
                      <span className="truncate max-w-[200px]">{p.title}</span>
                      <button
                        type="button"
                        onClick={() => togglePickerProduct(p)}
                        className="text-orange-700 hover:text-orange-950 font-bold"
                        aria-label="Remove"
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>

            {/* Search & Filter Controls */}
            <div className="flex flex-col sm:flex-row gap-3">
              <input
                type="text"
                value={productQuery}
                onChange={(e) => setProductQuery(e.target.value)}
                placeholder={t('search_products_placeholder')}
                className="flex-1 px-3 py-2 text-sm border border-gray-300 rounded-md bg-white focus:ring-orange-500 focus:border-orange-500"
              />
              <select
                value={pickerCategoryId}
                onChange={(e) => {
                  setPickerCategoryId(e.target.value);
                  setPickerPage(1);
                }}
                className="sm:w-64 px-3 py-2 text-sm border border-gray-300 rounded-md bg-white focus:ring-orange-500 focus:border-orange-500"
              >
                <option value="">{t('all_categories_filter')}</option>
                {categories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.displayName}
                  </option>
                ))}
              </select>
            </div>

            {/* Paginated Products Table */}
            <div className="bg-white border border-gray-200 rounded-md overflow-hidden">
              <div className="overflow-x-auto">
                <table className="min-w-full divide-y divide-gray-200 text-sm">
                  <thead className="bg-gray-50">
                    <tr>
                      <th className="px-4 py-2.5 text-left w-10">
                        <input
                          type="checkbox"
                          checked={allCurrentPageSelected}
                          onChange={(e) => togglePickerPageAll(e.target.checked)}
                          className="rounded border-gray-300 text-orange-600 focus:ring-orange-500"
                        />
                      </th>
                      <th className="px-4 py-2.5 text-left text-xs font-medium text-gray-500 uppercase">
                        {t('col_product')}
                      </th>
                      <th className="px-4 py-2.5 text-left text-xs font-medium text-gray-500 uppercase">
                        {t('col_categories')}
                      </th>
                      <th className="px-4 py-2.5 text-right text-xs font-medium text-gray-500 uppercase">
                        {t('col_current_price')}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {pickerLoading ? (
                      <tr>
                        <td colSpan={4} className="px-4 py-8 text-center text-gray-500">
                          {t('loading_products')}
                        </td>
                      </tr>
                    ) : pickerResult.products.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="px-4 py-8 text-center text-gray-500">
                          {t('no_products_found')}
                        </td>
                      </tr>
                    ) : (
                      pickerResult.products.map((prod) => {
                        const isChecked = Boolean(selectedProductsMap[prod.id]);
                        return (
                          <tr
                            key={prod.id}
                            onClick={() => togglePickerProduct(prod)}
                            className={`cursor-pointer hover:bg-gray-50 transition ${
                              isChecked ? 'bg-orange-50/40' : ''
                            }`}
                          >
                            <td
                              className="px-4 py-2.5"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <input
                                type="checkbox"
                                checked={isChecked}
                                onChange={() => togglePickerProduct(prod)}
                                className="rounded border-gray-300 text-orange-600 focus:ring-orange-500"
                              />
                            </td>
                            <td className="px-4 py-2.5">
                              <div className="flex items-center gap-3">
                                {prod.images?.[0] ? (
                                  <Image
                                    src={prod.images[0]}
                                    alt={prod.title}
                                    width={40}
                                    height={40}
                                    className="h-9 w-9 rounded object-cover border border-gray-200 shrink-0"
                                  />
                                ) : (
                                  <div className="h-9 w-9 rounded bg-gray-100 border border-gray-200 flex items-center justify-center text-[10px] text-gray-400 shrink-0">
                                    N/A
                                  </div>
                                )}
                                <div className="min-w-0">
                                  <div className="font-medium text-gray-900 truncate max-w-xs sm:max-w-md">
                                    {prod.title}
                                  </div>
                                  {prod.type === 'VARIABLE' && (
                                    <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-blue-50 text-blue-700">
                                      Variable
                                    </span>
                                  )}
                                </div>
                              </div>
                            </td>
                            <td className="px-4 py-2.5 text-xs text-gray-500">
                              {prod.categories.map((c) => c.name).join(', ') || '—'}
                            </td>
                            <td className="px-4 py-2.5 text-right whitespace-nowrap font-medium text-gray-900">
                              <Price amount={prod.price} showTax={false} />
                              {prod.compareAtPrice && prod.compareAtPrice > prod.price && (
                                <div className="text-xs text-gray-400 line-through">
                                  <Price amount={prod.compareAtPrice} showTax={false} />
                                </div>
                              )}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>

              {/* Pagination Footer */}
              <div className="px-4 py-2.5 bg-gray-50 border-t border-gray-200 flex items-center justify-between text-xs text-gray-600">
                <span>
                  {t('picker_total_label', { total: pickerResult.total })}
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={pickerPage <= 1 || pickerLoading}
                    onClick={() => setPickerPage((p) => Math.max(1, p - 1))}
                    className="px-2.5 py-1 rounded border border-gray-300 bg-white hover:bg-gray-100 disabled:opacity-40"
                  >
                    {t('prev_page')}
                  </button>
                  <span>
                    {pickerPage} / {pickerResult.totalPages}
                  </span>
                  <button
                    type="button"
                    disabled={pickerPage >= pickerResult.totalPages || pickerLoading}
                    onClick={() =>
                      setPickerPage((p) => Math.min(pickerResult.totalPages, p + 1))
                    }
                    className="px-2.5 py-1 rounded border border-gray-300 bg-white hover:bg-gray-100 disabled:opacity-40"
                  >
                    {t('next_page')}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* Step 2: Price Rule Configuration */}
      <section className="bg-white rounded-lg shadow-sm border border-gray-100 p-6 space-y-6">
        <h2 className="text-lg font-bold text-gray-900">{t('step_2_title')}</h2>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
          {/* Direction */}
          <div className="space-y-2">
            <label className="block text-sm font-medium text-gray-700">
              {t('direction_label')}
            </label>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => {
                  setDirection('INCREASE');
                  invalidatePreview();
                }}
                className={`py-2.5 px-3 rounded-md text-sm font-semibold border transition ${
                  direction === 'INCREASE'
                    ? 'bg-emerald-600 text-white border-emerald-600 shadow-sm'
                    : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
                }`}
              >
                + {t('increase')}
              </button>
              <button
                type="button"
                onClick={() => {
                  setDirection('DECREASE');
                  invalidatePreview();
                }}
                className={`py-2.5 px-3 rounded-md text-sm font-semibold border transition ${
                  direction === 'DECREASE'
                    ? 'bg-red-600 text-white border-red-600 shadow-sm'
                    : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
                }`}
              >
                − {t('decrease')}
              </button>
            </div>
          </div>

          {/* Mode */}
          <div className="space-y-2">
            <label className="block text-sm font-medium text-gray-700">
              {t('mode_label')}
            </label>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => {
                  setMode('PERCENTAGE');
                  invalidatePreview();
                }}
                className={`py-2.5 px-3 rounded-md text-sm font-semibold border transition ${
                  mode === 'PERCENTAGE'
                    ? 'bg-orange-500 text-white border-orange-500 shadow-sm'
                    : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
                }`}
              >
                {t('mode_percentage')}
              </button>
              <button
                type="button"
                onClick={() => {
                  setMode('FIXED');
                  invalidatePreview();
                }}
                className={`py-2.5 px-3 rounded-md text-sm font-semibold border transition ${
                  mode === 'FIXED'
                    ? 'bg-orange-500 text-white border-orange-500 shadow-sm'
                    : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
                }`}
              >
                {t('mode_fixed')}
              </button>
            </div>
          </div>

          {/* Numeric Value + Quick Presets */}
          <div className="space-y-2">
            <label className="block text-sm font-medium text-gray-700">
              {mode === 'PERCENTAGE' ? t('value_percent_label') : t('value_fixed_label')}
            </label>
            <div className="relative">
              <input
                type="number"
                min="0.01"
                step="0.01"
                value={valueInput}
                onChange={(e) => {
                  setValueInput(e.target.value);
                  invalidatePreview();
                }}
                className="w-full px-3 py-2 pr-10 border border-gray-300 rounded-md focus:ring-orange-500 focus:border-orange-500 text-sm font-semibold"
              />
              <span className="absolute right-3 top-1/2 -translate-y-1/2 text-sm font-bold text-gray-500">
                {mode === 'PERCENTAGE' ? '%' : '€'}
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5 pt-1">
              {quickPresets.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => {
                    setValueInput(String(preset));
                    invalidatePreview();
                  }}
                  className="px-2 py-0.5 text-xs rounded border border-gray-200 bg-gray-50 hover:bg-orange-50 hover:border-orange-300 text-gray-700 transition"
                >
                  {preset} {mode === 'PERCENTAGE' ? '%' : '€'}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Advanced Options */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6 pt-4 border-t border-gray-100">
          {/* Price Target Field */}
          <div className="space-y-2">
            <label className="block text-sm font-medium text-gray-700">
              {t('price_target_label')}
            </label>
            <div className="space-y-2">
              <label className="flex items-start gap-2.5 text-sm cursor-pointer">
                <input
                  type="radio"
                  name="priceTarget"
                  checked={priceTarget === 'PRICE_ONLY'}
                  onChange={() => {
                    setPriceTarget('PRICE_ONLY');
                    invalidatePreview();
                  }}
                  className="mt-1 text-orange-600 focus:ring-orange-500"
                />
                <span>
                  <span className="font-medium text-gray-900 block">
                    {t('target_price_only')}
                  </span>
                  <span className="text-xs text-gray-500">{t('target_price_only_desc')}</span>
                </span>
              </label>

              <label className="flex items-start gap-2.5 text-sm cursor-pointer">
                <input
                  type="radio"
                  name="priceTarget"
                  checked={priceTarget === 'BOTH'}
                  onChange={() => {
                    setPriceTarget('BOTH');
                    invalidatePreview();
                  }}
                  className="mt-1 text-orange-600 focus:ring-orange-500"
                />
                <span>
                  <span className="font-medium text-gray-900 block">{t('target_both')}</span>
                  <span className="text-xs text-gray-500">{t('target_both_desc')}</span>
                </span>
              </label>

              {direction === 'DECREASE' && (
                <label className="flex items-start gap-2.5 text-sm cursor-pointer">
                  <input
                    type="radio"
                    name="priceTarget"
                    checked={priceTarget === 'PROMO_FROM_CURRENT'}
                    onChange={() => {
                      setPriceTarget('PROMO_FROM_CURRENT');
                      invalidatePreview();
                    }}
                    className="mt-1 text-orange-600 focus:ring-orange-500"
                  />
                  <span>
                    <span className="font-medium text-gray-900 block">
                      {t('target_promo_from_current')}
                    </span>
                    <span className="text-xs text-gray-500">
                      {t('target_promo_from_current_desc')}
                    </span>
                  </span>
                </label>
              )}
            </div>
          </div>

          {/* Rounding & Variations */}
          <div className="space-y-4">
            <div className="space-y-2">
              <label className="block text-sm font-medium text-gray-700">
                {t('rounding_label')}
              </label>
              <select
                value={rounding}
                onChange={(e) => {
                  setRounding(e.target.value as PriceRoundingMode);
                  invalidatePreview();
                }}
                className="w-full px-3 py-2 text-sm border border-gray-300 rounded-md bg-white focus:ring-orange-500 focus:border-orange-500"
              >
                <option value="TWO_DECIMALS">{t('rounding_two_decimals')}</option>
                <option value="PSYCHOLOGICAL_99">{t('rounding_99')}</option>
                <option value="WHOLE_EURO">{t('rounding_whole')}</option>
              </select>
            </div>

            <label className="flex items-center gap-2.5 text-sm text-gray-700 cursor-pointer pt-1">
              <input
                type="checkbox"
                checked={includeVariations}
                onChange={(e) => {
                  setIncludeVariations(e.target.checked);
                  invalidatePreview();
                }}
                className="rounded border-gray-300 text-orange-600 focus:ring-orange-500"
              />
              <span>{t('include_variations')}</span>
            </label>
          </div>
        </div>

        <div className="pt-2 flex justify-end">
          <button
            type="button"
            onClick={handleCalculatePreview}
            disabled={isPreviewLoading}
            className="bg-orange-500 hover:bg-orange-600 text-white font-semibold px-6 py-2.5 rounded-md transition shadow-sm disabled:opacity-50"
          >
            {isPreviewLoading ? t('calculating_preview') : t('calculate_preview_btn')}
          </button>
        </div>
      </section>

      {/* Step 3: Preview & Apply */}
      {preview && (
        <section className="bg-white rounded-lg shadow-sm border border-gray-100 p-6 space-y-5">
          <div className="flex items-center justify-between flex-wrap gap-3">
            <h2 className="text-lg font-bold text-gray-900">{t('step_3_title')}</h2>
            <span className="text-xs font-semibold px-3 py-1 rounded-full bg-gray-100 text-gray-800">
              {t('rule_badge')}: {validRuleLabel}
            </span>
          </div>

          {/* KPI Strip */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="p-4 rounded-lg bg-gray-50 border border-gray-200">
              <div className="text-xs text-gray-500">{t('kpi_affected')}</div>
              <div className="text-2xl font-bold text-gray-900 mt-1">
                {preview.totalAffected}
              </div>
              {preview.variableCount > 0 && (
                <div className="text-xs text-blue-700 mt-1">
                  {t('kpi_variable_note', { count: preview.variableCount })}
                </div>
              )}
            </div>

            <div className="p-4 rounded-lg bg-gray-50 border border-gray-200">
              <div className="text-xs text-gray-500">{t('kpi_avg_old')}</div>
              <div className="text-2xl font-bold text-gray-900 mt-1">
                <Price amount={preview.avgOldPrice} showTax={false} />
              </div>
            </div>

            <div className="p-4 rounded-lg bg-orange-50/70 border border-orange-200">
              <div className="text-xs text-orange-800">{t('kpi_avg_new')}</div>
              <div className="text-2xl font-bold text-orange-900 mt-1">
                <Price amount={preview.estimatedAvgNewPrice} showTax={false} />
              </div>
            </div>
          </div>

          {preview.sampleFloorHits > 0 && (
            <div className="bg-amber-50 border border-amber-200 text-amber-900 text-xs px-4 py-3 rounded-md">
              {t('floor_warning', { count: preview.sampleFloorHits })}
            </div>
          )}

          {preview.totalAffected === 0 ? (
            <div className="p-8 text-center text-sm text-gray-500 border border-dashed border-gray-300 rounded-lg">
              {t('no_matching_products')}
            </div>
          ) : (
            <>
              <div className="overflow-x-auto border border-gray-200 rounded-lg">
                <table className="min-w-full divide-y divide-gray-200 text-sm">
                  <thead className="bg-gray-50">
                    <tr>
                      <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase">
                        {t('col_product')}
                      </th>
                      <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase">
                        {t('col_old_price')}
                      </th>
                      <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase">
                        {t('col_new_price')}
                      </th>
                      <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase">
                        {t('col_delta')}
                      </th>
                      <th className="px-4 py-3 text-right text-xs font-medium text-gray-500 uppercase">
                        {t('col_compare_at')}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100 bg-white">
                    {preview.sampleRows.map((row) => (
                      <tr key={row.id} className="hover:bg-gray-50">
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-3">
                            {row.image ? (
                              <Image
                                src={row.image}
                                alt={row.title}
                                width={36}
                                height={36}
                                className="h-9 w-9 rounded object-cover border border-gray-200 shrink-0"
                              />
                            ) : (
                              <div className="h-9 w-9 rounded bg-gray-100 border border-gray-200 flex items-center justify-center text-[10px] text-gray-400 shrink-0">
                                N/A
                              </div>
                            )}
                            <div className="min-w-0">
                              <div className="font-medium text-gray-900 truncate max-w-xs sm:max-w-sm">
                                {row.title}
                              </div>
                              <div className="text-xs text-gray-400 truncate max-w-xs">
                                {row.categoryNames.join(', ') || '—'}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td className="px-4 py-3 text-right whitespace-nowrap text-gray-600">
                          <Price amount={row.oldPrice} showTax={false} />
                        </td>
                        <td className="px-4 py-3 text-right whitespace-nowrap font-bold text-gray-900">
                          <Price amount={row.newPrice} showTax={false} />
                          {row.hitMinFloor && (
                            <span className="ml-1.5 text-[10px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-800">
                              Min
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right whitespace-nowrap">
                          <span
                            className={`inline-flex px-2 py-0.5 rounded-full text-xs font-semibold ${
                              row.deltaAmount >= 0
                                ? 'bg-emerald-100 text-emerald-800'
                                : 'bg-red-100 text-red-800'
                            }`}
                          >
                            {row.deltaAmount >= 0 ? '+' : ''}
                            {row.deltaAmount.toFixed(2).replace('.', ',')} € (
                            {row.deltaPercent >= 0 ? '+' : ''}
                            {row.deltaPercent}%)
                          </span>
                        </td>
                        <td className="px-4 py-3 text-right whitespace-nowrap text-xs text-gray-500">
                          <span>
                            {row.oldCompareAtPrice ? (
                              <Price amount={row.oldCompareAtPrice} showTax={false} />
                            ) : (
                              '—'
                            )}
                          </span>
                          <span className="mx-1.5">→</span>
                          <span className="font-medium text-gray-800">
                            {row.newCompareAtPrice ? (
                              <Price amount={row.newCompareAtPrice} showTax={false} />
                            ) : (
                              '—'
                            )}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {preview.totalAffected > 25 && (
                <p className="text-xs text-gray-500">
                  {t('preview_sample_note', {
                    shown: preview.sampleRows.length,
                    total: preview.totalAffected,
                  })}
                </p>
              )}

              <div className="flex justify-end pt-2">
                <button
                  type="button"
                  onClick={() => setShowConfirmModal(true)}
                  disabled={isApplying}
                  className="bg-emerald-600 hover:bg-emerald-700 text-white font-semibold px-6 py-2.5 rounded-md transition shadow-sm disabled:opacity-50"
                >
                  {t('apply_cta', { count: preview.totalAffected })}
                </button>
              </div>
            </>
          )}
        </section>
      )}

      {/* Step 4: Operation History */}
      <section className="bg-white rounded-lg shadow-sm border border-gray-100 p-6 space-y-4">
        <h2 className="text-lg font-bold text-gray-900">{t('history_title')}</h2>

        {history.length === 0 ? (
          <p className="text-sm text-gray-500">{t('history_empty')}</p>
        ) : (
          <div className="overflow-x-auto border border-gray-200 rounded-lg">
            <table className="min-w-full divide-y divide-gray-200 text-sm">
              <thead className="bg-gray-50">
                <tr>
                  <th className="px-4 py-2.5 text-left text-xs font-medium text-gray-500 uppercase">
                    {t('hist_date')}
                  </th>
                  <th className="px-4 py-2.5 text-left text-xs font-medium text-gray-500 uppercase">
                    {t('hist_scope')}
                  </th>
                  <th className="px-4 py-2.5 text-left text-xs font-medium text-gray-500 uppercase">
                    {t('hist_rule')}
                  </th>
                  <th className="px-4 py-2.5 text-right text-xs font-medium text-gray-500 uppercase">
                    {t('hist_count')}
                  </th>
                  <th className="px-4 py-2.5 text-right text-xs font-medium text-gray-500 uppercase">
                    {t('hist_status')}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 bg-white">
                {history.map((entry) => (
                  <tr key={entry.batchId}>
                    <td className="px-4 py-2.5 whitespace-nowrap text-xs text-gray-600">
                      {formatDate(entry.createdAt)}
                    </td>
                    <td className="px-4 py-2.5 text-xs text-gray-800">
                      {entry.scopeSummary}
                    </td>
                    <td className="px-4 py-2.5 whitespace-nowrap">
                      <span
                        className={`inline-flex px-2 py-0.5 rounded text-xs font-semibold ${
                          entry.direction === 'INCREASE'
                            ? 'bg-emerald-50 text-emerald-700'
                            : 'bg-red-50 text-red-700'
                        }`}
                      >
                        {formatRuleLabel(entry)}
                      </span>
                    </td>
                    <td className="px-4 py-2.5 text-right whitespace-nowrap text-xs font-semibold text-gray-900">
                      {entry.affectedCount}
                    </td>
                    <td className="px-4 py-2.5 text-right whitespace-nowrap text-xs">
                      {entry.revertedAt ? (
                        <span className="px-2 py-0.5 rounded-full bg-gray-100 text-gray-600 font-medium">
                          {t('status_reverted')}
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 font-medium">
                          {t('status_active')}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Confirmation Modal */}
      {showConfirmModal && preview && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl max-w-md w-full p-6 shadow-xl space-y-4">
            <h3 className="text-lg font-bold text-gray-900">{t('confirm_modal_title')}</h3>
            <p className="text-sm text-gray-600">
              {t('confirm_modal_desc', {
                count: preview.totalAffected,
                rule: validRuleLabel,
              })}
            </p>
            <div className="bg-gray-50 rounded-md p-3 text-xs text-gray-700 space-y-1 border border-gray-200">
              <div>
                <strong>{t('confirm_scope')}:</strong>{' '}
                {scope === 'ALL'
                  ? t('scope_all')
                  : scope === 'CATEGORY'
                  ? t('confirm_categories_count', { count: selectedCategoryIds.length })
                  : t('confirm_products_count', { count: selectedProductIds.length })}
              </div>
              <div>
                <strong>{t('confirm_rule')}:</strong> {validRuleLabel}
              </div>
              <div>
                <strong>{t('price_target_label')}:</strong>{' '}
                {priceTarget === 'PRICE_ONLY'
                  ? t('target_price_only')
                  : priceTarget === 'BOTH'
                  ? t('target_both')
                  : t('target_promo_from_current')}
              </div>
            </div>

            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                type="button"
                disabled={isApplying}
                onClick={() => setShowConfirmModal(false)}
                className="px-4 py-2 text-sm font-medium text-gray-700 bg-white border border-gray-300 rounded-md hover:bg-gray-50"
              >
                {t('cancel')}
              </button>
              <button
                type="button"
                disabled={isApplying}
                onClick={handleConfirmApply}
                className="px-4 py-2 text-sm font-semibold text-white bg-emerald-600 rounded-md hover:bg-emerald-700 disabled:opacity-50"
              >
                {isApplying ? t('applying') : t('confirm_apply_btn')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
