import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { istDateString } from '@modules/pricing/istCalendar';
import { ALL_REPORT_DEFINITIONS } from '../definitions';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, unique, type CatalogWorld, type Json } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;

describe('catalog and inventory reports', { skip: SKIP_ON_DEV_DB }, () => {
  let department: { id: string; name: string };
  let shelf: { id: string; name: string };
  let sold: { id: string; name: string; variantId: string };

  before(async () => {
    world = await startCatalogWorld();
    department = await world.category();
    shelf = await world.category({ parentId: department.id });
    const product = await world.liveProduct(world.a, { categoryId: shelf.id, price: 300 });
    sold = { id: product.id, name: product.name, variantId: product.variantId };
    await rows('DELETE FROM cart_items WHERE "cartId" IN (SELECT id FROM carts WHERE "userId" = :id) RETURNING id', { id: world.customer.id });
    await world.call('POST', '/cart/items', world.customer, { variantId: sold.variantId, quantity: 2 });
    world.expectStatus(
      await world.call('POST', '/checkout', world.customer,
        { shippingAddressId: world.addressId, billingAddressId: world.addressId, paymentMethod: 'COD' }, { 'idempotency-key': world.requestId() }),
      201, 'order',
    );
    // Moved to another department after the sale, and not touched for two months.
    const elsewhere = await world.category();
    await rows('UPDATE products SET "categoryId" = :category WHERE id = :id RETURNING id', { category: elsewhere.id, id: sold.id });
    await rows(`UPDATE product_variants SET "updatedAt" = NOW() - INTERVAL '60 days' WHERE id = :id RETURNING id`, { id: sold.variantId });
  });
  after(async () => {
    await world.close();
  });

  const today = istDateString(new Date());
  const yesterday = istDateString(new Date(Date.now() - 86_400_000));
  async function report(type: string, query: string, who = world.admin): Promise<Json[]> {
    const reply = await world.call('GET', `/reports/run/${type}?from=${yesterday}&to=${today}&limit=100&${query}`, who);
    assert.equal(reply.status, 200, `${type}: ${reply.text.slice(0, 300)}`);
    return reply.data.rows ?? reply.data;
  }

  for (const [level, category] of [['the category it was sold in', () => shelf], ['its department', () => department]] as const) {
    it(`both category reports count the sale under ${level}`, async () => {
      const filter = `categoryId=${category().id}`;
      const products = await report('product-performance', filter);
      assert.deepEqual(products.map((row) => [row.productName, row.categoryName, row.qty]), [[sold.name, shelf.name, 2]]);
      const categories = await report('category-performance', filter);
      assert.deepEqual(categories.map((row) => [row.categoryName, row.qty]), [[shelf.name, 2]]);
    });
  }

  for (const [type, who] of [['vendor-inventory', () => world.a.owner], ['platform-inventory', () => world.admin]] as const) {
    it(`${type} lists every variant as it stands, however long ago it changed`, async () => {
      const filter = type === 'platform-inventory' ? `vendorId=${world.a.id}` : '';
      const lines = await report(type, filter, who());
      assert.ok(lines.some((row) => row.variantId === sold.variantId || row.productName === sold.name), JSON.stringify(lines.slice(0, 3)));
    });
  }

  it('finds inventory by department', async () => {
    const [state] = await rows<{ categoryId: string }>('SELECT "categoryId" FROM products WHERE id = :id', { id: sold.id });
    const parent = await world.category();
    await rows('UPDATE categories SET "parentId" = :parent WHERE id = :id RETURNING id', { parent: parent.id, id: state!.categoryId });
    const lines = await report('platform-inventory', `categoryId=${parent.id}`);
    assert.deepEqual(lines.map((row) => row.productName), [sold.name]);
  });

  it('names every report it offers', async () => {
    const offered = (await world.call('GET', '/reports/catalog', world.admin)).data as Json[];
    assert.deepEqual(offered.filter((item) => !item.label).map((item) => item.type), []);
    assert.equal(offered.find((item) => item.type === 'vendor-summary')?.label, 'Vendor summary');
  });

  it('marks every yes/no column, so screens and exports can word it', async () => {
    const filters = {
      from: new Date(yesterday), to: new Date(`${today}T23:59:59.999Z`), page: 1, limit: 5,
      scopedVendorId: world.a.id, vendorId: world.a.id, userId: world.customer.id,
    };
    const unmarked: string[] = [];
    let marked = 0;
    for (const definition of ALL_REPORT_DEFINITIONS) {
      const { rows: lines } = await definition.query(filters);
      for (const column of definition.columns) {
        if (!lines.some((line) => typeof line[column.key] === 'boolean')) continue;
        if (column.format === 'boolean') marked += 1;
        else unmarked.push(`${definition.type}.${column.key}`);
      }
    }
    assert.deepEqual(unmarked, []);
    assert.ok(marked >= 2, 'both inventory reports were read');
  });

  it('says which reports show the present, so no screen offers them a date range', async () => {
    const catalog = async (who = world.admin) =>
      ((await world.call('GET', '/reports/catalog', who)).data as Json[]).filter((item) => item.currentOnly).map((item) => item.type);
    assert.deepEqual((await catalog()).sort(), ['platform-inventory', 'vendor-inventory']);
    assert.deepEqual(await catalog(world.a.owner), ['vendor-inventory']);
  });
});
