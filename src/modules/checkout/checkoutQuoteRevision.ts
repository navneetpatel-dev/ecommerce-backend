import { createHmac } from 'node:crypto';
import { env } from '@config/env';
import { AppError } from '@core/errors/AppError';
import { toPaise } from '@modules/pricing/money';
import type { Address } from '@database/models/address.model';
import type { CartItemWithProduct } from '@core/catalog/productRelations';
import { requestedMethod, type priceVendorRows, type VendorPricingRow } from './vendorPricingPlan';

type QuoteTerms = {
  userId: string;
  address: Address;
  paymentMethod: string;
  shippingMethods: Record<string, string>;
  items: CartItemWithProduct[];
  rows: VendorPricingRow[];
  prices: ReturnType<typeof priceVendorRows>['pricedByVendor'];
  couponCodes: string[];
  grandTotal: number;
  walletUsed: number;
  cashback: number;
};

export function checkoutQuoteRevision(terms: QuoteTerms): string {
  const { address, items, prices } = terms;
  const lines = items.map(({ id, quantity, variant }) => [
    id, quantity, variant.id, variant.product.id, variant.product.name,
    Object.entries(variant.attributes ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    toPaise(Number(variant.price)),
  ] as const).sort(([a], [b]) => a.localeCompare(b));
  const vendorPrices = [...terms.rows].sort((a, b) => a.vendorId.localeCompare(b.vendorId)).map(({ vendorId }) => {
    const price = prices[vendorId]!.paise;
    return [
      vendorId,
      requestedMethod(terms.shippingMethods[vendorId]),
      price.shippingChargedPaise,
      [...price.lines].sort((a, b) => a.key.localeCompare(b.key)).map((line) =>
        [line.key, line.taxablePaise, line.tax.total, line.discountPaise],
      ),
    ];
  });
  const payload = [
    terms.userId, address.id, address.updatedAt, terms.paymentMethod, lines, vendorPrices,
    terms.couponCodes, toPaise(terms.grandTotal), toPaise(terms.walletUsed), toPaise(terms.cashback),
  ];
  return createHmac('sha256', env.JWT_SECRET).update(JSON.stringify(payload)).digest('hex');
}

export function assertCheckoutQuote(expected: string | undefined, actual: string): void {
  if (expected === actual) return;
  throw new AppError('Your checkout changed. Review the updated order and place it again.', 409, 'CHECKOUT_QUOTE_CHANGED');
}
