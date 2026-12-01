import { sequelize } from '@database/models';
import { User } from '@database/models/user.model';
import { ValidationError } from '@core/errors';
import { rotateCredentialAction } from './credentialActions';
import { stageCreationIntent } from '@modules/notifications/creationIntents';
/** A request persists a version-bound intent; delivery outages cannot discard that intent. */
export function scheduleCredentialMail(userId: string, action: 'reset' | 'verification') {
  return sequelize.transaction(async (t) => {
    let user = await User.findByPk(userId, { transaction: t, lock: t.LOCK.UPDATE });
    if (!user || user.status !== 'ACTIVE') throw new ValidationError('Account is unavailable');
    if (action === 'reset') user = await rotateCredentialAction(user, t);
    else {
      if (user.emailVerified) return { alreadyVerified: true };
      await user.update({ emailVerificationVersion: (user.emailVerificationVersion ?? 0) + 1 }, { transaction: t });
    }
    return stageCreationIntent(user, action === 'reset' && !user.passwordHash && !user.googleId ? 'setup' : action, t);
  });
}
