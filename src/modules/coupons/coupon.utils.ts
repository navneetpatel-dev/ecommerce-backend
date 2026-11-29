import type { Coupon, CouponConfig } from '@database/models/coupon.model';
import { allocateProportionally, fromPaise, toPaise, roundMoney } from '@modules/pricing/money';
import { lineSubtotal } from '@modules/pricing/displayMoney';

/** Shopper-facing offer name. Internal codes such as CS-COUPON-PLATFORM-10 stay off the cart. */
export function customerCouponName(coupon: {
  code: string;
  type: string;
  value?: number | null;
}): string {
  const value = Number(coupon.value ?? 0);
  const amount = Number.isFinite(value) && value > 0 ? String(roundMoney(value)).replace(/\.00$/, '') : '';
  switch (coupon.type) {
    case 'PERCENTAGE':
      return amount ? `${amount}% off` : 'Percent off';
    case 'FLAT':
      return amount ? `₹${amount} off` : 'Amount off';
    case 'FREE_SHIPPING':
      return 'Free shipping';
    case 'CASHBACK':
      // Set in rupees, like a flat discount.
      return amount ? `₹${amount} cashback` : 'Cashback';
    case 'BOGO':
      return 'Buy one, get one';
    case 'TIERED':
      return 'Tiered discount';
    case 'BUNDLE':
      return amount ? `₹${amount} off bundle` : 'Bundle discount';
    default:
      return 'Discount';
  }
}

export type CartLineForCoupon = {
  productId: string;
  variantId?: string;
  categoryId: string | null;
  /** `categoryId` and its parents (see `withCategoryLineage`); coupon category rules match any. */
  categoryLineage?: string[];
  vendorId: string | null;
  unitPrice: number;
  quantity: number;
  weightGrams?: number | null;
  /** When false, line is excluded from coupon eligibility (customerVisible gate). */
  isCustomerVisible?: boolean;
  /**
   * The line's value as the customer sees it, in paise, when it is not simply
   * `unitPrice × quantity`: GST is billed per line, so a line can differ by a paisa from
   * its per-piece price times the quantity.
   */
  lineAmountPaise?: number;
};

export { roundMoney };

/** Distribute totalDiscount across vendors in paise; remainder on largest share. */
export function prorateDiscount(
  totalDiscount: number,
  vendorSubtotals: Record<string, number>,
): Record<string, number> {
  const ids = Object.keys(vendorSubtotals);
  const result: Record<string, number> = {};
  for (const id of ids) result[id] = 0;

  const totalPaise = toPaise(totalDiscount);
  if (totalPaise <= 0 || ids.length === 0) return result;

  const weights = ids.map((id) => toPaise(vendorSubtotals[id] ?? 0));
  const allocated = allocateProportionally(totalPaise, weights);
  ids.forEach((id, i) => {
    result[id] = fromPaise(allocated[i] ?? 0);
  });
  return result;
}

export function lineAmount(line: CartLineForCoupon): number {
  if (line.lineAmountPaise != null) return fromPaise(line.lineAmountPaise);
  return lineSubtotal(line.unitPrice, line.quantity);
}

/**
 * Pre-discount value of the given lines, summed in paise. Float sums drift
 * (0.70 + 0.10 = 0.7999…), which would fail an exact min-order-value check.
 */
export function linesSubtotal(lines: CartLineForCoupon[]): number {
  return fromPaise(lines.reduce((sum, line) => sum + toPaise(lineAmount(line)), 0));
}

/** Whether the line sits in one of these categories, or in a subcategory of one. */
function inCategories(line: CartLineForCoupon, categoryIds: string[]): boolean {
  const own = line.categoryLineage ?? (line.categoryId ? [line.categoryId] : []);
  return own.some((id) => categoryIds.includes(id));
}

export function isLineExcluded(
  line: CartLineForCoupon,
  excluded: { productIds?: string[]; categoryIds?: string[] } | null | undefined,
): boolean {
  if (!excluded) return false;
  if (excluded.productIds?.includes(line.productId)) return true;
  if (excluded.categoryIds && inCategories(line, excluded.categoryIds)) return true;
  return false;
}

