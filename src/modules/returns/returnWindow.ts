import type { Transaction } from 'sequelize';
import { resolveReturnWindowForCategory } from '@modules/products/pdpPolicy';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whether a delivered item takes returns, and until when (null: no limit). */
export type ReturnWindow = { allowed: false } | { allowed: true; expiresAt: Date | null };

/** What an order line kept from the sale. */
export type SoldTerms = { returnWindowDays?: number | null; categoryId?: string | null };

/** The terms to freeze on a new order line: its category and that category's window now (0: none). */
export async function soldTerms(
  categoryId: string | null | undefined,
  options: { transaction?: Transaction; defaultDays?: number } = {},
): Promise<{ categoryId: string | null; returnWindowDays: number }> {
  const window = await resolveReturnWindowForCategory(categoryId, options);
  return { categoryId: categoryId ?? null, returnWindowDays: window.returnWindowDays ?? 0 };
}

/**
 * Days an item takes returns for (0: none): as it was sold. A line with no record falls back
 * to the rule of the category it was sold in, or `currentCategoryId` when that is missing too.
 */
export async function soldReturnDays(line: SoldTerms, currentCategoryId?: string | null): Promise<number> {
  if (line.returnWindowDays != null) return line.returnWindowDays;
  return (await soldTerms(line.categoryId ?? currentCategoryId)).returnWindowDays;
}

/**
 * The return window for an order line from when its part was delivered. The one rule both a
 * return request and the order view's "can return" use.
 */
export async function returnWindowFor(
  line: SoldTerms,
  deliveredAt: Date | null | undefined,
  currentCategoryId?: string | null,
): Promise<ReturnWindow> {
  const days = await soldReturnDays(line, currentCategoryId);
  if (days <= 0) return { allowed: false };
  return { allowed: true, expiresAt: deliveredAt ? new Date(deliveredAt.getTime() + days * DAY_MS) : null };
}

export function isWithinReturnWindow(window: ReturnWindow, now: Date = new Date()): boolean {
  return window.allowed && (window.expiresAt == null || now.getTime() <= window.expiresAt.getTime());
}
