import { UUID_REGEX, roundMoney } from '@/lib/security';

export type BulkPriceScope = 'ALL' | 'CATEGORY' | 'PRODUCTS';
export type PriceDirection = 'INCREASE' | 'DECREASE';
export type PriceAdjustmentMode = 'PERCENTAGE' | 'FIXED';
export type PriceTargetField = 'PRICE_ONLY' | 'BOTH' | 'PROMO_FROM_CURRENT';
export type PriceRoundingMode = 'TWO_DECIMALS' | 'PSYCHOLOGICAL_99' | 'WHOLE_EURO';

export interface BulkPriceAdjustmentInput {
  scope: BulkPriceScope;
  categoryIds?: string[];
  includeSubcategories?: boolean;
  productIds?: string[];
  direction: PriceDirection;
  mode: PriceAdjustmentMode;
  value: number;
  priceTarget: PriceTargetField;
  rounding: PriceRoundingMode;
  includeVariations: boolean;
  minPrice?: number;
}

export interface ProductForPriceCalculation {
  id: string;
  price: number;
  compareAtPrice: number | null;
  discountLabel: string | null;
  type?: string;
  variations?: unknown;
}

export interface ProductPriceCalculation {
  newPrice: number;
  newCompareAtPrice: number | null;
  newDiscountLabel: string | null;
  newVariations?: unknown;
  hasVariationsUpdated: boolean;
  hitMinFloor: boolean;
  deltaAmount: number;
  deltaPercent: number;
}

export interface BulkPriceHistoryEntry {
  batchId: string;
  createdAt: string;
  adminEmail: string;
  scope: BulkPriceScope;
  scopeSummary: string;
  direction: PriceDirection;
  mode: PriceAdjustmentMode;
  value: number;
  priceTarget: PriceTargetField;
  rounding: PriceRoundingMode;
  affectedCount: number;
  revertedAt?: string | null;
}

export interface BulkPriceSnapshotItem {
  id: string;
  p: number;
  c: number | null;
  d: string | null;
  v?: unknown;
  hv?: boolean;
}

export interface BulkPriceSnapshotPayload {
  batchId: string;
  createdAt: string;
  summary: string;
  count: number;
  items: BulkPriceSnapshotItem[];
}

export const BULK_PRICE_HISTORY_KEY = 'BULK_PRICE_HISTORY';
export const BULK_PRICE_LAST_SNAPSHOT_KEY = 'BULK_PRICE_LAST_SNAPSHOT';
export const DEFAULT_MIN_PRICE = 0.01;

const PCT_BADGE = /^-?\d+%$/;

export function validateBulkPriceInput(input: BulkPriceAdjustmentInput): string | null {
  if (!Number.isFinite(input.value) || input.value <= 0) {
    return 'Bitte geben Sie einen gültigen Wert größer als 0 ein.';
  }

  if (input.mode === 'PERCENTAGE' && input.direction === 'DECREASE' && input.value >= 100) {
    return 'Ein prozentualer Rabatt muss kleiner als 100 % sein.';
  }

  if (input.mode === 'PERCENTAGE' && input.value > 1000) {
    return 'Maximaler Prozentsatz ist 1000 %.';
  }

  if (input.priceTarget === 'PROMO_FROM_CURRENT' && input.direction !== 'DECREASE') {
    return 'Aktionspreis-Modus ist nur bei einer Preissenkung verfügbar.';
  }

  if (input.scope === 'CATEGORY') {
    if (!Array.isArray(input.categoryIds) || input.categoryIds.length === 0) {
      return 'Bitte wählen Sie mindestens eine Kategorie aus.';
    }
    if (!input.categoryIds.every((id) => typeof id === 'string' && UUID_REGEX.test(id))) {
      return 'Ungültige Kategorie-ID erkannt.';
    }
  }

  if (input.scope === 'PRODUCTS') {
    if (!Array.isArray(input.productIds) || input.productIds.length === 0) {
      return 'Bitte wählen Sie mindestens ein Produkt aus.';
    }
    if (!input.productIds.every((id) => typeof id === 'string' && UUID_REGEX.test(id))) {
      return 'Ungültige Produkt-ID erkannt.';
    }
  }

  return null;
}

export function applyRounding(
  raw: number,
  rounding: PriceRoundingMode,
  minPrice: number = DEFAULT_MIN_PRICE
): { value: number; hitFloor: boolean } {
  const safeMin = Number.isFinite(minPrice) && minPrice > 0 ? roundMoney(minPrice) : DEFAULT_MIN_PRICE;
  const safeRaw = Number.isFinite(raw) ? raw : 0;

  let rounded: number;
  if (rounding === 'WHOLE_EURO') {
    rounded = Math.round(safeRaw);
  } else if (rounding === 'PSYCHOLOGICAL_99') {
    if (safeRaw >= 0.99) {
      rounded = roundMoney(Math.floor(safeRaw) + 0.99);
    } else {
      rounded = roundMoney(safeRaw);
    }
  } else {
    rounded = roundMoney(safeRaw);
  }

  if (rounded < safeMin) {
    return { value: safeMin, hitFloor: true };
  }

  return { value: roundMoney(rounded), hitFloor: false };
}

