'use server';

import crypto from 'crypto';
import { revalidatePath, updateTag } from 'next/cache';
import prisma from '@/lib/prisma';
import { requireAdmin } from '@/lib/auth';
import { UUID_REGEX } from '@/lib/security';
import {
  BULK_PRICE_HISTORY_KEY,
  BULK_PRICE_LAST_SNAPSHOT_KEY,
  BulkPriceAdjustmentInput,
  BulkPriceHistoryEntry,
  BulkPriceSnapshotItem,
  BulkPriceSnapshotPayload,
  calculateProductPriceChange,
  computeAdjustedAmount,
  DEFAULT_MIN_PRICE,
  validateBulkPriceInput,
} from '@/lib/priceAdjustment';

export interface HierarchicalCategoryOption {
  id: string;
  name: string;
  slug: string | null;
  parentId: string | null;
  depth: number;
  displayName: string;
  directCount: number;
  hasChildren: boolean;
}

export interface PriceManagerProductOption {
  id: string;
  title: string;
  slug: string;
  price: number;
  compareAtPrice: number | null;
  images: string[];
  type: string;
  categories: Array<{ id: string; name: string }>;
}

export interface PreviewSampleRow {
  id: string;
  title: string;
  slug: string;
  image: string | null;
  type: string;
  categoryNames: string[];
  oldPrice: number;
  newPrice: number;
  oldCompareAtPrice: number | null;
  newCompareAtPrice: number | null;
  oldDiscountLabel: string | null;
  newDiscountLabel: string | null;
  deltaAmount: number;
  deltaPercent: number;
  hitMinFloor: boolean;
  hasVariationsUpdated: boolean;
}

function invalidateProductCaches() {
  updateTag('products');
  updateTag('homepage');
  revalidatePath('/', 'layout');
  revalidatePath('/shop');
  revalidatePath('/hot');
  revalidatePath('/new');
  revalidatePath('/sale');
  revalidatePath('/admin/products');
  revalidatePath('/admin/price-manager');
}

async function expandCategoryIdsWithDescendants(
  selectedIds: string[],
  includeSubcategories: boolean
): Promise<{ expandedIds: string[]; selectedNames: string[] }> {
  const allCategories = await prisma.category.findMany({
    select: { id: true, parentId: true, name: true },
  });

  const nameById = new Map(allCategories.map((c) => [c.id, c.name]));
  const selectedNames = selectedIds
    .map((id) => nameById.get(id))
    .filter((n): n is string => Boolean(n));

  if (!includeSubcategories) {
    return {
      expandedIds: Array.from(new Set(selectedIds)),
      selectedNames,
    };
  }

  const childrenMap = new Map<string, string[]>();
  for (const cat of allCategories) {
    if (cat.parentId) {
      const list = childrenMap.get(cat.parentId) || [];
      list.push(cat.id);
      childrenMap.set(cat.parentId, list);
    }
  }

  const visited = new Set<string>();
  const queue = [...selectedIds];

  while (queue.length > 0) {
    const curr = queue.shift()!;
    if (visited.has(curr)) continue;
    visited.add(curr);

    const children = childrenMap.get(curr) || [];
    for (const childId of children) {
      if (!visited.has(childId)) {
        queue.push(childId);
      }
    }
  }

  return {
    expandedIds: Array.from(visited),
    selectedNames,
  };
}

