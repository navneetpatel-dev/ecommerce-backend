import { Op, type Transaction } from 'sequelize';
import { Shipment } from '@database/models/shipment.model';
import { ReturnRequest } from '@database/models/returnRequest.model';
import { toPaise, type Paise } from '@modules/pricing/money';
import { walletShareOfRefundPaise, type RefundSplitOrder } from '@modules/pricing/refundSplit';

/** COD returns go to the wallet, but may only reverse the prepaid and collected shares. */
export async function codReturnFunding(
  order: RefundSplitOrder,
  subOrderId: string,
  refundPaise: Paise,
  transaction?: Transaction,
): Promise<{ prepaid: Paise; cash: Paise }> {
  const prepaid = walletShareOfRefundPaise(order, refundPaise);
  const shipment = await Shipment.findOne({
    where: { subOrderId },
    attributes: ['codAmount', 'codCollected'],
    transaction,
  });
  if (!shipment?.codCollected) return { prepaid, cash: 0 };
  const previous = await ReturnRequest.findAll({
    where: { subOrderId, refundAmount: { [Op.ne]: null } },
    attributes: ['codCashRefundPaise', 'walletRefundAmount'],
    transaction,
  });
  // Historic rows may have credited uncollected cash. Count their entire credit
  // against the cash cap until those payments have been reconciled.
  const paid = previous.reduce((sum, row) => sum + (
    row.codCashRefundPaise == null ? toPaise(Number(row.walletRefundAmount)) : Number(row.codCashRefundPaise)
  ), 0);
  const remaining = Math.max(0, toPaise(Number(shipment.codAmount ?? 0)) - paid);
  return { prepaid, cash: Math.min(refundPaise - prepaid, remaining) };
}
