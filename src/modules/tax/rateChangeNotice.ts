import { Op } from 'sequelize';
import { logger } from '@core/logger';
import { PRODUCT_STATUS } from '@core/constants/statuses';
import { Category } from '@database/models/category.model';
import { Product } from '@database/models/product.model';
import { User } from '@database/models/user.model';
import { notificationsService } from '@modules/notifications/notifications.service';
import { inr } from '@modules/notifications/templates/blocks';
import { fromPaise } from '@modules/pricing/money';
import type { GstRateRule } from './gstPricing';
import { categoryRateRules } from './mrpImpact';

/** How many listings an email names per category before it only counts the rest. */
const NAMED_LISTINGS = 5;

const rate = (rule: GstRateRule | undefined): string => {
  if (!rule) return '0%';
  const band = rule.gstPriceBand;
  return band
    ? `${rule.gstPercentage}% (${band.gstPercentageAbove}% above ${inr(fromPaise(band.thresholdPaise))})`
    : `${rule.gstPercentage}%`;
};

type ChangedRate = { was: GstRateRule | undefined; now: GstRateRule };

/** The categories whose GST differs between two sets of rules. */
function changedRates(before: Map<string, GstRateRule>, after: Map<string, GstRateRule>): Map<string, ChangedRate> {
  const changed = new Map<string, ChangedRate>();
  for (const [categoryId, now] of after) {
    const was = before.get(categoryId);
    if (rate(was) !== rate(now)) changed.set(categoryId, { was, now });
  }
  return changed;
}

/** One email per vendor with listings on sale, paused or waiting in the re-rated categories. */
async function tellVendors(changed: Map<string, ChangedRate>, reason: string): Promise<void> {
  const ids = [...changed.keys()];
  const listings = await Product.findAll({
    where: {
      categoryId: { [Op.in]: ids },
      status: { [Op.in]: [PRODUCT_STATUS.LIVE, PRODUCT_STATUS.PAUSED, PRODUCT_STATUS.PENDING_APPROVAL] },
      vendorId: { [Op.ne]: null },
    },
    attributes: ['vendorId', 'categoryId', 'name'],
    order: [['name', 'ASC']],
  });
  if (!listings.length) return;
  const categories = await Category.findAll({ where: { id: { [Op.in]: ids } }, attributes: ['id', 'name'] });
  const categoryName = new Map(categories.map((row) => [row.id, row.name] as const));

  const byVendor = new Map<string, Map<string, string[]>>();
  for (const listing of listings) {
    const byCategory = byVendor.get(listing.vendorId!) ?? new Map<string, string[]>();
    byCategory.set(listing.categoryId, [...(byCategory.get(listing.categoryId) ?? []), listing.name]);
    byVendor.set(listing.vendorId!, byCategory);
  }

  const changedAt = Date.now();
  for (const [vendorId, byCategory] of byVendor) {
    const details = [...byCategory].map(([categoryId, names]) => {
      const { was, now } = changed.get(categoryId)!;
      const rest = names.length - NAMED_LISTINGS;
      const named = names.slice(0, NAMED_LISTINGS).join(', ') + (rest > 0 ? ` and ${rest} more` : '');
      return { label: categoryName.get(categoryId) ?? 'Category', value: `${rate(was)} → ${rate(now)} · ${named}` };
    });
    const count = [...byCategory.values()].reduce((sum, names) => sum + names.length, 0);
    for (const user of await User.findAll({ where: { vendorId }, attributes: ['id'] })) {
      await notificationsService.enqueue({
        userId: user.id,
        type: 'VENDOR_TAX_RATE_CHANGED',
        referenceType: 'TaxRule',
        referenceId: `${changedAt}:${user.id}`,
        templateData: { count, reason, details },
      });
    }
  }
}

const failed = (error: unknown) =>
  logger.error('Telling vendors about a tax rate change failed', { reason: error instanceof Error ? error.message : error });

/**
 * Runs a change to the tax rules and then tells the vendors whose listings it re-rates. The rates
 * are compared at once; the emails go out afterwards, and never hold up or fail the change.
 */
export async function withRateChangeNotice<T>(reason: string, change: () => Promise<T>): Promise<T> {
  const before = await categoryRateRules();
  const result = await change();
  try {
    const changed = changedRates(before, await categoryRateRules());
    if (changed.size) void tellVendors(changed, reason).catch(failed);
  } catch (error) {
    failed(error);
  }
  return result;
}
