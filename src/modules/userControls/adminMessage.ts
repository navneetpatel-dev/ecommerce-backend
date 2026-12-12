import { z } from 'zod';
import type { Transaction } from 'sequelize';
import { deliverBulkMessage } from './bulkMessageDelivery';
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
type Target = { entityType: 'User' | 'Vendor'; entityId: string };
type Delivery = { operationId: string; transaction: Transaction };

async function send(recipientId: string, input: AdminMessageRequest, actor: Actor, target: Target, delivery?: Delivery) {
  // The wording is the admin's own, so it is sent as written; every send is its own email.
  const log = input.channels.includes('EMAIL')
    ? await notificationsService.enqueue({
        userId: recipientId,
        type: 'ADMIN_MESSAGE',
        referenceType: target.entityType,
        referenceId: `${target.entityId}:${delivery ? `${actor.id}:${delivery.operationId}` : Date.now()}`,
        ...(delivery ? { transaction: delivery.transaction } : {}),
        templateData: { subject: input.subject, message: input.message },
        actorId: actor.id,
      })
    : null;
  if (input.channels.includes('IN_APP')) {
    await inAppNotificationsService.bulkCreate([{ userId: recipientId, broadcastId: null, title: input.subject, message: input.message, category: 'ADMIN_MESSAGE' }], delivery?.transaction);
  }
  if (delivery && !log && !input.channels.includes('IN_APP')) throw new ValidationError('This account has no email address to message');
  await logAudit({
    actorId: actor.id,
    action: 'ADMIN_MESSAGE_SENT',
    entityType: target.entityType,
    entityId: target.entityId,
    // The log records that a message went out and which notification carries it, not what it said.
    metadata: { [target.entityType === 'User' ? 'userId' : 'vendorId']: target.entityId, subjectLength: input.subject.length, channels: input.channels, notificationId: log?.id ?? null, recipientId },
    transaction: delivery?.transaction,
  });
  return { queued: Boolean(log) || input.channels.includes('IN_APP'), channels: input.channels };
}

export async function messageUser(userId: string, input: AdminMessageRequest, actor: Actor, operationId?: string) {
  if (!(await User.findByPk(userId, { attributes: ['id'] }))) throw new NotFoundError('User');
  await assertNotSuperAdmin(userId);
  const target = { entityType: 'User' as const, entityId: userId };
  if (operationId) {
    return deliverBulkMessage(actor.id, operationId, target, input, async (transaction) => {
      await send(userId, input, actor, target, { operationId, transaction });
    });
  }
  return send(userId, input, actor, target);
}

export async function messageVendor(vendorId: string, input: AdminMessageRequest, actor: Actor, operationId?: string) {
  if (!(await Vendor.findByPk(vendorId, { attributes: ['id'] }))) throw new NotFoundError('Vendor');
  const ownerId = await findVendorOwnerUserId(vendorId);
  if (!ownerId) throw new ValidationError('This store has no owner login to message');
  const target = { entityType: 'Vendor' as const, entityId: vendorId };
  if (operationId) {
    return deliverBulkMessage(actor.id, operationId, target, input, async (transaction) => {
      await send(ownerId, input, actor, target, { operationId, transaction });
    });
  }
  return send(ownerId, input, actor, target);
}
