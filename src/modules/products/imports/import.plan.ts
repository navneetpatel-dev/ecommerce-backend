import { ValidationError } from '@core/errors/ValidationError';
import { IMPORT_FIELDS, REQUIRED_IMPORT_FIELDS } from './import.fields';
import { buildImportGroup, type MappedRow } from './import.group';
import { validateImportGroup } from './import.validation';
import { matchImportImages } from './import.images';
import type { ImportData } from './import.types';
export async function planImport(data: ImportData, vendorId: string) {
  const mapped = Object.values(data.mapping).filter(Boolean);
  if (mapped.some((field) => !IMPORT_FIELDS.includes(field as (typeof IMPORT_FIELDS)[number])) || new Set(mapped).size !== mapped.length)
    throw new ValidationError('Each import field must map to one column.');
  if (Object.keys(data.mapping).some((header) => !data.source.headers.includes(header)))
    throw new ValidationError('Mapping contains a column outside this file.');
  for (const field of REQUIRED_IMPORT_FIELDS) if (!mapped.includes(field)) throw new ValidationError(`Map the required ${field} column.`);
  const rows: MappedRow[] = data.source.rows.map((row) => ({
    line: row.line,
    values: Object.fromEntries(
      data.source.headers.flatMap((header, index) => (data.mapping[header] ? [[data.mapping[header], row.cells[index] ?? '']] : [])),
    ),
  }));
  const grouped = new Map<string, MappedRow[]>();
  for (const row of rows) {
    const key = row.values.productKey || `__missing_line_${row.line}`;
    grouped.set(key, [...(grouped.get(key) ?? []), row]);
  }
  const completed = data.groups.filter((group) => group.status === 'CREATED');
  const groups = [...completed];
  for (const [key, records] of grouped) {
    if (completed.some((group) => group.key === key)) continue;
    const group = await buildImportGroup(key, records);
    if (!records[0]!.values.productKey || key.length > 100)
      group.issues.push({
        line: records[0]!.line,
        field: 'productKey',
        value: key,
        message: 'Supply a stable product group key up to 100 characters.',
      });
    matchImportImages(group, records, data);
    await validateImportGroup(group, vendorId);
    groups.push(group);
  }
  const names = new Set<string>(),
    skus = new Set<string>();
  for (const group of groups) {
    if (group.status === 'CREATED') continue;
    const name = group.name.toLowerCase();
    if (names.has(name))
      group.issues.push({
        line: group.lines[0]!,
        field: 'name',
        value: group.name,
        message: 'Another product group in this file has this name.',
      });
    names.add(name);
    for (const variant of group.variants) {
      if (skus.has(variant.sku))
        group.issues.push({ line: group.lines[0]!, field: 'sku', value: variant.sku, message: 'SKU occurs in another product group.' });
      skus.add(variant.sku);
    }
    group.status = group.issues.length ? 'BLOCKED' : 'READY';
  }
  if (groups.length > 500 || groups.reduce((sum, group) => sum + group.variants.length, 0) > 500)
    throw new ValidationError(
      'A session supports at most 500 variants, including drafts already created. Start a new import for additional products.',
    );
  data.groups = groups;
  const used = new Set(groups.flatMap((group) => group.images.map((image) => image.filename.toLowerCase())));
  data.unusedAssets = data.assets.filter((asset) => !used.has(asset.filename.toLowerCase())).map((asset) => asset.filename);
  data.revision++;
}
