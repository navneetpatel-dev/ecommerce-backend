import { User, NotificationLog, sequelize as db } from '@database/models';
import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { authRepository } from '../auth.repository';
import { authService } from '../auth.service';
import { otpService } from '../otp.service';
import { otpCooldown } from '../otpCooldown';

const unverified = { id: 'u1', status: 'ACTIVE', emailVerified: false };
const verified = { id: 'u2', status: 'ACTIVE', emailVerified: true };

describe('sign-in code and resend do not reveal accounts (B-02)', () => {
  afterEach(() => mock.restoreAll());
  function durableMailFixture() {
    mock.method(db, 'transaction', async (cb: (t: unknown) => Promise<unknown>) =>
      cb({ LOCK: { UPDATE: 'UPDATE' }, afterCommit: () => undefined }),
    );
    const user = {
      id: 'u1',
      status: 'ACTIVE',
      emailVerified: false,
      emailVerificationVersion: 0,
      update: async (patch: object) => Object.assign(user, patch),
    };
    mock.method(User, 'findByPk', async () => user as never);
    return mock.method(NotificationLog, 'create', async (values: object) => ({ id: 'log-1', ...values }) as never);
  }

  it('answers the same for unknown, blocked and unverified emails', async () => {
    const verify = durableMailFixture();
    mock.method(otpCooldown, 'claim', async () => true);
    for (const user of [null, { ...verified, status: 'BLOCKED' }, unverified]) {
      mock.method(authRepository, 'findByEmail', async () => user as never);
      await assert.doesNotReject(otpService.requestLoginCode('someone@example.com'));
    }
    // The unverified account gets its verification link instead of a code.
    assert.equal(verify.mock.callCount(), 1);
  });

  it('resend verification gives one reply whether the account is unknown, verified or not', async () => {
    durableMailFixture();
    const replies = [];
    for (const user of [null, verified, unverified]) {
      mock.method(authRepository, 'findByEmail', async () => user as never);
      replies.push(await authService.resendEmailVerificationByEmail('someone@example.com'));
    }
    assert.deepEqual(replies, [replies[0], replies[0], replies[0]]);
  });

  it('sends nothing for a second request within the cooldown, with the same reply (C-07)', async () => {
    const verify = durableMailFixture();
    const lookup = mock.method(authRepository, 'findByEmail', async () => unverified as never);
    mock.method(otpCooldown, 'claim', async () => false);
    await assert.doesNotReject(otpService.requestLoginCode('someone@example.com'));
    assert.equal(lookup.mock.callCount(), 0);
    assert.equal(verify.mock.callCount(), 0);
  });
});
