import { User, NotificationLog, sequelize as db } from '@database/models';
import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { sequelize } from '@database/models';
import { notificationsService } from '@modules/notifications/notifications.service';
import { EmailUnavailableError } from '@modules/notifications/notificationDelivery';
import { authRepository } from '../auth.repository';
import { otpCooldown } from '../otpCooldown';
import { otpService } from '../otp.service';

describe('requestLoginCode when the email cannot be sent', () => {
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

  function arrange(emailVerified = true) {
    mock.method(otpCooldown, 'claim', async () => true);
    const release = mock.method(otpCooldown, 'release', async () => undefined);
    mock.method(authRepository, 'findByEmail', async () => ({ id: 'u1', status: 'ACTIVE', emailVerified }) as never);
    mock.method(sequelize, 'transaction', async (callback: (t: object) => Promise<unknown>) => callback({}));
    mock.method(otpService, 'issueCodeForUser', async () => ({ id: 'otp-1', code: '123456' }) as never);
    return release;
  }

  it('tells the shopper honestly and gives the minute of cooldown back so they can retry at once', async () => {
    const release = arrange();
    mock.method(notificationsService, 'sendLoginOtp', async () => {
      throw new EmailUnavailableError();
    });

    await assert.rejects(otpService.requestLoginCode('a@gmail.com'), (error: unknown) => error instanceof EmailUnavailableError);

    assert.equal(release.mock.callCount(), 1);
  });

  it('asks for the code strictly, so a queue problem is reported', async () => {
    arrange();
    const send = mock.method(notificationsService, 'sendLoginOtp', async () => ({}) as never);

    await otpService.requestLoginCode('a@gmail.com');

    assert.deepEqual(send.mock.calls[0]!.arguments[3], { strict: true });
  });

  it('durably schedules verification for an unverified account without requiring Redis', async () => {
    const release = arrange(false);
    const intent = durableMailFixture();
    await assert.doesNotReject(otpService.requestLoginCode('a@gmail.com'));
    assert.equal(intent.mock.callCount(), 1);
    assert.equal(release.mock.callCount(), 0);
  });

  it('says nothing for an unknown address (no account to reveal)', async () => {
    mock.method(otpCooldown, 'claim', async () => true);
    mock.method(authRepository, 'findByEmail', async () => null);
    const send = mock.method(notificationsService, 'sendLoginOtp', async () => ({}) as never);

    await otpService.requestLoginCode('nobody@gmail.com');

    assert.equal(send.mock.callCount(), 0);
  });
});
