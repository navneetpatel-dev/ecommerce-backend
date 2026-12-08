import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, type CatalogWorld } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;
type Session = { family: string; device: string; userName?: string };

/** A sign-in with `renewals` tokens in its family, the way rotation leaves them. */
async function signIn(userId: string, family: string, renewals: number, minutesAgo: number) {
  for (let i = 0; i < renewals; i += 1) {
    await rows(
      `INSERT INTO refresh_tokens (id, "userId", "tokenHash", "expiresAt", family, "createdAt", "updatedAt")
       VALUES (:id, :userId, :hash, NOW() + INTERVAL '1 day', :family, NOW() - (:age * INTERVAL '1 minute'), NOW()) RETURNING id`,
      { id: randomUUID(), userId, hash: randomUUID(), family, age: minutesAgo + i },
    );
  }
}

const get = async (path: string) => {
  const reply = world.expectStatus(await world.call('GET', path, world.admin), 200, path);
  const { meta } = JSON.parse(reply.text) as { meta: { pagination: { total: number; totalPages: number } } };
  return { data: reply.data, meta };
};

describe('paged lists on the admin detail pages', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    world = await startCatalogWorld();
  });
  after(async () => {
    await world.close();
  });

  it('pages sessions one per sign-in, newest first, without repeats', async () => {
    const user = await world.createActor('CUSTOMER');
    await rows('DELETE FROM refresh_tokens WHERE "userId" = :id RETURNING id', { id: user.id });
    for (let n = 0; n < 5; n += 1) await signIn(user.id, `fam-${user.id}-${n}`, 4, (n + 1) * 10);
    await rows(`UPDATE refresh_tokens SET "expiresAt" = NOW() - INTERVAL '1 minute' WHERE family = :f RETURNING id`, { f: `fam-${user.id}-4` });

    const seen: string[] = [];
    for (const page of [1, 2]) {
      const reply = await get(`/users/${user.id}/sessions?page=${page}&limit=3`);
      assert.deepEqual({ total: reply.meta.pagination.total, totalPages: reply.meta.pagination.totalPages }, { total: 4, totalPages: 2 });
      seen.push(...(reply.data as Session[]).map((s) => s.family));
    }
    assert.deepEqual(seen, [0, 1, 2, 3].map((n) => `fam-${user.id}-${n}`), 'newest first, each once, the expired one left out');
    assert.equal((await get(`/users/${user.id}/sessions?page=9&limit=3`)).data.length, 0);
    assert.equal((await world.call('GET', `/users/${user.id}/sessions?limit=500`, world.admin)).status, 422);
  });

  it("pages a store's sessions and names whose login each is", async () => {
    const vendor = await world.createVendor();
    await signIn(vendor.owner.id, `fam-${vendor.owner.id}`, 3, 1);
    const reply = await get(`/vendors/${vendor.id}/sessions?page=1&limit=10`);
    const mine = (reply.data as Session[]).filter((s) => s.family === `fam-${vendor.owner.id}`);
    assert.equal(mine.length, 1);
    assert.ok(mine[0]!.userName);
    assert.equal(reply.meta.pagination.total, reply.data.length);
  });

  it('pages the bank-change history past the old limit of 20', async () => {
    const vendor = await world.createVendor();
    for (let n = 0; n < 23; n += 1) {
      await rows(
        `INSERT INTO vendor_bank_change_requests (id, "vendorId", "newBankDetails", status, "createdAt", "updatedAt")
         VALUES (:id, :vendorId, '{}', 'REJECTED', '2026-01-01T00:00:00Z', NOW()) RETURNING id`,
        { id: randomUUID(), vendorId: vendor.id },
      );
    }
    const seen = new Set<string>();
    for (const page of [1, 2, 3]) {
      const reply = await get(`/vendors/${vendor.id}/bank-changes?page=${page}&limit=10`);
      assert.equal(reply.meta.pagination.total, 23);
      for (const request of reply.data.requests as { id: string }[]) seen.add(request.id);
    }
    assert.equal(seen.size, 23, 'rows that share a timestamp are neither repeated nor skipped');
  });

  it('lists only the parts still to be shipped when asked for open ones', async () => {
    const product = await world.liveProduct(world.a, { price: 300, stock: 9 });
    const base = `/users/${world.customer.id}`;
    for (let n = 0; n < 2; n += 1) {
      world.expectStatus(await world.call('POST', `${base}/cart/items`, world.admin, { variantId: product.variantId, quantity: 1, reason: 'Phone order for the customer' }), 200, 'add');
      world.expectStatus(await world.call('POST', `${base}/assisted-orders`, world.admin, { shippingAddressId: world.addressId, payWith: 'COD', reason: 'Phone order for the customer' }), 201, 'order');
    }
    const [part] = await rows<{ id: string }>('SELECT id FROM sub_orders WHERE "vendorId" = :id ORDER BY "createdAt" DESC LIMIT 1', { id: world.a.id });
    await rows(`UPDATE sub_orders SET status = 'DELIVERED' WHERE id = :id RETURNING id`, { id: part!.id });
    const reply = await get(`/suborders?vendorId=${world.a.id}&open=true&page=1&limit=100`);
    const parts = reply.data as { id: string; status: string }[];
    assert.ok(parts.length >= 1);
    assert.ok(parts.every((p) => p.status === 'PENDING' || p.status === 'CONFIRMED'));
    assert.ok(!parts.some((p) => p.id === part!.id));
  });
});