async function buildProductWhere(input: BulkPriceAdjustmentInput) {
  if (input.scope === 'ALL') {
    return {
      where: { isDeleted: false },
      selectedCategoryNames: [] as string[],
    };
  }

  if (input.scope === 'CATEGORY') {
    const { expandedIds, selectedNames } = await expandCategoryIdsWithDescendants(
      input.categoryIds || [],
      input.includeSubcategories !== false
    );
    return {
      where: {
        isDeleted: false,
        categories: {
          some: {
            id: { in: expandedIds },
          },
        },
      },
      selectedCategoryNames: selectedNames,
    };
  }

  return {
    where: {
      isDeleted: false,
      id: { in: input.productIds || [] },
    },
    selectedCategoryNames: [] as string[],
  };
}

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export async function getPriceManagerInitialData(preselectedIds?: string[]) {
  await requireAdmin();

  const validPreselected = Array.isArray(preselectedIds)
    ? Array.from(new Set(preselectedIds.filter((id) => UUID_REGEX.test(id)))).slice(0, 200)
    : [];

  const [totalShopProducts, rawCategories, preselectedProducts, internalSettings] =
    await Promise.all([
      prisma.product.count({ where: { isDeleted: false } }),
      prisma.category.findMany({
        select: {
          id: true,
          name: true,
          slug: true,
          parentId: true,
          _count: {
            select: {
              products: { where: { isDeleted: false } },
            },
          },
        },
        orderBy: { name: 'asc' },
      }),
      validPreselected.length > 0
        ? prisma.product.findMany({
            where: {
              isDeleted: false,
              id: { in: validPreselected },
            },
            take: 200,
            select: {
              id: true,
              title: true,
              slug: true,
              price: true,
              compareAtPrice: true,
              images: true,
              type: true,
              categories: { select: { id: true, name: true } },
            },
            orderBy: { title: 'asc' },
          })
        : Promise.resolve([]),
      prisma.setting.findMany({
        where: {
          key: { in: [BULK_PRICE_HISTORY_KEY, BULK_PRICE_LAST_SNAPSHOT_KEY] },
        },
      }),
    ]);

  const childrenByParent = new Map<string | null, typeof rawCategories>();
  for (const cat of rawCategories) {
    const key = cat.parentId || null;
    const list = childrenByParent.get(key) || [];
    list.push(cat);
    childrenByParent.set(key, list);
  }

  const categories: HierarchicalCategoryOption[] = [];
  const visitedIds = new Set<string>();

  const walk = (parentId: string | null, depth: number) => {
    const list = childrenByParent.get(parentId) || [];
    for (const item of list) {
      if (visitedIds.has(item.id)) continue;
      visitedIds.add(item.id);
      const childList = childrenByParent.get(item.id) || [];
      categories.push({
        id: item.id,
        name: item.name,
        slug: item.slug,
        parentId: item.parentId,
        depth,
        displayName: `${'— '.repeat(depth)}${item.name}`,
        directCount: item._count.products,
        hasChildren: childList.length > 0,
      });
      walk(item.id, depth + 1);
    }
  };

  walk(null, 0);

  // Append any orphan categories whose parentId points to a missing record
  for (const item of rawCategories) {
    if (!visitedIds.has(item.id)) {
      const childList = childrenByParent.get(item.id) || [];
      categories.push({
        id: item.id,
        name: item.name,
        slug: item.slug,
        parentId: item.parentId,
        depth: 0,
        displayName: item.name,
        directCount: item._count.products,
        hasChildren: childList.length > 0,
      });
    }
  }

  const historySetting = internalSettings.find((s) => s.key === BULK_PRICE_HISTORY_KEY);
  const snapshotSetting = internalSettings.find((s) => s.key === BULK_PRICE_LAST_SNAPSHOT_KEY);

  const history = safeParseJson<BulkPriceHistoryEntry[]>(historySetting?.value, []);
  const rawSnapshot = safeParseJson<BulkPriceSnapshotPayload | null>(
    snapshotSetting?.value,
    null
  );

  const lastSnapshotMeta =
    rawSnapshot && Array.isArray(rawSnapshot.items) && rawSnapshot.items.length > 0
      ? {
          batchId: rawSnapshot.batchId,
          createdAt: rawSnapshot.createdAt,
          summary: rawSnapshot.summary,
          count: rawSnapshot.count || rawSnapshot.items.length,
        }
      : null;

  return {
    totalShopProducts,
    categories,
    preselectedProducts: preselectedProducts as PriceManagerProductOption[],
    history,
    lastSnapshotMeta,
  };
}

