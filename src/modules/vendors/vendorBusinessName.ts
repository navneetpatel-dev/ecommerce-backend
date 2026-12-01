import { createHash, randomUUID } from 'node:crypto';
/** Version 1 normalization is mirrored by the migration and covered by parity tests. */
export function businessNameKey(name: string): string {
  return createHash('sha256').update(name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()).digest('hex');
}
export function newVendorSlug(name: string): string {
  const prefix =
    name
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '')
      .slice(0, 72)
      .replace(/-$/, '') || 'store';
  return `${prefix}-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}
