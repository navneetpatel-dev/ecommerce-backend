import { shopperStock } from '@core/constants/stock';
import { toPublicCategory } from '@modules/categories/categoryPublic';

/**
 * What a team view (the owning vendor, a catalog admin) shows of the seller. An allowlist: the
 * vendor row also holds bank details, which no product response may carry.
 */
export const TEAM_VENDOR_ATTRIBUTES = [
  'id', 'businessName', 'slug', 'logoUrl', 'status', 'kycVerified', 'commissionRate', 'performanceScore',
  'returnShippingFee', 'codEnabled', 'gstNumber', 'state', 'entityType', 'payoutFrequency',
];

/**
 * Columns that are for the team, never for shoppers: who created or changed a product, who approved it,
 * the moderator's note, and how it was listed.
 */
const INTERNAL_PRODUCT_FIELDS = [
  'reviewRevision',
  'createdBy',
  'updatedBy',
  'deletedBy',
  'approvedById',
  'rejectionNote',
  'submittedAt',
  'reviewedAt',
  'pausedAt',
  'archiveReason',
  'offSaleReason',
  'listedByPlatform',
  'vendorConsentNote',
] as const;

/** The seller's standing with the platform; the page states what shoppers need from it itself. */
const INTERNAL_VENDOR_FIELDS = ['commissionRate', 'kycVerified', 'performanceScore', 'returnShippingFee'] as const;

/** The seller's own settings and records on an option. */
const INTERNAL_VARIANT_FIELDS = ['lowStockAt', 'vendorId', 'createdBy', 'updatedBy', 'deletedBy'] as const;

const without = (row: Record<string, unknown>, fields: readonly string[]) =>
  Object.fromEntries(Object.entries(row).filter(([key]) => !fields.includes(key)));

type ShownVariant = Record<string, unknown> & { price?: unknown; stock?: unknown; aboveMrp?: boolean };

/** Stock and the price range count only the options that may be sold (within the MRP). */
function sellableFigures(copy: Record<string, unknown>, variants: ShownVariant[]) {
  if (!variants.length) return;
  const sellable = variants.filter((variant) => !variant.aboveMrp);
  if ('stock' in copy) copy.stock = sellable.reduce((sum, variant) => sum + Number(variant.stock ?? 0), 0);
  if ('priceRangeMax' in copy) {
    const base = Number(copy.basePrice ?? 0);
    copy.priceRangeMax = Math.max(base, ...sellable.map((variant) => Number(variant.price ?? 0)));
    copy.hasPriceRange = Number(copy.priceRangeMax) > base;
  }
}

/**
 * The shopper's view of a product: none of the team's fields, nothing about the seller's standing
 * or the category's commission (or who created and changed the category).
 */
export function toShopperProduct<T extends object>(product: T): T {
  const copy = { ...product } as Record<string, unknown>;
  for (const field of INTERNAL_PRODUCT_FIELDS) delete copy[field];
  for (const key of ['category', 'Category']) {
    if (isRecord(copy[key])) copy[key] = toPublicCategory(copy[key] as Record<string, unknown>);
  }
  if (isRecord(copy.vendor)) copy.vendor = without(copy.vendor as Record<string, unknown>, INTERNAL_VENDOR_FIELDS);
  if (Array.isArray(copy.variants)) {
    const variants = copy.variants as ShownVariant[];
    sellableFigures(copy, variants);
    copy.variants = variants.map(shopperVariant);
  }
  if ('stock' in copy) copy.stock = shopperStock(copy.stock);
  return copy as T;
}

function shopperVariant(variant: ShownVariant) {
  const shown = without(variant, INTERNAL_VARIANT_FIELDS);
  if ('stock' in shown) shown.stock = shopperStock(shown.stock);
  return shown;
}

const isRecord = (value: unknown): boolean => typeof value === 'object' && value !== null;

/** The shopper's view of a product; the team's own views (`customerFacing` false) keep everything. */
export function forViewer<T extends object>(product: T, customerFacing?: boolean): T {
  return customerFacing ? toShopperProduct(product) : product;
}
