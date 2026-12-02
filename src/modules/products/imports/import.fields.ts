export const IMPORT_FIELDS = [
  'productKey',
  'name',
  'description',
  'category',
  'secondaryCategories',
  'brand',
  'price',
  'mrp',
  'sku',
  'stock',
  'options',
  'weightGrams',
  'lowStockAt',
  'images',
  'variantImages',
  'tags',
  'highlights',
  'specs',
  'warrantyMonths',
  'warrantyType',
  'hsnCode',
  'seoTitle',
  'seoDescription',
  'deliveryNote',
  'returnNote',
  'codEnabled',
] as const;
export const REQUIRED_IMPORT_FIELDS = ['productKey', 'name', 'description', 'category', 'price', 'sku'] as const;
const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const aliases: Record<string, string> = {
  productname: 'name',
  sellingpriceexgst: 'price',
  mrpincgst: 'mrp',
  weightg: 'weightGrams',
  productid: 'productKey',
  productgroup: 'productKey',
  title: 'name',
  categorypath: 'category',
  baseprice: 'price',
  pricebeforegst: 'price',
  compareatprice: 'mrp',
  variantoptions: 'options',
  imagefilenames: 'images',
  variantimagefilenames: 'variantImages',
};
export function suggestMapping(headers: string[]): Record<string, string> {
  return Object.fromEntries(
    headers.map((header) => [
      header,
      IMPORT_FIELDS.find((field) => normalize(field) === normalize(header)) ?? aliases[normalize(header)] ?? '',
    ]),
  );
}
export const splitImportList = (s: string) =>
  s
    .split('|')
    .map((part) => part.trim())
    .filter(Boolean);
export function importPairs(s: string): Record<string, string> {
  const entries = s
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const at = part.indexOf(':');
      if (at < 1 || !part.slice(at + 1).trim()) throw new Error('Use Name: value; Name: value pairs.');
      return [part.slice(0, at).trim(), part.slice(at + 1).trim()];
    });
  if (new Set(entries.map(([key]) => key!.toLowerCase())).size !== entries.length)
    throw new Error('Duplicate option or specification name.');
  return Object.fromEntries(entries);
}
