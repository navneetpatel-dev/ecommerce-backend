import { verifyImportImage } from './import.media';
import { extractS3KeyFromUrl } from '@config/s3';
import { parseS3Key } from '@core/s3';
import { ValidationError } from '@core/errors/ValidationError';
import { MAX_PRODUCT_IMAGES } from '@core/constants/product';
import { assertProductMediaUrl, mediaStorage } from '../productMediaRules';
import { assertProductMediaOwnership } from '../productMediaOwnership';
import { splitImportList } from './import.fields';
import type { ImportActor, ImportData, ImportGroup } from './import.types';
import type { MappedRow } from './import.group';
export async function validateImportAssets(id: string, data: ImportData, actor: ImportActor, verifyOnly?: Set<string>) {
  const names = new Set<string>();
  for (const asset of data.assets) {
    if (!asset.filename || asset.filename.length > 255 || /[\\/]/.test(asset.filename) || names.has(asset.filename.toLowerCase()))
      throw new ValidationError('Image filenames must be unique, including letter case. Rename duplicate files.');
    names.add(asset.filename.toLowerCase());
    assertProductMediaUrl(asset.url, 'images', 'images');
    if (mediaStorage.configured()) {
      const key = extractS3KeyFromUrl(asset.url);
      const upload = key ? parseS3Key(key) : null;
      if (upload?.entityId !== id) throw new ValidationError('Use image files uploaded for this import session.');
      if (!verifyOnly || verifyOnly.has(asset.url)) await verifyImportImage(key!);
    }
  }
  await assertProductMediaOwnership(
    data.assets.map((a) => a.url),
    actor,
  );
}
export function matchImportImages(group: ImportGroup, rows: MappedRow[], data: ImportData) {
  const refs = Object.hasOwn(data.imageOverrides, group.key)
    ? data.imageOverrides[group.key]!.map((image) => ({ ...image, line: group.lines[0]! }))
    : rows.flatMap((row) => [
        ...splitImportList(row.values.images || '').map((filename) => ({ filename, line: row.line })),
        ...splitImportList(row.values.variantImages || '').map((filename) => ({ filename, line: row.line, sku: row.values.sku })),
      ]);
  const seen = new Set<string>();
  for (const ref of refs) {
    if ('sku' in ref && typeof ref.sku === 'string' && ref.sku && !group.variants.some((v) => v.sku === ref.sku))
      group.issues.push({ line: ref.line, field: 'variantImages', value: ref.sku, message: 'Image assignment refers to an unknown SKU.' });
    const asset = data.assets.find((a) => a.filename.toLowerCase() === ref.filename.toLowerCase());
    if (!asset)
      group.issues.push({ line: ref.line, field: 'images', value: ref.filename, message: 'Matching image file has not been uploaded.' });
    else {
      const sku = 'sku' in ref && typeof ref.sku === 'string' ? ref.sku : undefined;
      const key = `${asset.filename.toLowerCase()}:${sku ?? ''}`;
      if (!seen.has(key)) {
        group.images.push({ ...asset, ...(sku ? { sku } : {}) });
        seen.add(key);
      }
    }
  }
  if (group.images.length > MAX_PRODUCT_IMAGES)
    group.issues.push({
      line: group.lines[0]!,
      field: 'images',
      value: String(group.images.length),
      message: `At most ${MAX_PRODUCT_IMAGES} images per product.`,
    });
  if (!group.images.length) {
    if (data.allowIncomplete && !refs.length) group.warnings.push('Incomplete draft: add an image before submission.');
    else
      group.issues.push({
        line: group.lines[0]!,
        field: 'images',
        value: '',
        message: 'Upload and assign an image, or explicitly allow incomplete drafts without images.',
      });
  }
}
