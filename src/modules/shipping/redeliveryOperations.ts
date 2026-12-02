import { Op } from 'sequelize';
import { sequelize } from '@database/models';
import { Shipment } from '@database/models/shipment.model';
import { NotFoundError } from '@core/errors/NotFoundError';
import { ValidationError } from '@core/errors/ValidationError';
import { logAudit } from '@modules/audit/audit.service';

const reviewableStatuses = ['FAILED', 'IN_TRANSIT'];
const queueAttributes = ['id', 'trackingNumber', 'carrier', 'preferredRedeliverySlot'] as const;

export function pendingRedeliveries() {
  return Shipment.findAll({
    attributes: [...queueAttributes],
    where: {
      preferredRedeliverySlot: { [Op.ne]: null },
      redeliveryConfirmedAt: null,
      status: { [Op.in]: reviewableStatuses },
    },
    order: [['updatedAt', 'ASC'], ['id', 'ASC']],
    limit: 100,
  });
}

export function confirmRedelivery(
  id: string,
  slot: string,
  actorId: string,
): Promise<{ id: string; redeliveryConfirmedAt: Date | null }> {
  return sequelize.transaction(async (transaction) => {
    const shipment = await Shipment.findByPk(id, { transaction, lock: transaction.LOCK.UPDATE });
    if (!shipment) throw new NotFoundError('Shipment');
    if (!reviewableStatuses.includes(shipment.status) || shipment.preferredRedeliverySlot !== slot) {
      throw new ValidationError({ slot: ['The requested slot has changed or delivery has moved on'] });
    }
    if (!shipment.redeliveryConfirmedAt) {
      await shipment.update({
        redeliveryConfirmedAt: new Date(), status: 'IN_TRANSIT', updatedBy: actorId,
      }, { transaction });
      await logAudit({
        actorId, action: 'SHIPMENT_REDELIVERY_CONFIRMED', entityType: 'Shipment', entityId: id,
        metadata: { slot }, transaction,
      });
    }
    return { id: shipment.id, redeliveryConfirmedAt: shipment.redeliveryConfirmedAt };
  });
}