export async function searchProductsForPriceManager(params: {
  query?: string;
  categoryId?: string;
  page?: number;
  pageSize?: number;
}) {
  await requireAdmin();

  const take = Math.min(Math.max(params.pageSize || 20, 1), 50);
  const page = Math.max(params.page || 1, 1);
  const skip = (page - 1) * take;
  const query = (params.query || '').trim();
  const categoryId = (params.categoryId || '').trim();

  let categoryFilterIds: string[] | null = null;
  if (categoryId && UUID_REGEX.test(categoryId)) {
    const { expandedIds } = await expandCategoryIdsWithDescendants([categoryId], true);
    categoryFilterIds = expandedIds;
  }

  const where = {
    isDeleted: false,
    ...(query
      ? {
          OR: [
            { title: { contains: query, mode: 'insensitive' as const } },
            { slug: { contains: query, mode: 'insensitive' as const } },
          ],
        }
      : {}),
    ...(categoryFilterIds
      ? {
          categories: {
            some: { id: { in: categoryFilterIds } },
          },
        }
      : {}),
  };

  const [products, total] = await Promise.all([
    prisma.product.findMany({
      where,
      skip,
      take,
      select: {
        id: true,
        title: true,
        slug: true,
        price: true,
        compareAtPrice: true,
        images: true,
        type: true,
        categories: { select: { id: true, name: true } },
      },
      orderBy: { title: 'asc' },
    }),
    prisma.product.count({ where }),
  ]);

  return {
    products: products as PriceManagerProductOption[],
    total,
    page,
    totalPages: Math.max(Math.ceil(total / take), 1),
  };
}

export async function previewBulkPriceAdjustment(input: BulkPriceAdjustmentInput) {
  await requireAdmin();

  const validationError = validateBulkPriceInput(input);
  if (validationError) {
    return { error: validationError };
  }

  const { where } = await buildProductWhere(input);

  const [totalAffected, variableCount, agg, sampleProducts] = await Promise.all([
    prisma.product.count({ where }),
    prisma.product.count({ where: { ...where, type: 'VARIABLE' } }),
    prisma.product.aggregate({
      where,
      _avg: { price: true },
      _min: { price: true },
      _max: { price: true },
    }),
    prisma.product.findMany({
      where,
      take: 25,
      orderBy: { title: 'asc' },
      select: {
        id: true,
        title: true,
        slug: true,
        price: true,
        compareAtPrice: true,
        discountLabel: true,
        images: true,
        type: true,
        variations: true,
        categories: { select: { name: true } },
      },
    }),
  ]);

  let sampleFloorHits = 0;
  const sampleRows: PreviewSampleRow[] = sampleProducts.map((p) => {
    const calc = calculateProductPriceChange(p, input);
    if (calc.hitMinFloor) {
      sampleFloorHits += 1;
    }
    return {
      id: p.id,
      title: p.title,
      slug: p.slug,
      image: p.images?.[0] || null,
      type: p.type,
      categoryNames: p.categories.map((c) => c.name),
      oldPrice: p.price,
      newPrice: calc.newPrice,
      oldCompareAtPrice: p.compareAtPrice,
      newCompareAtPrice: calc.newCompareAtPrice,
      oldDiscountLabel: p.discountLabel,
      newDiscountLabel: calc.newDiscountLabel,
      deltaAmount: calc.deltaAmount,
      deltaPercent: calc.deltaPercent,
      hitMinFloor: calc.hitMinFloor,
      hasVariationsUpdated: calc.hasVariationsUpdated,
    };
  });

  const avgOldPrice = agg._avg?.price ? Math.round(agg._avg.price * 100) / 100 : 0;
  const estimatedAvgNewPrice =
    avgOldPrice > 0
      ? computeAdjustedAmount(
          avgOldPrice,
          input.direction,
          input.mode,
          input.value,
          input.rounding,
          input.minPrice ?? DEFAULT_MIN_PRICE
        ).value
      : 0;

  return {
    success: true as const,
    totalAffected,
    variableCount,
    avgOldPrice,
    estimatedAvgNewPrice,
    sampleFloorHits,
    sampleRows,
  };
}