export function filterEligibleLines(coupon: Coupon, lines: CartLineForCoupon[]): CartLineForCoupon[] {
  const scope = coupon.applicableScope ?? { type: 'all', ids: [] };
  const scopeType = (scope.type || 'all').toLowerCase();
  const ids = (scope.ids ?? []).map(String);
  const config = (coupon.config ?? {}) as CouponConfig;
  const bundleIds = (config.bundleProductIds ?? []).map(String);

  return lines.filter((line) => {
    if (line.isCustomerVisible === false) return false;
    if (isLineExcluded(line, coupon.excludedItems)) return false;

    if (coupon.vendorId && line.vendorId !== coupon.vendorId) return false;

    if (coupon.type === 'BUNDLE' && bundleIds.length > 0 && !bundleIds.includes(line.productId)) {
      return false;
    }

    switch (scopeType) {
      case 'all':
        return true;
      case 'vendor':
        return !!line.vendorId && (ids.length === 0 ? line.vendorId === coupon.vendorId : ids.includes(line.vendorId));
      case 'product':
        return ids.includes(line.productId);
      case 'category':
        return inCategories(line, ids);
      default:
        return true;
    }
  });
}

function resolveTier(coupon: Coupon): Array<{ minSubtotal: number; percent: number }> {
  const config = (coupon.config ?? {}) as CouponConfig;
  if (Array.isArray(config.tiers) && config.tiers.length > 0) {
    return config.tiers
      .map((tier) => ({
        minSubtotal: Number(tier.minSubtotal) || 0,
        percent: Number(tier.percent) || 0,
      }))
      .filter((tier) => tier.percent > 0)
      .sort((a, b) => a.minSubtotal - b.minSubtotal);
  }
  const percent = Number(coupon.value ?? 0);
  if (percent <= 0) return [];
  return [{ minSubtotal: Number(coupon.minOrderValue ?? 0), percent }];
}

export function computeTypeDiscount(
  coupon: Coupon,
  eligibleLines: CartLineForCoupon[],
  shippingTotal: number,
): { discount: number; cashbackAmount: number; freeShipping: boolean; configInvalid?: boolean } {
  const eligibleSubtotal = linesSubtotal(eligibleLines);
  const value = Number(coupon.value ?? 0);
  const cap = coupon.maxDiscountCap != null ? Number(coupon.maxDiscountCap) : Infinity;
  const config = (coupon.config ?? {}) as CouponConfig;

  switch (coupon.type) {
    case 'PERCENTAGE': {
      const raw = (eligibleSubtotal * value) / 100;
      return { discount: roundMoney(Math.min(raw, cap, eligibleSubtotal)), cashbackAmount: 0, freeShipping: false };
    }
    case 'FLAT': {
      return { discount: roundMoney(Math.min(value, eligibleSubtotal, cap)), cashbackAmount: 0, freeShipping: false };
    }
    case 'FREE_SHIPPING': {
      return {
        discount: roundMoney(Math.min(shippingTotal, cap === Infinity ? shippingTotal : cap)),
        cashbackAmount: 0,
        freeShipping: true,
      };
    }
    case 'CASHBACK': {
      const cashback = roundMoney(Math.min(value, eligibleSubtotal, cap));
      return { discount: 0, cashbackAmount: cashback, freeShipping: false };
    }
    case 'BOGO': {
      const units: number[] = [];
      for (const line of eligibleLines) {
        for (let i = 0; i < line.quantity; i++) units.push(Number(line.unitPrice));
      }
      units.sort((a, b) => a - b);
      const freeCount = Math.floor(units.length / 2);
      const discount = units.slice(0, freeCount).reduce((s, p) => s + p, 0);
      return { discount: roundMoney(Math.min(discount, cap)), cashbackAmount: 0, freeShipping: false };
    }
    case 'TIERED': {
      const tiers = resolveTier(coupon);
      if (tiers.length === 0) {
        return { discount: 0, cashbackAmount: 0, freeShipping: false, configInvalid: true };
      }
      let matchedPercent = 0;
      for (const tier of tiers) {
        if (eligibleSubtotal >= tier.minSubtotal) {
          matchedPercent = tier.percent;
        }
      }
      if (matchedPercent <= 0) {
        return { discount: 0, cashbackAmount: 0, freeShipping: false };
      }
      const raw = (eligibleSubtotal * matchedPercent) / 100;
      return {
        discount: roundMoney(Math.min(raw, cap, eligibleSubtotal)),
        cashbackAmount: 0,
        freeShipping: false,
      };
    }
    case 'BUNDLE': {
      const bundleIds = (config.bundleProductIds ?? []).map(String);
      if (bundleIds.length === 0) {
        return { discount: 0, cashbackAmount: 0, freeShipping: false, configInvalid: true };
      }
      const present = new Set(eligibleLines.map((line) => line.productId));
      const allPresent = bundleIds.every((id) => present.has(id));
      if (!allPresent) {
        return { discount: 0, cashbackAmount: 0, freeShipping: false };
      }
      return {
        discount: roundMoney(Math.min(value, eligibleSubtotal, cap)),
        cashbackAmount: 0,
        freeShipping: false,
      };
    }
    default:
      return { discount: 0, cashbackAmount: 0, freeShipping: false };
  }
}

