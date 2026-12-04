/**
 * SQL for "this order line matches the search": its product name, or the SKU of the variant
 * bought, using the catalog for older lines. `escapedTerm` must already be a quoted SQL literal.
 */
export const orderItemMatchesSql = (alias: string, escapedTerm: string): string =>
  `(${alias}."productName" ILIKE ${escapedTerm} OR COALESCE(${alias}."catalogSnapshot"->>'sku', (SELECT pv."sku" FROM product_variants pv WHERE pv.id = ${alias}."variantId")) ILIKE ${escapedTerm})`;
