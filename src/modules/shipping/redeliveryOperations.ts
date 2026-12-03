import { sequelize } from '@database/models';
import { Shipment } from '@database/models/shipment.model';
import { NotFoundError } from '@core/errors/NotFoundError';
import { ValidationError } from '@core/errors/ValidationError';
import { logAudit } from '@modules/audit/audit.service';

import { REDELIVERY_STATUSES } from './adminShipmentQueues';

export function confirmRedelivery(
  id: string,
  slot: string,
  actorId: string,
): Promise<{ id: string; redeliveryConfirmedAt: Date | null }> {
  return sequelize.transaction(async (transaction) => {
    const shipment = await Shipment.findByPk(id, { transaction, lock: transaction.LOCK.UPDATE });
    if (!shipment) throw new NotFoundError('Shipment');
    if (!REDELIVERY_STATUSES.includes(shipment.status) || shipment.preferredRedeliverySlot !== slot) {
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
