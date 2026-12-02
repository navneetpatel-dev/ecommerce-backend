import { CreateProductSchema, AddVariantSchema } from '../products.dto';
import { importCategory } from './import.category';
import { importPairs, splitImportList } from './import.fields';
import type { ImportGroup, ImportIssue } from './import.types';
export type MappedRow = { line: number; values: Record<string, string> };
const common = [
  'name',
  'description',
  'category',
  'secondaryCategories',
  'brand',
  'mrp',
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
];
export async function buildImportGroup(key: string, rows: MappedRow[]): Promise<ImportGroup> {
  const issues: ImportIssue[] = [];
  const add = (row: MappedRow, field: string, message: string) =>
    issues.push({ line: row.line, sku: row.values.sku, field, value: row.values[field] ?? '', message });
  const values: Record<string, string> = {};
  for (const field of common) {
    const supplied = rows.filter((row) => row.values[field]);
    values[field] = supplied[0]?.values[field] ?? '';
    for (const row of supplied)
      if (row.values[field] !== values[field]) add(row, field, 'Shared product fields must agree; leave later rows blank to inherit.');
  }
  const group: ImportGroup = {
    key,
    category: values.category || '',
    lines: rows.map((r) => r.line),
    name: values.name || key,
    status: 'BLOCKED',
    variants: [],
    images: [],
    issues,
    warnings: [],
    displayPrices: [],
  };
  let categoryId: string | undefined;
  try {
    categoryId = await importCategory(values.category!);
  } catch {
    add(rows[0]!, 'category', 'Choose an active category path (for example home/cookware).');
  }
  for (const row of rows) {
    try {
      const v = row.values;
      const result = AddVariantSchema.safeParse({
        sku: v.sku,
        price: v.price ? Number(v.price) : undefined,
        stock: v.stock ? Number(v.stock) : 0,
        attributes: importPairs(v.options || ''),
        ...(v.weightGrams ? { weightGrams: Number(v.weightGrams) } : {}),
        ...(v.lowStockAt ? { lowStockAt: Number(v.lowStockAt) } : {}),
      });
      if (result.success) group.variants.push(result.data);
      else for (const issue of result.error.issues) add(row, issue.path.join('.'), issue.message);
    } catch {
      add(row, 'options', 'Use distinct Name: value pairs separated by semicolons.');
    }
  }
  try {
    const result = CreateProductSchema.safeParse({
      ...Object.fromEntries(
        common
          .filter(
            (field) =>
              values[field] &&
              !['category', 'secondaryCategories', 'mrp', 'tags', 'highlights', 'specs', 'warrantyMonths', 'codEnabled'].includes(field),
          )
          .map((field) => [field, values[field]]),
      ),
      categoryId,
      secondaryCategoryIds: await Promise.all(splitImportList(values.secondaryCategories || '').map(importCategory)),
      basePrice: group.variants.length ? Math.min(...group.variants.map((v) => v.price)) : undefined,
      ...(values.mrp ? { compareAtPrice: Number(values.mrp) } : {}),
      tags: splitImportList(values.tags || ''),
      highlights: splitImportList(values.highlights || ''),
      specs: importPairs(values.specs || ''),
      ...(values.warrantyMonths ? { warrantyMonths: Number(values.warrantyMonths) } : {}),
      ...(values.codEnabled
        ? { codEnabled: values.codEnabled === 'true' ? true : values.codEnabled === 'false' ? false : values.codEnabled }
        : {}),
    });
    if (result.success) group.product = result.data;
    else for (const issue of result.error.issues) add(rows[0]!, issue.path.join('.'), issue.message);
  } catch {
    add(rows[0]!, 'product', 'Invalid specifications or secondary category paths.');
  }
  return group;
}
