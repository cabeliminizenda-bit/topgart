import { requireAdminPage } from '@/lib/auth';
import { UUID_REGEX } from '@/lib/security';
import { getPriceManagerInitialData } from '@/actions/priceManager';
import { BulkPriceScope } from '@/lib/priceAdjustment';
import PriceManagerClient from '@/components/admin/PriceManagerClient';

export const dynamic = 'force-dynamic';

export default async function PriceManagerPage({
  searchParams,
}: {
  searchParams: Promise<{ scope?: string; ids?: string }>;
}) {
  await requireAdminPage();
  const resolved = await searchParams;

  const rawIds = (resolved.ids || '')
    .split(',')
    .map((s) => s.trim())
    .filter((id) => UUID_REGEX.test(id));

  let initialScope: BulkPriceScope = 'ALL';
  if (resolved.scope === 'CATEGORY') {
    initialScope = 'CATEGORY';
  } else if (resolved.scope === 'PRODUCTS' || rawIds.length > 0) {
    initialScope = 'PRODUCTS';
  }

  const initialData = await getPriceManagerInitialData(rawIds);

  return (
    <PriceManagerClient
      totalShopProducts={initialData.totalShopProducts}
      categories={initialData.categories}
      initialScope={initialScope}
      initialPreselectedProducts={initialData.preselectedProducts}
      initialHistory={initialData.history}
      initialLastSnapshotMeta={initialData.lastSnapshotMeta}
    />
  );
}
