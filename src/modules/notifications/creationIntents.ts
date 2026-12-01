import { randomUUID } from 'node:crypto';
import type { Transaction } from 'sequelize';
import { NotificationLog, type NotificationType } from '@database/models/notificationLog.model';
import type { User } from '@database/models/user.model';
import { addEmailJob } from './notificationDelivery';
import type { EmailTemplateData } from './templates/registry';
export type CreationMailAction = 'setup' | 'reset' | 'verification' | 'welcome' | 'application' | 'passwordChanged';
/** Durable mail intent is committed with creation; Redis is only a recoverable dispatch mechanism. */
export async function stageCreationIntent(
  user: User,
  action: CreationMailAction,
  transaction: Transaction,
  options: { vendorId?: string; businessName?: string; actorId?: string } = {},
): Promise<{ id: string; state: 'SCHEDULED' }> {
  const type: NotificationType =
    action === 'setup'
      ? options.vendorId
        ? 'ADMIN_VENDOR_OWNER_INVITE'
        : 'ADMIN_USER_INVITE'
      : action === 'reset'
        ? 'PASSWORD_RESET'
        : action === 'verification'
          ? 'EMAIL_VERIFICATION'
          : action === 'welcome'
            ? 'WELCOME'
            : action === 'passwordChanged'
              ? 'PASSWORD_CHANGED'
              : 'VENDOR_APPLICATION_RECEIVED';
  const referenceId = options.vendorId ?? user.id;
  const templateData: EmailTemplateData = { name: user.name, businessName: options.businessName };
  if (action === 'passwordChanged')
    Object.assign(templateData, {
      details: [
        { label: 'What happened', value: 'Your password was changed' },
        { label: 'When', value: new Date().toUTCString() },
      ],
      callout: { tone: 'warning', text: 'If this was not you, request a password reset immediately.' },
    });
  const creationIntent = {
    action,
    version: ['verification', 'welcome'].includes(action) ? (user.emailVerificationVersion ?? 0) : (user.credentialVersion ?? 0),
    requestedAt: Date.now(),
    ...(options.vendorId ? { vendorId: options.vendorId } : {}),
  };
  const log = await NotificationLog.create(
    {
      id: randomUUID(),
      userId: user.id,
      type,
      referenceType: options.vendorId ? 'Vendor' : 'User',
      referenceId,
      channel: 'EMAIL',
      status: 'PENDING',
      payload: { templateData, urgency: 'transactional', creationIntent },
      createdBy: options.actorId ?? user.id,
    },
    { transaction },
  );
  transaction.afterCommit(() => {
    void addEmailJob({
      notificationLogId: log.id,
      type,
      userId: user.id,
      referenceType: log.referenceType,
      referenceId,
      templateData,
      urgency: 'transactional',
    }).catch(() => false);
  });
  return { id: log.id, state: 'SCHEDULED' as const };
}
