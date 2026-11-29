import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, unique, type CatalogWorld, type Json } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;

/**
 * A coupon can drop a piece below its tax band, so it saves more than its face figure. Every
 * place that states the saving says what actually comes off the bill.
 */
describe('a coupon that moves a price into a lower tax band', { skip: SKIP_ON_DEV_DB }, () => {
  const code = `BAND${unique()}`.toUpperCase();
  let categoryId: string;
  before(async () => {
    world = await startCatalogWorld();
    categoryId = (await world.category()).id;
    world.expectStatus(await world.call('POST', '/tax/rules', world.admin,
      { categoryId, gstPercentage: 5, priceBandThreshold: 1000, gstPercentageAbove: 18, reason: 'Set for this test' }), 201, 'rule');
    const product = await world.liveProduct(world.a, { categoryId, price: 1050 });
    world.expectStatus(await world.call('POST', '/coupons/vendor', world.a.owner, {
      code, type: 'PERCENTAGE', value: 10, status: 'ACTIVE',
      startDate: new Date(Date.now() - 1000).toISOString(), endDate: new Date(Date.now() + 86_400_000).toISOString(),
    }), 201, 'coupon');
    await rows(`UPDATE coupons SET status = 'ACTIVE' WHERE code = :code RETURNING id`, { code });
    await rows('DELETE FROM cart_items WHERE "cartId" IN (SELECT id FROM carts WHERE "userId" = :id) RETURNING id', { id: world.customer.id });
    await world.call('DELETE', '/coupons/remove', world.customer);
    world.expectStatus(await world.call('POST', '/cart/items', world.customer, { variantId: product.variantId, quantity: 1 }), 201, 'cart');
  });
  after(async () => {
    await world.call('DELETE', '/coupons/remove', world.customer);
    await rows(`UPDATE coupons SET status = 'ARCHIVED' WHERE code = :code RETURNING id`, { code });
    await rows('DELETE FROM tax_rules WHERE "categoryId" = :categoryId RETURNING id', { categoryId });
    await world.close();
  });

  // ₹1,050 + 18% is ₹1,239.00. 10% off the pre-GST price leaves ₹945 at 5% (₹23.63 twice): the
  // bill is ₹992.26, so ₹246.74 is saved, twice the coupon's ₹123.90 face figure.
  it('states the same, real saving when applying, in the cart and at checkout', async () => {
    const applied = world.expectStatus(await world.call('POST', '/coupons/apply', world.customer, { code }), 200, 'apply').data;
    const cart = (await world.call('GET', '/cart', world.customer)).data as Json;
    const quote = world.expectStatus(await world.call('POST', '/checkout/quote', world.customer, { shippingAddressId: world.addressId }), 200, 'quote').data;
    assert.deepEqual(
      {
        applied: applied.discount,
        cartChip: cart.appliedCoupons[0].discount,
        cartBox: cart.appliedCoupon.discount,
        cartRow: cart.pricingPreview.couponSavings,
        quoteChip: quote.appliedCoupons[0].discount,
        quoteBox: quote.appliedCoupon.discount,
        quoteRow: quote.vendorBreakdowns[0].couponSavings,
        sellerShare: cart.appliedCoupon.vendorDiscountShares[world.a.id],
        billed: Math.round((cart.pricingPreview.itemsTotal - quote.grandTotal) * 100) / 100,
      },
      { applied: 246.74, cartChip: 246.74, cartBox: 246.74, cartRow: 246.74, quoteChip: 246.74, quoteBox: 246.74, quoteRow: 246.74, sellerShare: 246.74, billed: 246.74 },
    );
  });
});
