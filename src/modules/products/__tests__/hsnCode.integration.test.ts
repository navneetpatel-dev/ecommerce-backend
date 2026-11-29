import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { taxService } from '@modules/tax/tax.service';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, unique, type CatalogWorld } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;

/** The HSN is printed on tax invoices, so a product takes the same codes a tax rule does. */
describe('product HSN codes', { skip: SKIP_ON_DEV_DB }, () => {
  let categoryId: string;
  let productId: string;
  before(async () => {
    world = await startCatalogWorld();
    categoryId = (await world.category()).id;
    await rows(
      `INSERT INTO tax_rules (id, "categoryId", "hsnCode", "gstPercentage", "createdAt", "updatedAt")
       VALUES (gen_random_uuid(), :categoryId, '7323', 18, NOW(), NOW()) RETURNING id`,
      { categoryId },
    );
    productId = (await world.draftProduct(world.a, { categoryId })).id;
  });
  after(async () => {
    await rows('DELETE FROM tax_rules WHERE "categoryId" = :categoryId RETURNING id', { categoryId });
    await world.close();
  });

  const body = (hsnCode: string) => ({ categoryId, name: `HSN ${unique()}`, description: 'x', basePrice: 100, hsnCode });

  it('refuses text on create and on update', async () => {
    for (const hsnCode of ['ask me', '<b>12</b> n/a', '12', '12345', '123456789']) {
      const created = await world.call('POST', '/products', world.a.owner, body(hsnCode));
      assert.equal(created.status, 422, `${hsnCode}: ${created.text}`);
      assert.ok(created.error.details.fieldErrors.hsnCode, created.text);
      assert.equal((await world.call('PATCH', `/products/${productId}`, world.a.owner, { hsnCode })).status, 422);
    }
  });

  it('accepts 4, 6 and 8 digits, and blank', async () => {
    for (const hsnCode of ['7323', ' 732393 ', '73239390', '']) {
      const reply = await world.call('PATCH', `/products/${productId}`, world.a.owner, { hsnCode });
      assert.equal(reply.status, 200, `${hsnCode}: ${reply.text}`);
    }
  });

  it('rejects the row in a bulk import', async () => {
    const csv = `categoryId,name,description,basePrice,hsnCode\n${categoryId},HSN ${unique()},x,100,ask me`;
    const form = new FormData();
    form.append('file', new Blob([csv], { type: 'text/csv' }), 'products.csv');
    const res = await fetch(`${world.base}/products/bulk-import`, { method: 'POST', headers: { authorization: `Bearer ${world.a.owner.token}` }, body: form });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    assert.match(text, /HSN code must be 4, 6 or 8 digits/);
  });

  it('invoices under the category code when a stored product code is not one', async () => {
    assert.equal(await taxService.resolveHsnCode({ hsnCode: 'ask me', categoryId }), '7323');
    assert.equal(await taxService.resolveHsnCode({ hsnCode: '732393', categoryId }), '732393');
  });
});
