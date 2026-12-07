import { Op } from 'sequelize';
import { z } from 'zod';
import { CommissionLedger } from '@database/models/commissionLedger.model';
import { Order } from '@database/models/order.model';
import { Payout } from '@database/models/payout.model';
import { SubOrder } from '@database/models/subOrder.model';
import { User } from '@database/models/user.model';
import { Role } from '@database/models/role.model';
import { COMMISSION_STATUS, ORDER_STATUS, PAYOUT_STATUS, ROLES } from '@core/constants/statuses';
import { NotFoundError, ValidationError } from '@core/errors';

/** Deleting an account or a store is not undone from the screen, so it is always done for a stated reason. */
export const DeleteWithReasonSchema = z.object({ reason: z.string().trim().min(10, 'Give a reason of at least 10 characters').max(500) }).strict();

const ACTIVE = [ORDER_STATUS.PENDING, ORDER_STATUS.CONFIRMED, ORDER_STATUS.SHIPPED];

/** A store cannot be deleted while it still owes or is owed: open orders, unsettled commission, payouts in flight. */
export async function assertVendorSettled(vendorId: string): Promise<void> {
  const [orders, ledgers, payouts] = await Promise.all([
    SubOrder.count({ where: { vendorId, status: { [Op.in]: ACTIVE } } }),
    CommissionLedger.count({ where: { vendorId, status: COMMISSION_STATUS.PENDING } }),
    Payout.count({ where: { vendorId, status: { [Op.in]: [PAYOUT_STATUS.PENDING, PAYOUT_STATUS.PROCESSING] } } }),
  ]);
  if (orders) throw new ValidationError(`This store has ${orders} order(s) in progress. Settle or cancel them first.`);
  if (ledgers) throw new ValidationError(`This store has ${ledgers} unsettled commission entries. Settle them first.`);
  if (payouts) throw new ValidationError(`This store has ${payouts} payout(s) still being paid. Wait for them to finish first.`);
}

/** Same rules the person gets when deleting their own account, worded for the admin. */
export async function assertUserSettled(userId: string): Promise<void> {
  const user = await User.findByPk(userId, { include: [{ model: Role, as: 'role' }] });
  if (!user) throw new NotFoundError('User');
  const role = (user as User & { role?: { name?: string } }).role?.name;
  if (role === ROLES.CUSTOMER) {
    const open = await Order.count({ where: { userId, status: { [Op.in]: ACTIVE } } });
    if (open) throw new ValidationError(`This customer has ${open} order(s) in progress. Settle or cancel them first.`);
  }
  if (role === ROLES.VENDOR_OWNER && user.vendorId) await assertVendorSettled(user.vendorId);
}