export function computeAdjustedAmount(
  current: number,
  direction: PriceDirection,
  mode: PriceAdjustmentMode,
  value: number,
  rounding: PriceRoundingMode,
  minPrice: number = DEFAULT_MIN_PRICE
): { value: number; hitFloor: boolean } {
  const sign = direction === 'INCREASE' ? 1 : -1;
  const raw =
    mode === 'PERCENTAGE'
      ? current * (1 + (sign * value) / 100)
      : current + sign * value;

  return applyRounding(raw, rounding, minPrice);
}

export function calculateProductPriceChange(
  product: ProductForPriceCalculation,
  input: BulkPriceAdjustmentInput
): ProductPriceCalculation {
  const minPrice = input.minPrice ?? DEFAULT_MIN_PRICE;
  const basePrice = Number.isFinite(product.price) ? product.price : 0;

  const priceRes = computeAdjustedAmount(
    basePrice,
    input.direction,
    input.mode,
    input.value,
    input.rounding,
    minPrice
  );

  let hitMinFloor = priceRes.hitFloor;
  let newCompareAtPrice: number | null = product.compareAtPrice ?? null;

  if (input.priceTarget === 'PRICE_ONLY') {
    if (newCompareAtPrice !== null && newCompareAtPrice <= priceRes.value) {
      newCompareAtPrice = null;
    } else if (newCompareAtPrice !== null) {
      newCompareAtPrice = roundMoney(newCompareAtPrice);
    }
  } else if (input.priceTarget === 'BOTH') {
    if (product.compareAtPrice !== null && product.compareAtPrice > 0) {
      const compareRes = computeAdjustedAmount(
        product.compareAtPrice,
        input.direction,
        input.mode,
        input.value,
        input.rounding,
        minPrice
      );
      newCompareAtPrice = compareRes.value > priceRes.value ? compareRes.value : null;
    } else {
      newCompareAtPrice = null;
    }
  } else if (input.priceTarget === 'PROMO_FROM_CURRENT') {
    const baseCompare =
      product.compareAtPrice && product.compareAtPrice > basePrice
        ? product.compareAtPrice
        : basePrice;
    if (baseCompare > priceRes.value) {
      newCompareAtPrice = roundMoney(baseCompare);
    } else {
      newCompareAtPrice = null;
    }
  }

  let newDiscountLabel: string | null = product.discountLabel ?? null;
  if (newCompareAtPrice !== null && newCompareAtPrice > priceRes.value) {
    const pct = Math.round(((newCompareAtPrice - priceRes.value) / newCompareAtPrice) * 100);
    if (
      input.priceTarget === 'PROMO_FROM_CURRENT' ||
      (product.discountLabel && PCT_BADGE.test(product.discountLabel.trim()))
    ) {
      newDiscountLabel = pct > 0 ? `-${pct}%` : null;
    }
  } else if (product.discountLabel && PCT_BADGE.test(product.discountLabel.trim())) {
    newDiscountLabel = null;
  }

  let newVariations: unknown = undefined;
  let hasVariationsUpdated = false;

  if (input.includeVariations && Array.isArray(product.variations) && product.variations.length > 0) {
    const mappedVariations = product.variations.map((v) => {
      if (
        v &&
        typeof v === 'object' &&
        'price' in v &&
        (v as Record<string, unknown>).price !== undefined &&
        (v as Record<string, unknown>).price !== ''
      ) {
        const rawVarPrice = (v as Record<string, unknown>).price;
        const numVarPrice = Number(rawVarPrice);
        if (Number.isFinite(numVarPrice)) {
          const adj = computeAdjustedAmount(
            numVarPrice,
            input.direction,
            input.mode,
            input.value,
            input.rounding,
            minPrice
          );
          if (adj.hitFloor) hitMinFloor = true;
          hasVariationsUpdated = true;
          return {
            ...(v as Record<string, unknown>),
            price: typeof rawVarPrice === 'string' ? adj.value.toFixed(2) : adj.value,
          };
        }
      }
      return v;
    });

    if (hasVariationsUpdated) {
      newVariations = mappedVariations;
    }
  }

  const deltaAmount = roundMoney(priceRes.value - basePrice);
  const deltaPercent =
    basePrice > 0 ? Math.round(((priceRes.value - basePrice) / basePrice) * 1000) / 10 : 0;

  return {
    newPrice: priceRes.value,
    newCompareAtPrice,
    newDiscountLabel,
    newVariations,
    hasVariationsUpdated,
    hitMinFloor,
    deltaAmount,
    deltaPercent,
  };
}