export function vendorEligibleSubtotals(
  eligibleLines: CartLineForCoupon[],
): Record<string, number> {
  const paiseByVendor: Record<string, number> = {};
  for (const line of eligibleLines) {
    const key = line.vendorId || 'platform';
    paiseByVendor[key] = (paiseByVendor[key] ?? 0) + toPaise(lineAmount(line));
  }
  return Object.fromEntries(
    Object.entries(paiseByVendor).map(([key, paise]) => [key, fromPaise(paise)]),
  );
}

/** One applied coupon's per-vendor shares, for `capStackedCouponShares`. */
export type StackedCouponShares = {
  /** A platform-wide coupon (not a vendor's own). */
  platform: boolean;
  /** FREE_SHIPPING: its shares are shipping discount, not merchandise. */
  freeShipping: boolean;
  shares: Record<string, number>;
};

/**
 * Stacked coupons are each worked out on the full price, so together they can come to
 * more than a vendor's items (or shipping) cost. Pricing caps the discount a vendor's
 * part gets at its subtotal; this caps each coupon's shares the same way, so what is
 * recorded (the order's discount, each coupon's redemption, who funds it) is what was
 * actually given. A vendor's own coupon applies first; a platform coupon gets what is
 * left. Returns each coupon's capped shares, in input order.
 */
export function capStackedCouponShares(
  coupons: StackedCouponShares[],
  merchandiseByVendor: Record<string, number>,
  shippingByVendor?: Record<string, number>,
): Array<Record<string, number>> {
  const capped = coupons.map((coupon) => ({ ...coupon.shares }));
  const order = coupons
    .map((coupon, index) => ({ coupon, index }))
    .sort((a, b) => Number(a.coupon.platform) - Number(b.coupon.platform));
  for (const freeShipping of [false, true]) {
    const limits = freeShipping ? shippingByVendor : merchandiseByVendor;
    if (!limits) continue;
    const remaining: Record<string, number> = Object.fromEntries(
      Object.entries(limits).map(([vendorId, amount]) => [vendorId, toPaise(amount)]),
    );
    for (const { coupon, index } of order) {
      if (coupon.freeShipping !== freeShipping) continue;
      for (const [vendorId, share] of Object.entries(coupon.shares)) {
        const left = remaining[vendorId] ?? 0;
        const givenPaise = Math.min(toPaise(share), left);
        remaining[vendorId] = left - givenPaise;
        capped[index]![vendorId] = fromPaise(givenPaise);
      }
    }
  }
  return capped;
}

export { couponsReplacedBy, generateCouponCode } from './couponCodes';