export async function applyBulkPriceAdjustment(input: BulkPriceAdjustmentInput) {
  const admin = await requireAdmin();

  const validationError = validateBulkPriceInput(input);
  if (validationError) {
    return { error: validationError };
  }

  const { where, selectedCategoryNames } = await buildProductWhere(input);

  interface UpdateRecord {
    id: string;
    price: number;
    compareAtPrice: number | null;
    discountLabel: string | null;
    hasVariations: boolean;
    variations: unknown;
  }

  const updates: UpdateRecord[] = [];
  const snapshotItems: BulkPriceSnapshotItem[] = [];
  let floorHitCount = 0;

  // Paginate deterministically through matching products via cursor
  const batchSize = 250;
  let cursorId: string | undefined = undefined;

  while (true) {
    const rows: Array<{
      id: string;
      price: number;
      compareAtPrice: number | null;
      discountLabel: string | null;
      type: string;
      variations: unknown;
    }> = await prisma.product.findMany({
      where,
      take: batchSize,
      ...(cursorId ? { skip: 1, cursor: { id: cursorId } } : {}),
      orderBy: { id: 'asc' },
      select: {
        id: true,
        price: true,
        compareAtPrice: true,
        discountLabel: true,
        type: true,
        variations: true,
      },
    });

    if (rows.length === 0) break;

    for (const p of rows) {
      const calc = calculateProductPriceChange(p, input);
      if (calc.hitMinFloor) {
        floorHitCount += 1;
      }

      snapshotItems.push({
        id: p.id,
        p: p.price,
        c: p.compareAtPrice,
        d: p.discountLabel,
        ...(calc.hasVariationsUpdated ? { hv: true, v: p.variations ?? null } : {}),
      });

      updates.push({
        id: p.id,
        price: calc.newPrice,
        compareAtPrice: calc.newCompareAtPrice,
        discountLabel: calc.newDiscountLabel,
        hasVariations: calc.hasVariationsUpdated,
        variations: calc.hasVariationsUpdated ? calc.newVariations ?? null : null,
      });
    }

    if (rows.length < batchSize) break;
    cursorId = rows[rows.length - 1].id;
  }

  if (updates.length === 0) {
    return { error: 'Keine passenden Produkte gefunden.' };
  }

  const batchId = crypto.randomUUID();
  const createdAt = new Date().toISOString();

  let scopeSummary = 'Gesamter Shop';
  if (input.scope === 'CATEGORY') {
    const listed = selectedCategoryNames.slice(0, 3).join(', ');
    const extra =
      selectedCategoryNames.length > 3 ? ` (+${selectedCategoryNames.length - 3})` : '';
    scopeSummary = `Kategorien: ${listed}${extra}${
      input.includeSubcategories !== false ? ' (inkl. Unterkategorien)' : ''
    }`;
  } else if (input.scope === 'PRODUCTS') {
    scopeSummary = `${updates.length} ausgewählte Produkte`;
  }

  const historyEntry: BulkPriceHistoryEntry = {
    batchId,
    createdAt,
    adminEmail: admin.email,
    scope: input.scope,
    scopeSummary,
    direction: input.direction,
    mode: input.mode,
    value: input.value,
    priceTarget: input.priceTarget,
    rounding: input.rounding,
    affectedCount: updates.length,
    revertedAt: null,
  };

  const snapshotPayload: BulkPriceSnapshotPayload = {
    batchId,
    createdAt,
    summary: scopeSummary,
    count: updates.length,
    items: snapshotItems,
  };

  await prisma.$transaction(
    async (tx) => {
      for (let i = 0; i < updates.length; i += 250) {
        const chunk = updates.slice(i, i + 250);
        const payloadJson = JSON.stringify(chunk);
        await tx.$executeRaw`
          UPDATE "Product" AS p
          SET
            "price" = v.price,
            "compareAtPrice" = v."compareAtPrice",
            "discountLabel" = v."discountLabel",
            "variations" = CASE WHEN v."hasVariations" THEN v."variations" ELSE p."variations" END,
            "updatedAt" = NOW()
          FROM jsonb_to_recordset(${payloadJson}::jsonb)
            AS v(id uuid, price double precision, "compareAtPrice" double precision, "discountLabel" text, "hasVariations" boolean, "variations" jsonb)
          WHERE p.id = v.id
        `;
      }

      await tx.setting.upsert({
        where: { key: BULK_PRICE_LAST_SNAPSHOT_KEY },
        update: { value: JSON.stringify(snapshotPayload) },
        create: {
          key: BULK_PRICE_LAST_SNAPSHOT_KEY,
          value: JSON.stringify(snapshotPayload),
        },
      });

      const existingHistory = await tx.setting.findUnique({
        where: { key: BULK_PRICE_HISTORY_KEY },
      });
      const prevHistory = safeParseJson<BulkPriceHistoryEntry[]>(existingHistory?.value, []);
      const nextHistory = [historyEntry, ...prevHistory].slice(0, 10);

      await tx.setting.upsert({
        where: { key: BULK_PRICE_HISTORY_KEY },
        update: { value: JSON.stringify(nextHistory) },
        create: {
          key: BULK_PRICE_HISTORY_KEY,
          value: JSON.stringify(nextHistory),
        },
      });
    },
    { timeout: 25000 }
  );

  invalidateProductCaches();

  return {
    success: true as const,
    updatedCount: updates.length,
    floorHitCount,
    batchId,
    historyEntry,
    lastSnapshotMeta: {
      batchId,
      createdAt,
      summary: scopeSummary,
      count: updates.length,
    },
  };
}

