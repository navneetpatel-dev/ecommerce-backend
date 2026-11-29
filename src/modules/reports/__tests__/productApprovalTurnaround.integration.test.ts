import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, type CatalogWorld, type Json } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;

/** Turnaround runs from the submission to the moderator's decision, whatever else touches the product. */
describe('product approval turnaround report', { skip: SKIP_ON_DEV_DB }, () => {
  let productId: string;
  before(async () => {
    world = await startCatalogWorld();
    productId = (await world.draftProduct(world.a)).id;
    // A draft that sat for a month before the vendor submitted it.
    await rows(`UPDATE products SET "createdAt" = NOW() - INTERVAL '30 days' WHERE id = :id RETURNING id`, { id: productId });
  });
  after(async () => {
    await world.close();
  });

  const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  async function line(extra = '') {
    const reply = await world.call('GET', `/reports/run/product-approval-tat?from=${day(-2)}&to=${day(1)}&vendorId=${world.a.id}${extra}`, world.admin);
    assert.equal(reply.status, 200, reply.text);
    const list: Json[] = reply.data.rows ?? reply.data;
    const [state] = await rows<{ name: string }>('SELECT name FROM products WHERE id = :id', { id: productId });
    return list.find((row) => row.productName === state!.name);
  }
  const act = async (path: string, who: Parameters<CatalogWorld['call']>[2], body?: unknown) =>
    world.expectStatus(await world.call('POST', `/products/${productId}/${path}`, who, body), 200, path);
  const submittedHoursAgo = (hours: number) =>
    rows(`UPDATE products SET "submittedAt" = NOW() - make_interval(hours => :hours) WHERE id = :id RETURNING id`, { id: productId, hours });

  it('leaves a draft that was never submitted out', async () => {
    assert.equal(await line(), undefined);
  });

  it('shows a waiting product with its submission time and no decision', async () => {
    await act('submit', world.a.owner);
    const row = await line();
    assert.equal(row.status, 'PENDING_APPROVAL');
    assert.ok(Date.now() - new Date(row.submittedAt).getTime() < 60_000, row.submittedAt);
    assert.equal(row.decidedAt, null);
    assert.equal(row.turnaroundHours, null);
    assert.ok(row.vendorName.startsWith('Fixture Store'), row.vendorName);
    assert.ok(row.categoryName.startsWith('Fixture Category'), row.categoryName);
  });

  it('times a rejection, then starts again on resubmission', async () => {
    await submittedHoursAgo(5);
    await act('reject', world.admin, { rejectionNote: 'Blurry photo' });
    assert.equal((await line()).turnaroundHours.toFixed(0), '5');
    await act('submit', world.a.owner);
    assert.equal((await line()).decidedAt, null);
  });

  it('keeps the approval time when the product changes later', async () => {
    await submittedHoursAgo(3);
    await act('approve', world.admin, {});
    const approved = await line('&status=LIVE');
    assert.equal(approved.turnaroundHours.toFixed(0), '3');
    await rows(`UPDATE products SET "updatedAt" = NOW() + INTERVAL '10 hours' WHERE id = :id RETURNING id`, { id: productId });
    assert.equal((await line()).decidedAt, approved.decidedAt);
  });
});
