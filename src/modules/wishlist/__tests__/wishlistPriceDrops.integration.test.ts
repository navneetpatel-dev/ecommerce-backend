import assert from 'node:assert/strict';
import { after, before, describe, it, mock } from 'node:test';
import { processWishlistDigests } from '@modules/notifications/events/digestEvents';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, type CatalogWorld, type Json } from '../../../testHelpers/catalogFixtures';
import { processWishlistPriceDrops } from '../wishlistPriceDrops';

let world: CatalogWorld;
type Saved = { id: string; variantId: string; name: string };
const saved: Record<'dropped' | 'alsoDropped' | 'risen' | 'archived' | 'soldOut' | 'suspended', Saved> = {} as never;

const logs = (type: string) =>
  rows<{ id: string; referenceId: string; status: string; payload: Json }>(
    'SELECT id, "referenceId", status, payload FROM notification_logs WHERE "userId" = :user AND type = :type ORDER BY "createdAt"',
    { user: world.customer.id, type },
  );
const alertedProducts = async () => (await logs('PRICE_DROP_ALERT')).map((log) => log.referenceId.split(':')[0]).sort();

describe('wishlist price drops', { skip: SKIP_ON_DEV_DB }, () => {
  /** A vendor's price change, approved: it is on sale again at the new price. */
  const setPrice = async (item: Saved, price: number, vendor = world.a) => {
    world.expectStatus(await world.call('PATCH', `/products/variants/${item.variantId}`, vendor.owner, { price }), 200, 'price');
    await world.approve(item.id);
  };

  before(async () => {
    world = await startCatalogWorld();
    await rows('UPDATE users SET "emailMarketingConsent" = true WHERE id = :id RETURNING id', { id: world.customer.id });
    for (const [key, price] of Object.entries({ dropped: 1000, alsoDropped: 2000, risen: 1000, archived: 1000, soldOut: 1000, suspended: 1000 })) {
      const vendor = key === 'suspended' ? world.b : world.a;
      const product = await world.liveProduct(vendor, { price });
      saved[key as keyof typeof saved] = product;
      world.expectStatus(await world.call('POST', '/wishlist/items', world.customer, { productId: product.id }), 201, 'save');
    }
    // 5% off before GST: a real saving that is smaller than the 18% GST.
    await setPrice(saved.dropped, 950);
    await setPrice(saved.alsoDropped, 1900);
    await setPrice(saved.risen, 1040);
    await setPrice(saved.archived, 900);
    await setPrice(saved.soldOut, 900);
    await rows('UPDATE product_variants SET stock = 0 WHERE id = :id RETURNING id', { id: saved.soldOut.variantId });
    await setPrice(saved.suspended, 900, world.b);
    await rows("UPDATE vendors SET status = 'SUSPENDED' WHERE id = :id RETURNING id", { id: world.b.id });
    world.expectStatus(await world.call('POST', `/products/${saved.archived.id}/archive`, world.admin, { reason: 'Archived by the test' }), 200, 'archive');
  });
  after(async () => {
    mock.timers.reset();
    await world.close();
  });

  it('alerts only real drops on things that can be bought, in prices that include GST, across every page', async () => {
    await processWishlistPriceDrops({ pageSize: 50 });
    assert.deepEqual(await alertedProducts(), [saved.dropped.id, saved.alsoDropped.id].sort());
    const mail = (await logs('PRICE_DROP_ALERT')).find((log) => log.referenceId.startsWith(saved.dropped.id))!;
    assert.deepEqual(mail.payload.templateData.details.map((line: Json) => [line.label, line.value]), [
      ['You saved it at', '₹1,180.00'],
      ['Now', '₹1,121.00'],
    ]);
    assert.equal(mail.payload.templateData.price, 1121);
  });

  it('sends a weekly digest of the same drops', async () => {
    await processWishlistDigests();
    const [digest, ...more] = await logs('WISHLIST_DIGEST');
    assert.equal(more.length, 0);
    assert.ok(digest, 'the digest was queued');
    assert.deepEqual(
      digest.payload.templateData.items.map((item: Json) => [item.name, item.meta]).sort(),
      [
        [saved.dropped.name, 'Was ₹1,180.00, now ₹1,121.00'],
        [saved.alsoDropped.name, 'Was ₹2,360.00, now ₹2,242.00'],
      ].sort(),
    );
  });

  it('tells a shopper once about a price, however long it lasts', async () => {
    const before = await logs('PRICE_DROP_ALERT');
    await rows("UPDATE notification_logs SET status = 'FAILED', \"errorCategory\" = 'PERMANENT' WHERE id = :id RETURNING id", { id: before[0]!.id });
    mock.timers.enable({ apis: ['Date'], now: Date.now() + 26 * 60 * 60 * 1000 });
    await processWishlistPriceDrops({ pageSize: 50 });
    mock.timers.reset();
    const nextDay = await logs('PRICE_DROP_ALERT');
    assert.equal(nextDay.length, before.length);
    assert.equal(nextDay[0]!.status, 'FAILED', 'a failed alert is left to the recovery sweep and the admin');

    await setPrice(saved.dropped, 900);
    await processWishlistPriceDrops({ pageSize: 50 });
    assert.equal((await logs('PRICE_DROP_ALERT')).length, before.length + 1, 'a lower price is news again');
  });
});
