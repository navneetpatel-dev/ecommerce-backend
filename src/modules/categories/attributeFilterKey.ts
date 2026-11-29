/** The query parameter a filter is chosen by: its name in lower case, "_" between words. */
export function attributeFilterKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
}

/** Query parameters the product and facet listings already read; a filter named like one would clash. */
const RESERVED = new Set(
  [
    'page', 'limit', 'path', 'sort', 'view', 'q', 'search', 'status', 'categoryId', 'vendorId', 'minPrice', 'maxPrice',
    'inStock', 'rating', 'includeDescendants', 'excludeProductId',
  ].map((name) => name.toLowerCase()),
);

export const isReservedFilterName = (name: string): boolean => RESERVED.has(attributeFilterKey(name).replace(/_/g, ''));
