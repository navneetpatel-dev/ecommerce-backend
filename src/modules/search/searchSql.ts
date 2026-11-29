import { inSelectedCategorySql } from '@modules/categories/categoryMembership';

/** The SQL pieces product search and its suggestions share. */

export const liveProductFilters = `
  p."deletedAt" IS NULL
  AND p."aboveMrp" = false
  AND p.status = :liveStatus
  AND v.status = :approvedStatus
  AND v."kycVerified" = true
  AND v."deletedAt" IS NULL
  AND EXISTS (
    SELECT 1 FROM categories c
    WHERE c.id = p."categoryId"
      AND c.status = 'ACTIVE'
      AND c."deletedAt" IS NULL
  )
`;

export const skuMatchExists = `
  EXISTS (
    SELECT 1
    FROM product_variants pv
    WHERE pv."productId" = p.id
      AND pv."deletedAt" IS NULL
      AND (
        lower(pv.sku) = lower(:term)
        OR pv.sku ILIKE :prefixPattern ESCAPE '\\'
      )
  )
`;

/** The GST-inclusive price customers see (the filter matches what the cards show). */
export const displayPriceSql = `COALESCE(p."displayPrice", p."basePrice")`;

/** What a search matches and what the shopper narrowed it to: the page and its count agree. */
export const productSearchWhere = `(
    p.search_vector @@ query
    OR ${skuMatchExists}
  )
  AND ${liveProductFilters}
  AND (:categoryId::uuid IS NULL OR ${inSelectedCategorySql})
  AND (:vendorId::uuid IS NULL OR p."vendorId" = :vendorId::uuid)
  AND (:minPrice::numeric IS NULL OR ${displayPriceSql} >= :minPrice::numeric)
  AND (:maxPrice::numeric IS NULL OR ${displayPriceSql} <= :maxPrice::numeric)
  AND (:rating::numeric IS NULL OR p."avgRating" >= :rating::numeric)
  AND (:anyProduct::boolean OR p.id IN (:productIds))
  AND (:inStock::boolean IS NOT TRUE OR EXISTS (
    SELECT 1 FROM product_variants iv
    WHERE iv."productId" = p.id AND iv."deletedAt" IS NULL AND iv.stock > 0 AND iv."aboveMrp" = false))
`;

export const SEARCH_SORT_VALUES = ['relevance', 'newest', 'rating', 'trending', 'popular', 'price_asc', 'price_desc'] as const;
export type SearchSort = (typeof SEARCH_SORT_VALUES)[number];

/** Every order ends on the id, so pages never overlap. */
export function searchOrderSql(sort: SearchSort = 'relevance'): string {
  if (sort === 'price_asc') return `${displayPriceSql} ASC, p.id ASC`;
  if (sort === 'price_desc') return `${displayPriceSql} DESC, p.id ASC`;
  if (sort === 'newest') return 'p."createdAt" DESC, p.id ASC';
  if (sort === 'relevance') return 'rank DESC, p.name ASC, p.id ASC';
  return 'p."avgRating" DESC, p."createdAt" DESC, p.id ASC';
}