export async function undoLastBulkPriceAdjustment() {
  await requireAdmin();

  const snapshotRow = await prisma.setting.findUnique({
    where: { key: BULK_PRICE_LAST_SNAPSHOT_KEY },
  });

  const snapshot = safeParseJson<BulkPriceSnapshotPayload | null>(snapshotRow?.value, null);
  if (!snapshot || !Array.isArray(snapshot.items) || snapshot.items.length === 0) {
    return { error: 'Keine rückgängig machbare Änderung vorhanden.' };
  }

  const revertedAt = new Date().toISOString();

  await prisma.$transaction(
    async (tx) => {
      for (let i = 0; i < snapshot.items.length; i += 250) {
        const chunk = snapshot.items.slice(i, i + 250).map((item) => ({
          id: item.id,
          price: item.p,
          compareAtPrice: item.c ?? null,
          discountLabel: item.d ?? null,
          hasVariations: Boolean(item.hv),
          variations: item.hv ? item.v ?? null : null,
        }));
        const payloadJson = JSON.stringify(chunk);

        await tx.$executeRaw`
          UPDATE "Product" AS p
          SET
            "price" = v.price,
            "compareAtPrice" = v."compareAtPrice",
            "discountLabel" = v."discountLabel",
            "variations" = CASE WHEN v."hasVariations" THEN v."variations" ELSE p."variations" END,
            "updatedAt" = NOW()
          FROM jsonb_to_recordset(${payloadJson}::jsonb)
            AS v(id uuid, price double precision, "compareAtPrice" double precision, "discountLabel" text, "hasVariations" boolean, "variations" jsonb)
          WHERE p.id = v.id
        `;
      }

      await tx.setting.deleteMany({
        where: { key: BULK_PRICE_LAST_SNAPSHOT_KEY },
      });

      const historyRow = await tx.setting.findUnique({
        where: { key: BULK_PRICE_HISTORY_KEY },
      });
      if (historyRow) {
        const entries = safeParseJson<BulkPriceHistoryEntry[]>(historyRow.value, []);
        const updatedEntries = entries.map((entry) =>
          entry.batchId === snapshot.batchId ? { ...entry, revertedAt } : entry
        );
        await tx.setting.update({
          where: { key: BULK_PRICE_HISTORY_KEY },
          data: { value: JSON.stringify(updatedEntries) },
        });
      }
    },
    { timeout: 25000 }
  );

  invalidateProductCaches();

  return {
    success: true as const,
    restoredCount: snapshot.items.length,
    batchId: snapshot.batchId,
    revertedAt,
  };
}
