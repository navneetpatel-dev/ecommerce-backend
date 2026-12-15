import { IST_OFFSET_MS } from '@modules/pricing/istCalendar';

export function isExportDateOnly(value: unknown): boolean {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/** Excel serial dates have no timezone, so use the report's IST wall clock. */
export function exportDate(value: unknown): Date | null {
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) return null;
  return isExportDateOnly(value) ? date : new Date(date.getTime() + IST_OFFSET_MS);
}
