import { searchRepository } from './search.repository';
import { buildPaginationMeta, paginationOffset } from '@core/http/pagination';
import { roundMoney } from '@modules/pricing/money';
import { productDiscountPercent, productShowMrp } from '@modules/pricing/displayMoney';
import type { SearchProductsQuery } from './search.dto';
import { searchableLength } from './search.utils';
import { SEARCH_AUTOCOMPLETE_MIN_QUERY_LENGTH } from '@core/constants/search';
import { categoriesRepository } from '@modules/categories/categories.repository';
import { categoriesService } from '@modules/categories/categories.service';
import { shopperStock } from '@core/constants/stock';

export class SearchService {
  /** `attributeFilters`: the category filters chosen, read when the search is within a category. */
  async searchProducts(query: SearchProductsQuery, attributeFilters: Record<string, string[]> = {}) {
    if (searchableLength(query.q) === 0) {
      return { items: [], pagination: buildPaginationMeta(0, query.page, query.limit) };
    }
    const offset = paginationOffset(query.page, query.limit);
    const chosen = query.categoryId && Object.keys(attributeFilters).length
      ? await categoriesService.findVisibleProductIdsForFacets(
          await categoriesRepository.findDescendantIds(query.categoryId), query.categoryId, attributeFilters)
      : null;
    const filters = {
      rating: query.rating,
      sort: query.sort,
      productIds: chosen ?? undefined,
      term: query.q,
      categoryId: query.categoryId,
      vendorId: query.vendorId,
      minPrice: query.minPrice,
      maxPrice: query.maxPrice,
      inStock: query.inStock,
    };

    const [rows, total] = await Promise.all([
      searchRepository.searchProducts({ ...filters, limit: query.limit, offset }),
      searchRepository.countSearchProducts(filters),
    ]);

    return {
      items: rows.map((row) => {
        const basePrice = roundMoney(row.basePrice ?? 0);
        // GST-inclusive; the MRP includes GST, so "% off" compares it with this.
        const displayPrice = row.displayPrice != null ? roundMoney(row.displayPrice) : basePrice;
        const compareAtPrice =
          row.compareAtPrice != null && row.compareAtPrice !== ''
            ? roundMoney(row.compareAtPrice)
            : null;

        return {
          id: row.id,
          name: row.name,
          slug: row.slug,
          basePrice,
          fromPriceUnavailable: row.fromPriceUnavailable ?? false,
          displayPrice,
          compareAtPrice,
          discountPercent: productDiscountPercent(displayPrice, compareAtPrice),
          showMrp: productShowMrp(displayPrice, compareAtPrice),
          priceRangeMax: row.priceRangeMax != null ? roundMoney(row.priceRangeMax) : basePrice,
          hasPriceRange: row.priceRangeMax != null && roundMoney(row.priceRangeMax) > basePrice,
          brand: row.brand ?? null,
          avgRating: Number(row.avgRating ?? 0),
          reviewCount: Number(row.reviewCount ?? 0),
          imageUrl: row.imageUrl ?? '',
          stock: shopperStock(row.stock),
          // Enables the product card's quick-add action — without at least one variant id, the
          // card has no id to add to cart and quick-add silently disables itself for every result.
          variants: row.defaultVariant
            ? [{ id: row.defaultVariant.id, stock: shopperStock(row.defaultVariant.stock) }]
            : [],
          vendor: row.vendor,
          categoryId: row.categoryId,
          description: row.description,
          rank: row.rank,
        };
      }),
      pagination: buildPaginationMeta(total, query.page, query.limit),
    };
  }

  async autocomplete(term: string) {
    if (searchableLength(term) < SEARCH_AUTOCOMPLETE_MIN_QUERY_LENGTH) return [];
    return searchRepository.autocomplete(term);
  }
}

export const searchService = new SearchService();
