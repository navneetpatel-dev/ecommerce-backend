import assert from 'node:assert/strict';
import { afterEach, it, mock } from 'node:test';
import { sequelize, User } from '@database/models';
import { CreateAddressSchema as CreateStaffAddressSchema, EditAddressSchema } from '@modules/userControls/adminAddresses';
import { addressesRepository } from '../addresses.repository';
import { CreateAddressSchema, UpdateAddressSchema } from '../users.dto';
import { usersService } from '../users.service';

const address = { line1: '1 MG Road', city: 'Bengaluru', state: 'Karnataka', pincode: '560001' };

afterEach(() => mock.restoreAll());

it('validates the directory on customer and staff address create and edit', () => {
  const inputs = [
    { schema: CreateAddressSchema, input: address },
    { schema: UpdateAddressSchema, input: { pincode: address.pincode } },
    { schema: CreateStaffAddressSchema, input: { ...address, reason: 'Customer requested this change' } },
    { schema: EditAddressSchema, input: { pincode: address.pincode, reason: 'Customer requested this change' } },
  ];
  for (const { schema, input } of inputs) {
    const good = schema.safeParse({ ...input, pincode: ' 560001 ' });
    assert.equal(good.success, true);
    assert.equal(good.data?.pincode, '560001');

    const unknown = schema.safeParse({ ...input, pincode: '899999' });
    assert.equal(unknown.success, false);
    assert.deepEqual(unknown.error?.issues[0]?.path, ['pincode']);
    assert.equal(unknown.error?.issues[0]?.message, 'Invalid pincode');
  }
});

it('refuses to re-save a legacy address with an invalid PIN when a partial edit omits it', async () => {
  mock.method(sequelize, 'transaction', async (callback: (t: unknown) => Promise<unknown>) => callback({ LOCK: { UPDATE: 'UPDATE' } }));
  mock.method(User, 'findByPk', async () => ({ id: 'user' }) as never);
  mock.method(addressesRepository, 'findById', async () => ({ ...address, userId: 'user', pincode: '899999' }) as never);
  const update = mock.method(addressesRepository, 'update', async () => undefined as never);

  await assert.rejects(usersService.updateAddress('user', 'address', { line1: '2 MG Road' }), {
    code: 'PINCODE_INVALID',
    statusCode: 422,
    details: { fieldErrors: { pincode: ['Invalid pincode'] } },
  });
  assert.equal(update.mock.callCount(), 0);
});
