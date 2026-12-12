import { Op, type Transaction } from 'sequelize';
import { ORDER_STATUS } from '@core/constants/statuses';
import { SubOrder } from '@database/models/subOrder.model';
import { subordersService } from '@modules/suborders/suborders.service';

export async function cancelSuspendedVendorOrders(vendorId: string, actorId: string, transaction: Transaction) {
  const activeSubOrders = await SubOrder.findAll({
    where: {
      vendorId,
      status: {
        [Op.in]: [ORDER_STATUS.PENDING, ORDER_STATUS.CONFIRMED],
      },
    },
    attributes: ['id'],
    order: [['orderId', 'ASC'], ['id', 'ASC']],
    transaction,
  });
  for (const sub of activeSubOrders) {
    await subordersService.updateStatus(
      sub.id,
      ORDER_STATUS.CANCELLED,
      undefined,
      actorId,
      'Vendor account suspended by platform administration',
      'ADMIN',
      transaction,
    );
  }
}
