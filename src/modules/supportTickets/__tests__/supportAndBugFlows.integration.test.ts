import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { SKIP_ON_DEV_DB, rows, startCatalogWorld, type CatalogWorld } from '../../../testHelpers/catalogFixtures';
import { supportTicketsService } from '../supportTickets.service';

let world: CatalogWorld;

describe('seller, admin and customer support workflows', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => { world = await startCatalogWorld(); });
  after(async () => { await world?.close(); });

  it('loads the ticket and its messages simultaneously on a first visit', async () => {
    const ticket = world.expectStatus(await world.call('POST', '/support-tickets', world.customer, {
      subject: 'Seller assistance', description: 'Please help with my order.', category: 'VENDOR', relatedVendorId: world.a.id,
    }), 201, 'customer ticket').data;
    const path = `/support-tickets/${ticket.id}`;
    for (const actor of [world.a.owner, world.admin]) {
      const result = await Promise.all([world.call('GET', path, actor), world.call('GET', `${path}/messages`, actor)]);
      assert.deepEqual(result.map((reply) => reply.status), [200, 200]);
    }
    assert.equal((await world.call('GET', path, world.b.owner)).status, 403);
  });

  it('only counts a reply from the support side as the first response', async () => {
    const ticket = world.expectStatus(await world.call('POST', '/support-tickets', world.a.owner, {
      subject: 'Seller question for admin', description: 'Please check my fulfillment dashboard.', category: 'OTHER',
    }), 201, 'vendor ticket').data;
    const path = `/support-tickets/${ticket.id}`;
    const messages = world.expectStatus(await world.call('GET', `${path}/messages`, world.admin), 200, 'seller opening message').data;
    assert.equal(messages[0].senderRole, 'VENDOR');
    const followUp = world.expectStatus(await world.call('POST', `${path}/messages`, world.a.owner, {
      body: 'I can provide more details.',
    }), 200, 'vendor follow-up').data;
    assert.equal(followUp.firstResponseAt, null);
    assert.equal(followUp.status, 'OPEN');
    const answer = world.expectStatus(await world.call('POST', `${path}/messages`, world.admin, {
      body: 'We are reviewing the dashboard.',
    }), 200, 'admin reply').data;
    assert.ok(answer.firstResponseAt);
    assert.equal(answer.status, 'IN_PROGRESS');
    const customerTicket = world.expectStatus(await world.call('POST', '/support-tickets', world.customer, {
      subject: 'Question resolved', description: 'I have a payment question.', category: 'PAYMENT',
    }), 201, 'customer ticket').data;
    const customerMessages = world.expectStatus(await world.call('GET', `/support-tickets/${customerTicket.id}/messages`, world.admin), 200, 'customer opening message').data;
    assert.equal(customerMessages[0].senderRole, 'CUSTOMER');
    const resolved = world.expectStatus(await world.call('POST', `/support-tickets/${customerTicket.id}/resolve`, world.customer), 200, 'self resolution').data;
    assert.equal(resolved.firstResponseAt, null);
  });

  it('preserves seller ownership and records the administrator for on-behalf support actions', async () => {
    const path = `/support-tickets/admin/vendor/${world.a.id}`;
    const body = { subject: 'Seller reporting issue', description: 'Help with a seller-only report.', category: 'OTHER' };
    assert.equal((await world.call('POST', path, world.b.owner, body)).status, 403);
    const ticket = world.expectStatus(await world.call('POST', path, world.admin, body), 201, 'file on behalf').data;
    assert.equal(ticket.customerId, world.a.owner.id);
    assert.equal(ticket.sellerIsReporter, true);
    const detail = `/support-tickets/${ticket.id}`;
    world.expectStatus(await world.call('POST', `${detail}/messages/as-vendor`, world.admin, { body: 'Seller follow-up supplied by support.' }), 200, 'seller-side reply');
    const records = (await world.call('GET', `${detail}/messages`, world.a.owner)).data;
    assert.ok(records.some((entry: { senderRole: string; postedOnBehalf: boolean }) =>
      entry.senderRole === 'VENDOR' && entry.postedOnBehalf,
    ));
    world.expectStatus(await world.call('POST', `${detail}/resolve`, world.admin), 200, 'resolve');
    const rating = world.expectStatus(await world.call('POST', `${detail}/rate`, world.admin, { rating: 4 }), 200, 'record seller rating').data;
    assert.equal(rating.customerSatisfactionRating, 4);
    world.expectStatus(await world.call('POST', `${detail}/reopen`, world.admin), 200, 'reopen as authorized staff');
  });

  it('files and reopens a seller bug under the administrator’s audit identity', async () => {
    const path = `/bug-reports/admin/vendor/${world.a.id}`;
    const report = world.expectStatus(await world.call('POST', path, world.admin, {
      title: 'Seller dashboard issue', description: 'The seller reported a recurring problem.',
    }), 201, 'file bug on behalf').data;
    const detail = `/bug-reports/${report.id}`;
    world.expectStatus(await world.call('GET', detail, world.a.owner), 200, 'seller report access');
    world.expectStatus(await world.call('POST', `${detail}/triage`, world.admin, { severity: 'HIGH', affectedModule: 'ORDERS' }), 200, 'triage');
    for (const status of ['IN_PROGRESS', 'FIXED', 'VERIFIED']) {
      world.expectStatus(await world.call('POST', `${detail}/status`, world.admin, { status }), 200, 'change status');
    }
    world.expectStatus(await world.call('POST', `${detail}/comments`, world.admin, {
      body: 'Seller confirmed the problem is still happening.', stillHappening: true, reporterVisible: true,
    }), 201, 'reopen after verification');
    const current = world.expectStatus(await world.call('GET', detail, world.admin), 200, 'report detail').data;
    assert.equal(current.status, 'IN_PROGRESS');
    assert.equal(current.verifiedAt, null);
  });

  it('escalates an unanswered ticket already assigned to the seller', async () => {
    const ticket = world.expectStatus(await world.call('POST', '/support-tickets', world.customer, {
      subject: 'Pickup issue', description: 'I have been waiting for a reply.', category: 'VENDOR', relatedVendorId: world.a.id,
    }), 201, 'customer ticket').data;
    assert.equal(ticket.assignedToId, world.a.owner.id);
    await rows(`UPDATE support_tickets SET "createdAt" = now() - interval '2 days' WHERE id = :id RETURNING id`, { id: ticket.id });
    await supportTicketsService.escalateOverdueTickets();
    const after = world.expectStatus(await world.call('GET', `/support-tickets/${ticket.id}`, world.admin), 200, 'admin ticket').data;
    assert.equal(after.priority, 'URGENT');
    assert.notEqual(after.assignedToId, world.a.owner.id);
  });

  it('lets both kinds of reporter reopen a fix while keeping internal notes private', async () => {
    for (const reporter of [world.customer, world.a.owner]) {
      const report = world.expectStatus(await world.call('POST', '/bug-reports', reporter, {
        title: 'Tracking page issue', description: 'The tracking page reports the wrong status.',
      }), 201, 'create bug').data;
      const path = `/bug-reports/${report.id}`;
      world.expectStatus(await world.call('POST', `${path}/triage`, world.admin, { severity: 'HIGH', affectedModule: 'ORDERS' }), 200, 'admin triage');
      for (const status of ['IN_PROGRESS', 'FIXED']) {
        world.expectStatus(await world.call('POST', `${path}/status`, world.admin, { status }), 200, 'admin status');
      }
      world.expectStatus(await world.call('POST', `${path}/comments`, world.admin, { body: 'Internal investigation note' }), 201, 'private note');
      world.expectStatus(await world.call('POST', `${path}/comments`, world.admin, { body: 'Please retry tracking', reporterVisible: true }), 201, 'public reply');
      world.expectStatus(await world.call('POST', `${path}/comments`, reporter, { body: 'The defect is still happening.', stillHappening: true }), 201, 'reporter reopens');
      const adminView = world.expectStatus(await world.call('GET', path, world.admin), 200, 'admin bug detail');
      assert.equal(adminView.data.status, 'IN_PROGRESS');
      assert.equal(adminView.data.resolvedAt, null);
      const publicThread = world.expectStatus(await world.call('GET', `${path}/comments`, reporter), 200, 'public thread').data;
      assert.deepEqual(publicThread.map((comment: { body: string }) => comment.body).sort(), [
        'Please retry tracking', 'The defect is still happening.',
      ]);
      const adminThread = world.expectStatus(await world.call('GET', `${path}/comments`, world.admin), 200, 'admin thread').data;
      assert.equal(adminThread.length, 3);
      const otherActor = reporter === world.customer ? world.a.owner : world.customer;
      assert.equal((await world.call('GET', `${path}/comments`, otherActor)).status, 403);
    }
  });
});
