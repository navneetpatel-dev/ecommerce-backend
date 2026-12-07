import { z } from 'zod';
import { assertNotSuperAdmin } from './adminTarget';
import { User } from '@database/models/user.model';
import { Vendor } from '@database/models/vendor.model';
import { NotFoundError, ValidationError } from '@core/errors';
import { logAudit } from '@modules/audit/audit.service';
import { inAppNotificationsService } from '@modules/notifications/inAppNotifications.service';
import { notificationsService } from '@modules/notifications/notifications.service';
import { findVendorOwnerUserId } from '@modules/notifications/orderNotifications';

export const AdminMessageSchema = z
  .object({
    subject: z
      .string()
      .trim()
      .min(3, 'Write a subject of at least 3 characters')
      .max(120, 'Subject cannot exceed 120 characters'),
    message: z
      .string()
      .trim()
      .min(10, 'Write at least 10 characters')
      .max(2000, 'Message cannot exceed 2000 characters'),
    /** Where it goes: the person's inbox, their in-app notifications, or both. */
    channels: z.array(z.enum(['EMAIL', 'IN_APP'])).min(1).max(2).default(['EMAIL', 'IN_APP']),
  })
  .strict();
export type AdminMessageRequest = z.infer<typeof AdminMessageSchema>;

type Actor = { id: string };

async function send(recipientId: string, input: AdminMessageRequest, actor: Actor, target: { entityType: 'User' | 'Vendor'; entityId: string }) {
  // The wording is the admin's own, so it is sent as written; every send is its own email.
  const log = input.channels.includes('EMAIL')
    ? await notificationsService.enqueue({
        userId: recipientId,
        type: 'ADMIN_MESSAGE',
        referenceType: target.entityType,
        referenceId: `${target.entityId}:${Date.now()}`,
        templateData: { subject: input.subject, message: input.message },
        actorId: actor.id,
      })
    : null;
  if (input.channels.includes('IN_APP')) {
    await inAppNotificationsService.bulkCreate([{ userId: recipientId, broadcastId: null, title: input.subject, message: input.message, category: 'ADMIN_MESSAGE' }]);
  }
  await logAudit({
    actorId: actor.id,
    action: 'ADMIN_MESSAGE_SENT',
    entityType: target.entityType,
    entityId: target.entityId,
    // The log records that a message went out and which notification carries it, not what it said.
    metadata: { [target.entityType === 'User' ? 'userId' : 'vendorId']: target.entityId, subjectLength: input.subject.length, channels: input.channels, notificationId: log?.id ?? null, recipientId },
  });
  return { queued: Boolean(log) || input.channels.includes('IN_APP'), channels: input.channels };
}

export async function messageUser(userId: string, input: AdminMessageRequest, actor: Actor) {
  if (!(await User.findByPk(userId, { attributes: ['id'] }))) throw new NotFoundError('User');
  await assertNotSuperAdmin(userId);
  return send(userId, input, actor, { entityType: 'User', entityId: userId });
}

export async function messageVendor(vendorId: string, input: AdminMessageRequest, actor: Actor) {
  if (!(await Vendor.findByPk(vendorId, { attributes: ['id'] }))) throw new NotFoundError('Vendor');
  const ownerId = await findVendorOwnerUserId(vendorId);
  if (!ownerId) throw new ValidationError('This store has no owner login to message');
  return send(ownerId, input, actor, { entityType: 'Vendor', entityId: vendorId });
}
