import { parseCsvRecords } from '@core/csv/parseCsv';
import { ValidationError } from '@core/errors/ValidationError';

/** The columns a bulk import file may have: the product, one option of it, and its pictures. */
export const BULK_IMPORT_CSV_FIELDS = [
  'categoryId',
  /** Instead of an id: the category's address, e.g. `home/cookware`. */
  'category',
  /** Other categories to list it in, by address, separated by "|". */
  'secondaryCategories',
  'name',
  'description',
  'basePrice',
  'compareAtPrice',
  'brand',
  /** Separated by "|". */
  'tags',
  'highlights',
  /** "Name: value" pairs separated by ";". */
  'specs',
  'warrantyMonths',
  'warrantyType',
  'hsnCode',
  'seoTitle',
  'seoDescription',
  'videoUrl',
  'sizeChartUrl',
  'codEnabled',
  /** With a SKU, the row also adds that option (priced at basePrice). */
  'sku',
  'stock',
  /** "Name: value" pairs separated by ";", e.g. "Colour: Red; Size: M". */
  'variantOptions',
  'weightGrams',
  'lowStockAt',
  /** Pictures already uploaded to the shop, separated by "|"; the first is the main one. */
  'imageUrls',
] as const;

const NUMERIC_FIELDS = new Set(['basePrice', 'compareAtPrice', 'warrantyMonths', 'stock', 'weightGrams', 'lowStockAt']);
const BOOLEAN_FIELDS = new Set(['codEnabled']);
const LIST_FIELDS = new Set(['tags', 'highlights', 'secondaryCategories', 'imageUrls']);
const PAIR_FIELDS = new Set(['specs', 'variantOptions']);

export type BulkImportCsvRow = Record<string, unknown>;

const list = (raw: string) =>
  raw
    .split('|')
    .map((part) => part.trim())
    .filter(Boolean);

/** "Name: value; Name: value"; a part without a name and a value is kept so validation can refuse it. */
const pairs = (raw: string): Record<string, string> =>
  Object.fromEntries(
    raw
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const colon = part.indexOf(':');
        return colon < 0 ? [part, ''] : [part.slice(0, colon).trim(), part.slice(colon + 1).trim()];
      }),
  );

function cellValue(header: string, raw: string): unknown {
  if (NUMERIC_FIELDS.has(header)) return Number.isNaN(Number(raw)) ? raw : Number(raw);
  if (BOOLEAN_FIELDS.has(header)) {
    const value = raw.toLowerCase();
    if (value === 'true' || value === '1') return true;
    if (value === 'false' || value === '0') return false;
    return raw; // Invalid tokens must reach the boolean schema, rather than becoming false.
  }
  if (LIST_FIELDS.has(header)) return list(raw);
  return PAIR_FIELDS.has(header) ? pairs(raw) : raw;
}

/**
 * Parses CSV text into row objects keyed by header name, typed per column. A column the import
 * does not know is refused: dropping it would lose what the seller typed without saying so.
 */
export function parseProductsCsv(text: string): BulkImportCsvRow[] {
  const [header, ...lines] = parseCsvRecords(text);
  if (!header) return [];
  const headers = header.cells;

  const names = headers.map((header) => header.trim());
  const duplicate = [...new Set(names.filter((name, index) => name && names.indexOf(name) !== index))];
  if (duplicate.length) throw new ValidationError(`Duplicate CSV columns: ${duplicate.join(', ')}.`);

  const allowed = new Set<string>(BULK_IMPORT_CSV_FIELDS);
  const unknown = headers.map((header) => header.trim()).filter((header) => header && !allowed.has(header));
  if (unknown.length) {
    throw new ValidationError(
      `Unknown column${unknown.length > 1 ? 's' : ''} ${unknown.join(', ')}. The columns are: ${BULK_IMPORT_CSV_FIELDS.join(', ')}.`,
    );
  }

  return lines.map(({ cells, line }) => {
    if (cells.length !== headers.length)
      throw new ValidationError(`Invalid CSV at line ${line}: expected ${headers.length} columns, received ${cells.length}.`);
    const row: BulkImportCsvRow = {};
    headers.forEach((header, index) => {
      const raw = cells[index]?.trim() ?? '';
      const name = header.trim();
      if (name && raw !== '') row[name] = cellValue(name, raw); // blank: defaults and required-field errors apply
    });
    Object.defineProperty(row, 'sourceLine', { value: line, enumerable: false });
    return row;
  });
}
