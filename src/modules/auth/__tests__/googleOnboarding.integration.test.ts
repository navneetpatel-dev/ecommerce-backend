import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { randomUUID } from 'node:crypto';
import { Role, User, NotificationLog } from '@database/models';
import { findOrCreateGoogleUser } from '../googleOAuth.service';
import { signPasswordResetToken } from '../passwordResetToken';
import { resetCredential } from '../credentialActions';
import { authService } from '../auth.service';
import { prepareCreationIntent } from '@modules/notifications/prepareCreationIntent';
import { usersService } from '@modules/users/users.service';
import { SKIP_ON_DEV_DB } from '../../../testHelpers/catalogFixtures';
let role: Role;
async function user(extra: Record<string, unknown> = {}) {
  return User.create({
    name: 'Google fixture',
    email: `google-${randomUUID()}@example.invalid`,
    roleId: role.id,
    status: 'ACTIVE',
    emailVerified: false,
    passwordHash: null,
    ...extra,
  } as never);
}
describe('Google identity onboarding parity', { skip: SKIP_ON_DEV_DB }, () => {
  before(async () => {
    [role] = await Role.findOrCreate({ where: { name: 'CUSTOMER' } });
  });
  it('verified Google linking retires pending setup and welcomes once', async () => {
    const original = await user();
    const old = signPasswordResetToken(original, 'setup');
    const profile = { sub: randomUUID(), email: original.email, email_verified: true };
    const linked = await findOrCreateGoogleUser(profile);
    assert.equal(linked.id, original.id);
    assert.equal(linked.emailVerified, true);
    await assert.rejects(() => resetCredential(old, 'FixturePassword123!'));
    await findOrCreateGoogleUser(profile);
    assert.equal(await NotificationLog.count({ where: { userId: original.id, type: 'WELCOME' } }), 1);
    const detail = await usersService.getUserById(original.id);
    assert.equal(detail.hasGoogleAccount, true);
    assert.equal(detail.hasPassword, false);
  });
  it('an explicit reset can add a password to a Google-linked account', async () => {
    const original = await user({ googleId: randomUUID(), emailVerified: true });
    await authService.forgotPassword(original.email);
    const log = (await NotificationLog.findOne({ where: { userId: original.id, type: 'PASSWORD_RESET' } }))!;
    assert.ok(log);
    const mail = await prepareCreationIntent(log.id);
    const token = new URL(mail!.actionUrl!).searchParams.get('token')!;
    await resetCredential(token, 'FixturePassword123!');
    await original.reload();
    assert.ok(original.passwordHash);
  });
  it('Google linking cannot clear a forced initial-password change', async () => {
    const original = await user({ mustChangePassword: true, passwordHash: 'fixture-hash' });
    const linked = await findOrCreateGoogleUser({ sub: randomUUID(), email: original.email, email_verified: true });
    assert.equal(linked.mustChangePassword, true);
    assert.equal((await authService.issueSessionFromUser(linked)).user.mustChangePassword, true);
  });
  it('missing or false email verification never links an existing identity', async () => {
    for (const email_verified of [false, undefined]) {
      const original = await user();
      await assert.rejects(() => findOrCreateGoogleUser({ sub: randomUUID(), email: original.email, email_verified }));
      await original.reload();
      assert.equal(original.googleId, null);
    }
  });
});
