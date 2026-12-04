import { sequelize } from '@database/models';
import { Order } from '@database/models/order.model';
import { AppError } from '@core/errors/AppError';
import { NotFoundError } from '@core/errors/NotFoundError';
import { ERROR_CODES, ERROR_MESSAGES } from '@core/constants/errors';
import { ORDER_STATUS, PAYMENT_METHOD, PAYMENT_STATUS } from '@core/constants/statuses';
import { env } from '@config/env';
import { toPaise } from '@modules/pricing/money';
import { checkoutAmountDue } from '@modules/pricing/displayMoney';
import { paymentsService } from '@modules/payments/payments.service';
import { unpaidOrders } from '@modules/payments/unpaidOrderCancel';
import { discardUnreachedOrder } from './paymentProviderErrors';

/** The local order already exists. Serialize initial gateway setup with any replay or cancellation. */
export async function checkoutPaymentSession(orderId: string) {
  const result = await sequelize.transaction(async (t) => {
    const order = await Order.findByPk(orderId, { transaction: t, lock: t.LOCK.UPDATE, paranoid: false });
    if (!order) throw new NotFoundError('Order');
    if (order.deletedAt) throw new AppError('Payment setup failed. Review your cart before trying again.', 409, 'CHECKOUT_RETRY_REQUIRED');
    if (order.paymentMethod !== PAYMENT_METHOD.RAZORPAY ||
        order.paymentStatus === PAYMENT_STATUS.PAID ||
        order.status === ORDER_STATUS.CANCELLED) return { orderId };

    const remainder = checkoutAmountDue(order.totalAmount, Number(order.walletAmountUsed ?? 0));
    if (order.razorpayOrderId) {
      if (!env.RAZORPAY_KEY_ID) {
        throw new AppError(ERROR_MESSAGES.RAZORPAY_NOT_CONFIGURED, 503, ERROR_CODES.RAZORPAY_NOT_CONFIGURED);
      }
      return {
        orderId,
        razorpayOrderId: order.razorpayOrderId,
        amount: toPaise(remainder),
        currency: 'INR',
        keyId: env.RAZORPAY_KEY_ID,
        ...(env.RAZORPAY_CHECKOUT_CONFIG_ID ? { checkoutConfigId: env.RAZORPAY_CHECKOUT_CONFIG_ID } : {}),
      };
    }

    try {
      return { orderId, ...await paymentsService.createRazorpayOrderForOrder(order, remainder, t) };
    } catch (error) {
      await unpaidOrders.cancel({ id: orderId }, t);
      return { error: await discardUnreachedOrder(orderId, error, t) };
    }
  });
  if ('error' in result) throw result.error;
  return result;
}
