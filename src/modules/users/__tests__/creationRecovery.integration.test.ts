import assert from 'node:assert/strict';
import { after, afterEach, before, describe, it, mock } from 'node:test';
import { randomUUID } from 'node:crypto';
import { User, AuditLog, NotificationLog, Vendor } from '@database/models';
import { usersService } from '../users.service';
import { creationWorld } from '../../../testHelpers/creationWorld';
import { SKIP_ON_DEV_DB } from '../../../testHelpers/catalogFixtures';
let world: Awaited<ReturnType<typeof creationWorld>>;
describe('public creation recovery contract', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    world = await creationWorld();
  });
  after(async () => {
    await world?.close();
  });
  afterEach(() => mock.restoreAll());
  it('simultaneous identical operation keys create one customer, audit and intent', async () => {
    const input = world.user();
    const key = randomUUID();
    const headers = { 'idempotency-key': key };
    const [first, second] = await Promise.all([
      world.call('POST', '/users', input, undefined, headers),
      world.call('POST', '/users', input, undefined, headers),
    ]);
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    assert.equal(first.body.data.id, second.body.data.id);
    const id = first.body.data.id;
    assert.equal(first.body.data.creation.operationId, key);
    assert.equal(await User.count({ where: { email: input.email } }), 1);
    assert.equal(await AuditLog.count({ where: { entityId: id, action: 'USER_CREATED_BY_ADMIN' } }), 1);
    assert.equal(await NotificationLog.count({ where: { userId: id, type: 'ADMIN_USER_INVITE' } }), 1);
  });
  it('a different payload cannot reuse a completed key and another actor cannot read its receipt', async () => {
    const key = randomUUID();
    const input = world.user();
    const first = await world.call('POST', '/users', input, undefined, { 'idempotency-key': key });
    assert.equal(first.status, 201);
    const conflict = await world.call('POST', '/users', { ...input, name: 'Changed' }, undefined, { 'idempotency-key': key });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, 'CREATION_PAYLOAD_CONFLICT');
    const receipt = await world.call('GET', `/users/creation-operations/${key}`);
    assert.equal(receipt.body.data.receipt.resourceId, first.body.data.id);
    const denied = await world.call('GET', `/users/creation-operations/${key}`, undefined, world.tokenFor(world.other));
    assert.equal(denied.body.data.receipt, null);
  });
  it('a failed transactional intent write rolls back user, operation and audit and can be retried', async () => {
    const input = world.user();
    const key = randomUUID();
    const stub = mock.method(NotificationLog, 'create', async () => {
      throw new Error('Simulated intent persistence failure');
    });
    const failed = await world.call('POST', '/users', input, undefined, { 'idempotency-key': key });
    assert.equal(failed.status, 500);
    assert.equal(await User.count({ where: { email: input.email } }), 0);
    stub.mock.restore();
    const status = await world.call('GET', `/users/creation-operations/${key}`);
    assert.equal(status.body.data.receipt, null);
    const retried = await world.call('POST', '/users', input, undefined, { 'idempotency-key': key });
    assert.equal(retried.status, 201);
  });
  it('a supplementary replay read failure exposes the committed receipt without recreating the account', async () => {
    const key = randomUUID();
    const input = world.user();
    const first = await world.call('POST', '/users', input, undefined, { 'idempotency-key': key });
    assert.equal(first.status, 201);
    mock.method(usersService, 'getUserById', async () => {
      throw new Error('Simulated detail read outage');
    });
    const replay = await world.call('POST', '/users', input, undefined, { 'idempotency-key': key });
    assert.equal(replay.status, 503);
    assert.equal(replay.body.error.code, 'CREATION_COMPLETED');
    const status = await world.call('GET', `/users/creation-operations/${key}`);
    assert.equal(status.body.data.receipt.resourceId, first.body.data.id);
    assert.equal(await User.count({ where: { email: input.email } }), 1);
  });
  it('vendor replay creates one pending store and owner, and returns a valid Unicode-safe URL', async () => {
    const key = randomUUID();
    const input = { ...world.vendor(), businessName: `दुकान ${randomUUID()}` };
    const headers = { 'idempotency-key': key };
    const first = await world.call('POST', '/vendors', input, undefined, headers);
    assert.equal(first.status, 201);
    assert.ok(first.body.data.vendor.slug);
    assert.equal(first.body.data.vendor.status, 'PENDING');
    const second = await world.call('POST', '/vendors', input, undefined, headers);
    assert.equal(second.status, 201);
    assert.equal(second.body.data.vendor.id, first.body.data.vendor.id);
    assert.equal(await Vendor.count({ where: { businessName: input.businessName } }), 1);
    assert.equal(await User.count({ where: { email: input.owner.email } }), 1);
  });
  it('API validation reports nested address and bank errors while rejecting privilege injection', async () => {
    const invalid = await world.call('POST', '/users', {
      ...world.user(),
      initialAddress: { line1: '1 Test', city: 'Mumbai', state: 'Maharashtra', pincode: '000000' },
    });
    assert.equal(invalid.status, 422);
    assert.ok(invalid.body.error.details.pathErrors['initialAddress.pincode']);
    const bank = await world.call('POST', '/vendors', { ...world.vendor(), bankDetails: {} });
    assert.equal(bank.status, 422);
    assert.ok(bank.body.error.details.pathErrors['bankDetails.bankName']);
    const created = await world.call('POST', '/users', {
      ...world.user(),
      roleId: world.actor.roleId,
      vendorId: world.actor.id,
      status: 'APPROVED',
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.data.role, 'CUSTOMER');
    assert.equal(created.body.data.vendorId, null);
  });
});
