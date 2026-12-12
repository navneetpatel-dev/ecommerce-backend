import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import bcrypt from 'bcrypt';
import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { sequelize, User, Role } from '@database/models';
import { env } from '@config/env';
import { signPasswordResetToken, readPasswordResetToken, assertResetTokenCurrent } from '../passwordResetToken';
import { rotateCredentialAction, resetCredential, changeCredential } from '../credentialActions';
import { loadUserFromBearer } from '@middleware/auth.middleware';
import { enforceCredentialPolicy } from '@middleware/credentialPolicy';
import { SKIP_ON_DEV_DB } from '../../../testHelpers/catalogFixtures';
let role: Role;
async function makeUser(values: Record<string, unknown> = {}) {
  return User.create({
    name: 'Credential fixture',
    email: `credential-${randomUUID()}@example.invalid`,
    roleId: role.id,
    status: 'ACTIVE',
    emailVerified: false,
    passwordHash: null,
    ...values,
  } as never);
}
describe('credential action database invariants', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    await sequelize.authenticate();
    [role] = await Role.findOrCreate({ where: { name: 'CUSTOMER' } });
  });
  it('a resend never revives a revoked invite', async () => {
    const user = await makeUser();
    const old = signPasswordResetToken(user, 'setup');
    await user.update({ inviteRevokedAt: new Date(), credentialVersion: 1 });
    const current = await rotateCredentialAction(user);
    const oldClaims = readPasswordResetToken(old);
    assert.throws(() =>
      assertResetTokenCurrent(oldClaims.fingerprint, current.passwordHash, current.inviteRevokedAt, current.credentialVersion),
    );
    const fresh = signPasswordResetToken(current, 'setup');
    const result = await resetCredential(fresh, 'FixturePassword123!');
    assert.equal(result.user.emailVerified, true);
    assert.equal(await bcrypt.compare('FixturePassword123!', result.user.passwordHash!), true);
    await assert.rejects(() => resetCredential(fresh, 'AnotherPassword123!'));
  });
  it('two simultaneous uses have exactly one winner', async () => {
    const user = await makeUser();
    const token = signPasswordResetToken(user, 'setup');
    const results = await Promise.allSettled([resetCredential(token, 'FirstPassword123!'), resetCredential(token, 'SecondPassword123!')]);
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal(results.filter((result) => result.status === 'rejected').length, 1);
    await user.reload();
    assert.equal(user.credentialVersion, 1);
    assert.equal(user.sessionVersion, 1);
  });
  it('credentials changes invalidate old access tokens and clear forced change', async () => {
    const user = await makeUser({
      emailVerified: true,
      mustChangePassword: true,
      passwordHash: await bcrypt.hash('InitialPassword123!', 4),
    });
    const token = jwt.sign(
      { sub: user.id, email: user.email, roleId: role.id, roleName: 'CUSTOMER', vendorId: null, sessionVersion: 0 },
      env.JWT_SECRET,
      { expiresIn: '1m' },
    );
    assert.ok('user' in (await loadUserFromBearer(`Bearer ${token}`)));
    await changeCredential(user.id, 'InitialPassword123!', 'ChangedPassword123!');
    const old = await loadUserFromBearer(`Bearer ${token}`);
    assert.ok('error' in old);
    await user.reload();
    assert.equal(user.mustChangePassword, false);
    assert.equal(user.sessionVersion, 1);
  });
  it('restricted identities can reach recovery but cannot perform business writes', () => {
    const run = (method: string, path: string, impersonatedBy?: string) => {
      let status = 0;
      const res = {
        status: (next: number) => {
          status = next;
          return res;
        },
        json: () => undefined,
      };
      const allowed = enforceCredentialPolicy({ user: { mustChangePassword: true, impersonatedBy }, method, originalUrl: path } as never, res as never);
      return { allowed, status };
    };
    assert.equal(run('GET', '/api/auth/me').allowed, true);
    assert.equal(run('POST', '/api/auth/change-password').allowed, true);
    assert.equal(run('POST', '/api/auth/impersonation/stop', 'support-admin').allowed, true);
    assert.equal(run('POST', '/api/auth/impersonation/stop').allowed, false);
    assert.equal(run('POST', '/api/auth/impersonation/stop/other', 'support-admin').allowed, false);
    assert.deepEqual(run('POST', '/api/checkout'), { allowed: false, status: 403 });
    assert.deepEqual(run('POST', '/api/products'), { allowed: false, status: 403 });
    assert.equal(run('POST', '/api/auth/change-password-malicious').allowed, false);
  });
  it('blocked identities cannot consume an otherwise valid setup action', async () => {
    const user = await makeUser();
    const token = signPasswordResetToken(user, 'setup');
    await user.update({ status: 'BLOCKED' });
    await assert.rejects(() => resetCredential(token, 'FixturePassword123!'));
    await user.reload();
    assert.equal(user.passwordHash, null);
  });
});
