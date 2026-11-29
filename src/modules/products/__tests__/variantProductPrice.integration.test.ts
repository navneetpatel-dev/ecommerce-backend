import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { ERROR_MESSAGES } from '@core/constants/errors';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, type CatalogWorld } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;

/** A product with variants lists their lowest price: a price of its own cannot be saved. */
describe('the price of a product with variants', { skip: SKIP_ON_DEV_DB }, () => {
  let productId: string;
  before(async () => {
    world = await startCatalogWorld();
    productId = (await world.draftProduct(world.a, { price: 100 })).id;
  });
  after(async () => {
    await world.close();
  });

  const stored = async () => Number((await rows<{ basePrice: string }>('SELECT "basePrice" FROM products WHERE id = :id', { id: productId }))[0]!.basePrice);

  it('refuses a different one and says where the price comes from', async () => {
    const reply = await world.call('PATCH', `/products/${productId}`, world.a.owner, { basePrice: 555, brand: 'Acme' });
    assert.equal(reply.status, 422, reply.text);
    assert.deepEqual(reply.error.details.fieldErrors.basePrice, [ERROR_MESSAGES.PRODUCT_PRICE_FROM_VARIANTS]);
    assert.equal(await stored(), 100);
  });

  it('accepts the form sending the same price back', async () => {
    world.expectStatus(await world.call('PATCH', `/products/${productId}`, world.a.owner, { basePrice: 100, brand: 'Acme' }), 200, 'same');
  });

  it('still prices a product that has no variants', async () => {
    const bare = world.expectStatus(
      await world.call('POST', '/products', world.a.owner, { categoryId: (await world.category()).id, name: `Bare ${productId}`, description: 'x', basePrice: 50 }),
      201, 'create',
    ).data;
    const reply = await world.call('PATCH', `/products/${bare.id}`, world.a.owner, { basePrice: 75 });
    assert.equal(reply.status, 200, reply.text);
    assert.equal(Number(reply.data.basePrice), 75);
  });
});
