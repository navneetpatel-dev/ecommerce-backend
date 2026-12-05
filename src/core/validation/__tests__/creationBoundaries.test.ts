import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { newPassword, optionalGstin, optionalPincode } from '../creationFields';
import { CompleteBankDetailsSchema } from '@modules/vendors/vendorBankDetails';
import { AdminCreateVendorSchema } from '@modules/vendors/vendors.dto';
import { AdminCreateUserSchema } from '@modules/users/users.dto';
const bank = { bankName: 'Fixture Bank', accountHolderName: 'Fixture', accountNumber: '000123456', ifscCode: 'hdfc0001234' };
const vendor = {
  ownerMode: 'EXISTING_USER',
  existingUserId: '10000000-0000-4000-8000-000000000001',
  businessName: 'Fixture',
  entityType: 'SOLE_PROPRIETORSHIP',
  categoryIds: ['20000000-0000-4000-8000-000000000001'],
  bankDetails: bank,
};
describe('creation storage and credential boundaries', () => {
  for (const [password, valid] of [
    ['Aa1!' + 'a'.repeat(68), true],
    ['Aa1!' + 'a'.repeat(69), false],
    ['Aa1!' + '😀'.repeat(17), true],
    ['Aa1!' + '😀'.repeat(18), false],
    ['Aa1!' + 'é'.repeat(34), true],
    ['Aa1!' + 'é'.repeat(35), false],
  ] as const)
    it(`checks ${Buffer.byteLength(password)} UTF-8 password bytes`, () => assert.equal(newPassword.safeParse(password).success, valid));
  it('does not trim a newly chosen password', () => assert.equal(newPassword.parse('  ChosenPass1!  '), '  ChosenPass1!  '));
  it('normalizes supplied GSTIN and accepts blank optional fields without remote verification', () => {
    assert.equal(optionalGstin.parse(' 27abcde1234f1z5 '), '27ABCDE1234F1Z5');
    assert.equal(optionalGstin.parse(''), '');
    assert.equal(optionalPincode.parse(''), '');
    assert.equal(optionalPincode.safeParse('000000').success, false);
    assert.equal(optionalPincode.safeParse('400001').success, true);
  });
  it('preserves leading account zeros and bounds account/name fields', () => {
    const parsed = CompleteBankDetailsSchema.parse(bank);
    assert.equal(parsed.accountNumber, '000123456');
    assert.equal(parsed.ifscCode, 'HDFC0001234');
    for (const patch of [
      { bankName: 'x'.repeat(121) },
      { accountHolderName: 'x'.repeat(121) },
      { accountNumber: '1'.repeat(19) },
      { ifscCode: 'INVALID' },
    ])
      assert.equal(CompleteBankDetailsSchema.safeParse({ ...bank, ...patch }).success, false);
  });
  it('preserves 0/100 commission and COD false; rejects excess precision', () => {
    for (const rate of [0, 0.29, 100]) {
      const parsed = AdminCreateVendorSchema.parse({ ...vendor, commissionRate: rate, codEnabled: false });
      assert.equal(parsed.commissionRate, rate);
      assert.equal(parsed.codEnabled, false);
    }
    assert.equal(AdminCreateVendorSchema.safeParse({ ...vendor, commissionRate: 0.001 }).success, false);
  });
  it('rejects overlong names/email at validation rather than at storage', () => {
    const base = { name: 'Fixture', email: 'fixture@example.invalid', onboardingMode: 'INVITE' };
    assert.equal(AdminCreateUserSchema.safeParse({ ...base, name: 'x'.repeat(121) }).success, false);
    assert.equal(
      AdminCreateUserSchema.safeParse({
        ...base,
        email: 'a'.repeat(64) + '@' + 'b'.repeat(63) + '.' + 'c'.repeat(63) + '.' + 'd'.repeat(63),
      }).success,
      false,
    );
  });
});
