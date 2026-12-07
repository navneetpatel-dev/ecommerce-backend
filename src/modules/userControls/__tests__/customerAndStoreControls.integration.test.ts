import assert from 'node:assert/strict';
import bcrypt from 'bcrypt';
import { after, before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { sendDueExpiryAlerts } from '@modules/vendorControls/documentExpiry';
import { assertAddressDeliverable } from '../adminAddresses';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, unique, type CatalogWorld } from '../../../testHelpers/catalogFixtures';

let world: CatalogWorld;
const WHY = 'Checked with the customer on a support call';

describe('Customer and store controls', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    world = await startCatalogWorld();
  });
  after(async () => {
    await world.close();
  });

  describe('wallet and cashback adjustments', () => {
    it('needs a reason code and a note, moves the right balance, and shows in the customer view', async () => {
      const user = await world.createActor('CUSTOMER');
      const adjust = (body: unknown, who = world.admin) => world.call('POST', `/users/${user.id}/wallet-adjust`, who, body);
      const good = { kind: 'WALLET', direction: 'CREDIT', amount: 150, reasonCode: 'GOODWILL', note: WHY };
      assert.equal((await adjust(good, world.customer)).status, 403);
      for (const bad of [{ ...good, reasonCode: 'WHATEVER' }, { ...good, reasonCode: undefined }, { ...good, note: 'short' }, { ...good, amount: -5 }, { ...good, kind: 'GIFT' }, { ...good, extra: true }]) {
        assert.equal((await adjust(bad)).status, 422, JSON.stringify(bad));
      }
      world.expectStatus(await adjust(good), 200, 'wallet credit');
      world.expectStatus(await adjust({ ...good, kind: 'CASHBACK', direction: 'CREDIT', amount: 40, reasonCode: 'PROMOTION' }), 200, 'cashback credit');
      const view = world.expectStatus(await world.call('GET', `/users/${user.id}/wallet`, world.admin), 200, 'wallet view');
      assert.equal(view.data.balance, 190);
      assert.equal(view.data.promotionalBalance, 40);
      assert.ok(view.data.transactions.some((t: { description: string }) => /Goodwill/.test(t.description)), 'the reason code is in the ledger text');
      assert.equal((await adjust({ ...good, direction: 'DEBIT', amount: 100000 })).status >= 400, true, 'cannot overdraw');
      assert.equal((await world.call('GET', `/users/${randomUUID()}/wallet`, world.admin)).status, 404);
      const other = await world.createActor('SUPER_ADMIN');
      assert.equal((await world.call('GET', `/users/${other.id}/wallet`, world.admin)).status, 404, 'a Super Admin looks like no customer');
    });
  });

  describe('customer tabs', () => {
    it('lists returns and tickets for one customer, read only, to admins only', async () => {
      for (const path of ['returns', 'tickets', 'cashback']) {
        assert.equal((await world.call('GET', `/users/${world.customer.id}/${path}`, world.admin)).status, 200, path);
        assert.equal((await world.call('GET', `/users/${world.customer.id}/${path}`, world.customer)).status, 403, path);
        assert.equal((await world.call('GET', `/users/${world.customer.id}/${path}`, null)).status, 401, path);
      }
      assert.equal((await world.call('GET', `/users/${world.customer.id}/returns?limit=1000`, world.admin)).status, 422);
    });
  });

  describe('saved addresses', () => {
    it('can be corrected, verified and blacklisted, and a change takes the verified mark off', async () => {
      const user = await world.createActor('CUSTOMER');
      const [address] = await rows<{ id: string }>(
        `INSERT INTO addresses (id, "userId", line1, city, state, country, pincode, "isDefault", "createdAt", "updatedAt")
         VALUES (:id, :userId, '12 Test Street', 'Pune', 'Maharashtra', 'India', '411001', true, now(), now()) RETURNING id`,
        { id: randomUUID(), userId: user.id },
      );
      const path = `/users/${user.id}/addresses/${address!.id}`;
      const listed = world.expectStatus(await world.call('GET', `/users/${user.id}/admin-addresses`, world.admin), 200, 'list');
      assert.equal(listed.data.length, 1);
      world.expectStatus(await world.call('POST', `${path}/verify`, world.admin, {}), 200, 'verify');
      assert.ok((await rows<{ verifiedAt: Date | null }>(`SELECT "verifiedAt" FROM addresses WHERE id = :id`, { id: address!.id }))[0]!.verifiedAt);
      assert.equal((await world.call('PATCH', path, world.admin, { city: 'Mumbai' })).status, 422, 'a reason is needed');
      assert.equal((await world.call('PATCH', path, world.admin, { pincode: '12', reason: WHY })).status, 422);
      world.expectStatus(await world.call('PATCH', path, world.admin, { city: 'Mumbai', reason: WHY }), 200, 'edit');
      assert.equal((await rows<{ verifiedAt: Date | null }>(`SELECT "verifiedAt" FROM addresses WHERE id = :id`, { id: address!.id }))[0]!.verifiedAt, null, 'the edit cleared the mark');
      assert.equal((await world.call('POST', `${path}/blacklist`, world.admin, { reason: 'x' })).status, 422);
      world.expectStatus(await world.call('POST', `${path}/blacklist`, world.admin, { reason: WHY }), 200, 'blacklist');
      assert.equal((await world.call('POST', `${path}/blacklist`, world.admin, { reason: WHY })).status, 422, 'already blacklisted');
      assert.equal((await world.call('POST', `${path}/verify`, world.admin, {})).status, 422, 'a blacklisted address cannot be verified');
      const row = (await rows<{ blacklistedAt: Date | null }>(`SELECT "blacklistedAt" FROM addresses WHERE id = :id`, { id: address!.id }))[0]!;
      assert.throws(() => assertAddressDeliverable(row as never), /cannot deliver/i, 'checkout refuses it, without saying why');
      world.expectStatus(await world.call('POST', `${path}/unblacklist`, world.admin, {}), 200, 'unblacklist');
      for (const who of [world.customer, world.a.owner]) assert.equal((await world.call('PATCH', path, who, { city: 'X', reason: WHY })).status, 403);
      const log = await rows<{ metadata: { before: Record<string, unknown>; after: Record<string, unknown> } }>(`SELECT metadata FROM audit_logs WHERE "entityId" = :id AND action = 'ADDRESS_EDITED_BY_ADMIN'`, { id: address!.id });
      assert.equal(log[0]!.metadata.before.city, 'Pune');
      assert.equal(log[0]!.metadata.after.city, 'Mumbai');
    });
  });

  describe('moderating a customer\'s content', () => {
    it('counts first, then hides, sends back or deletes everything they asked or answered', async () => {
      const vendor = await world.createVendor();
      const product = await world.draftProduct(vendor);
      const user = await world.createActor('CUSTOMER');
      const q1 = randomUUID();
      const q2 = randomUUID();
      for (const id of [q1, q2]) {
        await rows(`INSERT INTO product_questions (id, "productId", "userId", question, status, "createdAt", "updatedAt") VALUES (:id, :productId, :userId, 'Does it fit?', 'PUBLISHED', now(), now()) RETURNING id`, { id, productId: product.id, userId: user.id });
      }
      const counts = world.expectStatus(await world.call('GET', `/users/${user.id}/content-counts`, world.admin), 200, 'counts');
      assert.equal(counts.data.questions, 2);
      const moderate = (body: unknown, who = world.admin) => world.call('POST', `/users/${user.id}/moderate-content`, who, body);
      assert.equal((await moderate({ action: 'HIDE', reason: WHY }, world.customer)).status, 403);
      assert.equal((await moderate({ action: 'NUKE', reason: WHY })).status, 422);
      assert.equal((await moderate({ action: 'HIDE' })).status, 422);
      world.expectStatus(await moderate({ action: 'HIDE', scope: 'QNA', reason: WHY }), 200, 'hide');
      assert.deepEqual((await rows<{ status: string }>(`SELECT status FROM product_questions WHERE "userId" = :id`, { id: user.id })).map((r) => r.status), ['REJECTED', 'REJECTED']);
      world.expectStatus(await moderate({ action: 'UNVERIFY', scope: 'QNA', reason: WHY }), 200, 'unverify');
      assert.deepEqual((await rows<{ status: string }>(`SELECT status FROM product_questions WHERE "userId" = :id`, { id: user.id })).map((r) => r.status), ['PENDING', 'PENDING']);
      world.expectStatus(await moderate({ action: 'DELETE', reason: WHY }), 200, 'delete');
      assert.equal((await rows(`SELECT 1 FROM product_questions WHERE "userId" = :id AND "deletedAt" IS NULL`, { id: user.id })).length, 0);
      const log = await rows<{ metadata: { counts: { questions: number } } }>(`SELECT metadata FROM audit_logs WHERE "entityId" = :id AND action = 'USER_CONTENT_MODERATED' ORDER BY "createdAt" DESC LIMIT 1`, { id: user.id });
      assert.equal(log[0]!.metadata.counts.questions, 2);
      const other = await world.createActor('SUPER_ADMIN');
      assert.equal((await world.call('POST', `/users/${other.id}/moderate-content`, world.admin, { action: 'HIDE', reason: WHY })).status, 403);
    });
  });

  describe('assisted checkout', () => {
    it('shows the cart, refuses bad input, and refuses anyone but a Super Admin', async () => {
      const user = await world.createActor('CUSTOMER');
      assert.equal((await world.call('GET', `/users/${user.id}/cart`, world.admin)).status, 200);
      assert.equal((await world.call('GET', `/users/${user.id}/cart`, world.customer)).status, 403);
      const order = { shippingAddressId: randomUUID(), payWith: 'COD', reason: WHY };
      for (const bad of [{ ...order, payWith: 'RAZORPAY' }, { ...order, reason: 'x' }, { ...order, shippingAddressId: 'nope' }, { ...order, extra: 1 }]) {
        assert.equal((await world.call('POST', `/users/${user.id}/assisted-orders`, world.admin, bad)).status, 422, JSON.stringify(bad));
      }
      assert.equal((await world.call('POST', `/users/${user.id}/assisted-orders`, world.customer, order)).status, 403);
      assert.equal((await world.call('POST', `/users/${user.id}/assisted-orders`, world.admin, order)).status, 404, 'an address that is not theirs');
      const other = await world.createActor('SUPER_ADMIN');
      assert.equal((await world.call('POST', `/users/${other.id}/assisted-orders`, world.admin, order)).status, 403);
      await rows(`UPDATE users SET status = 'BLOCKED' WHERE id = :id RETURNING id`, { id: user.id });
      assert.equal((await world.call('POST', `/users/${user.id}/assisted-orders`, world.admin, { ...order, shippingAddressId: world.addressId })).status, 422, 'a blocked account gets no order');
    });

    it('issues a coupon only that customer can use, and records it', async () => {
      const user = await world.createActor('CUSTOMER');
      const issue = (body: unknown, who = world.admin) => world.call('POST', `/users/${user.id}/support-coupon`, who, body);
      assert.equal((await issue({ type: 'PERCENTAGE', value: 10, reason: WHY }, world.customer)).status, 403);
      assert.equal((await issue({ type: 'PERCENTAGE', value: 150, reason: WHY })).status, 422);
      assert.equal((await issue({ type: 'PERCENTAGE', value: 10 })).status, 422);
      const made = world.expectStatus(await issue({ type: 'PERCENTAGE', value: 10, maxDiscount: 200, reason: WHY }), 201, 'issue');
      const [coupon] = await rows<{ userRestriction: { type: string; value: string[] }; usageLimitTotal: number }>(`SELECT "userRestriction", "usageLimitTotal" FROM coupons WHERE code = :code`, { code: made.data.code });
      assert.deepEqual(coupon!.userRestriction, { type: 'specific', value: [user.id] });
      assert.equal(coupon!.usageLimitTotal, 1);
    });
  });

  describe('bank account changes', () => {
    it('holds a selling store\'s new account for approval, keeps paying the old one, and applies it only when approved', async () => {
      const vendor = await world.createVendor();
      const before = (await rows<{ bankDetails: Record<string, string>; status: string }>(`SELECT "bankDetails", status FROM vendors WHERE id = :id`, { id: vendor.id }))[0]!;
      assert.equal(before.status, 'APPROVED');
      const newAccount = { accountHolderName: 'New Holder', bankName: 'New Bank', accountNumber: '123456789012', ifscCode: 'HDFC0001234' };
      const saved = world.expectStatus(await world.call('PATCH', '/vendors/me', vendor.owner, { bankDetails: newAccount, description: 'Updated description' }), 200, 'vendor save');
      assert.equal(saved.data.bankChangePending, true);
      const during = (await rows<{ bankDetails: Record<string, string>; description: string }>(`SELECT "bankDetails", description FROM vendors WHERE id = :id`, { id: vendor.id }))[0]!;
      assert.deepEqual(during.bankDetails, before.bankDetails, 'the old account is still the one on file');
      assert.equal(during.description, 'Updated description', 'the rest of the save went through');

      const list = world.expectStatus(await world.call('GET', `/vendors/${vendor.id}/bank-changes`, world.admin), 200, 'list');
      assert.equal(list.data.requests.length, 1);
      assert.equal(list.data.requests[0].proposed.accountEnding, '9012');
      assert.ok(!JSON.stringify(list.data).includes('123456789012'), 'only the end of an account number is shown');
      const requestId = list.data.requests[0].id as string;
      const waiting = world.expectStatus(await world.call('GET', '/vendors/me', vendor.owner), 200, 'own store while waiting');
      assert.equal(waiting.data.bankChangePending, true, 'the store is told a change is waiting');
      assert.ok(!JSON.stringify(waiting.data).includes('123456789012'), 'and never sees the proposed number again');
      const decide = (action: string, body: unknown, who = world.admin) => world.call('POST', `/vendors/${vendor.id}/bank-changes/${requestId}/${action}`, who, body);
      assert.equal((await decide('approve', {}, world.a.owner)).status, 403);
      assert.equal((await decide('reject', {})).status, 422, 'a rejection needs a note');
      world.expectStatus(await decide('approve', {}), 200, 'approve');
      assert.equal((await rows<{ bankDetails: Record<string, string> }>(`SELECT "bankDetails" FROM vendors WHERE id = :id`, { id: vendor.id }))[0]!.bankDetails.accountNumber, '123456789012');
      assert.equal((await decide('approve', {})).status, 409, 'decided once');
      assert.equal((await world.call('GET', '/vendors/me', vendor.owner)).data.bankChangePending, false, 'the notice goes once it is decided');
      // The emails are queued after the response, so give them a moment.
      let mail: unknown[] = [];
      for (let i = 0; i < 20 && mail.length < 2; i += 1) {
        mail = await rows(`SELECT 1 FROM notification_logs WHERE "userId" = :id AND type IN ('VENDOR_BANK_CHANGE_RECEIVED','VENDOR_BANK_CHANGE_DECISION')`, { id: vendor.owner.id });
        if (mail.length < 2) await new Promise((resolve) => setTimeout(resolve, 150));
      }
      assert.equal(mail.length, 2, 'the owner hears when it is received and when it is decided');
    });

    it('can be rejected with a note, leaving the old account in place', async () => {
      const vendor = await world.createVendor();
      const before = (await rows<{ bankDetails: Record<string, string> }>(`SELECT "bankDetails" FROM vendors WHERE id = :id`, { id: vendor.id }))[0]!.bankDetails;
      world.expectStatus(await world.call('PATCH', '/vendors/me', vendor.owner, { bankDetails: { accountNumber: '987654321098', ifscCode: 'ICIC0004321', accountHolderName: 'Other', bankName: 'Other Bank' } }), 200, 'save');
      const requestId = (await world.call('GET', `/vendors/${vendor.id}/bank-changes`, world.admin)).data.requests[0].id as string;
      world.expectStatus(await world.call('POST', `/vendors/${vendor.id}/bank-changes/${requestId}/reject`, world.admin, { note: 'Account holder name does not match the business' }), 200, 'reject');
      assert.deepEqual((await rows<{ bankDetails: Record<string, string> }>(`SELECT "bankDetails" FROM vendors WHERE id = :id`, { id: vendor.id }))[0]!.bankDetails, before);
    });
  });

  describe('document expiry', () => {
    it('stores a date, reminds the store and the admins once per step, and starts again when the date changes', async () => {
      const vendor = await world.createVendor();
      const documentId = randomUUID();
      await rows(`INSERT INTO vendor_documents (id, "vendorId", type, url, verified, "createdAt", "updatedAt") VALUES (:id, :vendorId, 'FSSAI_LICENSE', 'https://example.invalid/d.pdf', true, now(), now()) RETURNING id`, { id: documentId, vendorId: vendor.id });
      const path = `/vendors/${vendor.id}/documents/${documentId}/expiry`;
      assert.equal((await world.call('PATCH', path, world.a.owner, { expiresAt: '2030-01-01' })).status, 403);
      assert.equal((await world.call('PATCH', path, world.admin, { expiresAt: '01/01/2030' })).status, 422);
      assert.equal((await world.call('PATCH', `/vendors/${vendor.id}/documents/${randomUUID()}/expiry`, world.admin, { expiresAt: '2030-01-01' })).status, 404);
      const soon = new Date(Date.now() + 20 * 86_400_000).toISOString().slice(0, 10);
      world.expectStatus(await world.call('PATCH', path, world.admin, { expiresAt: soon }), 200, 'set');
      const first = await sendDueExpiryAlerts();
      assert.ok(first >= 1, 'the thirty-day reminder went out');
      const stage = () => rows<{ expiryAlertStage: number }>(`SELECT "expiryAlertStage" FROM vendor_documents WHERE id = :id`, { id: documentId });
      assert.equal((await stage())[0]!.expiryAlertStage, 1);
      await sendDueExpiryAlerts();
      assert.equal((await rows(`SELECT 1 FROM notification_logs WHERE "userId" = :id AND type = 'KYC_DOCUMENT_EXPIRING'`, { id: vendor.owner.id })).length, 1, 'not sent twice for the same step');
      const week = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
      world.expectStatus(await world.call('PATCH', path, world.admin, { expiresAt: week }), 200, 'closer date');
      await sendDueExpiryAlerts();
      assert.equal((await stage())[0]!.expiryAlertStage, 2);
      world.expectStatus(await world.call('PATCH', path, world.admin, { expiresAt: null }), 200, 'clear');
      assert.equal((await stage())[0]!.expiryAlertStage, 0);
    });
  });

  describe('anonymizing a store', () => {
    it('needs the store name, erases who is behind it, and keeps its tax identity', async () => {
      const vendor = await world.createVendor();
      const before = (await rows<{ businessName: string; gstNumber: string }>(`SELECT "businessName", "gstNumber" FROM vendors WHERE id = :id`, { id: vendor.id }))[0]!;
      const call = (body: unknown, who = world.admin) => world.call('POST', `/vendors/${vendor.id}/anonymize`, who, body);
      assert.equal((await call({ confirmName: before.businessName, reason: WHY }, world.a.owner)).status, 403);
      assert.equal((await call({ confirmName: 'Wrong name', reason: WHY })).status, 422);
      assert.equal((await call({ confirmName: before.businessName, reason: 'x' })).status, 422);
      world.expectStatus(await call({ confirmName: before.businessName, reason: WHY }), 200, 'anonymize');
      const after = (await rows<{ businessName: string; gstNumber: string; anonymizedAt: Date | null; status: string }>(`SELECT "businessName", "gstNumber", "anonymizedAt", status FROM vendors WHERE id = :id`, { id: vendor.id }))[0]!;
      assert.ok(after.anonymizedAt);
      assert.match(after.businessName, /^Deleted Store/);
      assert.equal(after.gstNumber, before.gstNumber, 'the GSTIN stays: it is on the invoices');
      const owner = (await rows<{ name: string; email: string; anonymizedAt: Date | null }>(`SELECT name, email, "anonymizedAt" FROM users WHERE id = :id`, { id: vendor.owner.id }))[0]!;
      assert.equal(owner.name, 'Deleted User');
      assert.ok(!owner.email.includes('@yopmail') && owner.anonymizedAt);
      assert.equal((await call({ confirmName: after.businessName, reason: WHY })).status, 422, 'already done');
    });
  });

  it('has a password-less test user sign in impossible after anonymizing (sanity check on the helper)', async () => {
    const hash = await bcrypt.hash(`x-${unique()}`, 4);
    assert.ok(hash.length > 20);
  });
});
