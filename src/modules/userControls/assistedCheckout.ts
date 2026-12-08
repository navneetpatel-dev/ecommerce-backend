import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { sequelize } from '@database/models';
import { Address } from '@database/models/address.model';
import { Coupon } from '@database/models/coupon.model';
import { Order } from '@database/models/order.model';
import { User } from '@database/models/user.model';
import { ORDER_STATUS, USER_STATUS } from '@core/constants/statuses';
import { runAssistedBy } from '@core/context/requestContext';
import { NotFoundError, ValidationError } from '@core/errors';
import { logAudit } from '@modules/audit/audit.service';
import { ordersService } from '@modules/orders/orders.service';
import { cartService } from '@modules/cart/cart.service';
import { checkoutService } from '@modules/checkout/checkout.service';
import { inAppNotificationsService } from '@modules/notifications/inAppNotifications.service';
import { notificationsService } from '@modules/notifications/notifications.service';
import { findSuperAdminUserIds } from '@modules/notifications/orderNotifications';
import { assertCustomerVisible, assertNotSuperAdmin } from './adminTarget';
import { adminReason } from './userControls.dto';

type Actor = { id: string };

async function customer(userId: string): Promise<User> {
  const user = await User.findByPk(userId);
  if (!user) throw new NotFoundError('User');
  await assertCustomerVisible(userId);
  return user;
}

/** What is in the customer's cart right now, priced as they would see it. Read only. */
export async function customerCart(userId: string) {
  await customer(userId);
  return cartService.getCart(userId, null);
}

export const CartLineSchema = z.object({ variantId: z.string().uuid(), quantity: z.coerce.number().int().min(1).max(99) }).strict();
export const CartLinePatchSchema = z.object({ quantity: z.coerce.number().int().min(1).max(99) }).strict();
export const CartItemParamsSchema = z.object({ id: z.string().uuid(), itemId: z.string().uuid() }).strict();

const reasonField = { reason: adminReason };
export const CartEditSchema = z.object({ ...CartLineSchema.shape, ...reasonField }).strict();
export const CartEditQtySchema = z.object({ ...CartLinePatchSchema.shape, ...reasonField }).strict();
export const CartRemoveSchema = z.object(reasonField).strict();

async function auditCart(actor: Actor, userId: string, what: string, extra: Record<string, unknown>) {
  await logAudit({ actorId: actor.id, action: 'CUSTOMER_CART_EDITED_BY_ADMIN', entityType: 'User', entityId: userId, metadata: { userId, what, ...extra } });
}

export async function addToCustomerCart(userId: string, data: z.infer<typeof CartEditSchema>, actor: Actor) {
  await assertNotSuperAdmin(userId);
  await customer(userId);
  const cart = await cartService.addToCart(userId, null, { variantId: data.variantId, quantity: data.quantity } as never);
  await auditCart(actor, userId, 'ADD', { variantId: data.variantId, quantity: data.quantity, reason: data.reason });
  return cart;
}

export async function changeCustomerCartLine(userId: string, itemId: string, data: z.infer<typeof CartEditQtySchema>, actor: Actor) {
  await assertNotSuperAdmin(userId);
  await customer(userId);
  const cart = await cartService.updateCartItem(userId, null, itemId, { quantity: data.quantity } as never);
  await auditCart(actor, userId, 'QUANTITY', { itemId, quantity: data.quantity, reason: data.reason });
  return cart;
}

export async function removeCustomerCartLine(userId: string, itemId: string, reason: string, actor: Actor) {
  await assertNotSuperAdmin(userId);
  await customer(userId);
  const cart = await cartService.removeFromCart(userId, null, itemId);
  await auditCart(actor, userId, 'REMOVE', { itemId, reason });
  return cart;
}

/**
 * An order an admin places for the customer, from the cart the customer already has. It cannot be paid online (the
 * customer is not here to pay), so it is Cash on Delivery or paid from the customer's wallet in full.
 */
export const AssistedOrderSchema = z
  .object({
    shippingAddressId: z.string().uuid(),
    payWith: z.enum(['COD', 'WALLET']),
    couponCode: z.string().trim().max(64, 'Coupon code must be at most 64 characters').optional(),
    giftWrap: z.boolean().optional().default(false),
    giftMessage: z.string().trim().max(500, 'Gift message must be at most 500 characters').optional(),
    /** The total the admin saw on the quote; the order is refused if it moved. */
    expectedGrandTotal: z.coerce.number().min(0).optional(),
    reason: adminReason,
  })
  .strict();
export type AssistedOrderRequest = z.infer<typeof AssistedOrderSchema>;

function baseCheckoutBody(data: Omit<AssistedOrderRequest, 'reason'>) {
  return {
    shippingAddressId: data.shippingAddressId,
    couponCode: data.couponCode,
    couponCodes: undefined,
    giftWrap: data.giftWrap,
    giftMessage: data.giftMessage,
    shippingMethodByVendor: {},
  };
}

async function checkoutBody(userId: string, data: AssistedOrderRequest) {
  const base = baseCheckoutBody(data);
  if (data.payWith === 'COD') return { ...base, paymentMethod: 'COD' as const, walletAmountToUse: 0 };
  const quote = await checkoutService.getQuote(userId, { ...base, walletAmountToUse: 0, paymentMethod: 'RAZORPAY' });
  // The customer cannot pay the rest online from here, so the wallet must cover all of it.
  if (quote.walletBalance < quote.grandTotal) {
    const shortfall = Math.max(0, quote.grandTotal - quote.walletBalance);
    throw new ValidationError(
      `Wallet balance is ₹${quote.walletBalance.toFixed(2)}, but the order total is ₹${quote.grandTotal.toFixed(2)} (shortfall ₹${shortfall.toFixed(2)}). Choose Cash on Delivery, or add to the wallet first.`,
    );
  }
  return { ...base, paymentMethod: 'RAZORPAY' as const, walletAmountToUse: quote.grandTotal };
}

export async function quoteAssistedOrder(userId: string, data: Omit<AssistedOrderRequest, 'reason'>) {
  await customer(userId);
  const base = baseCheckoutBody(data);
  const paymentMethod = data.payWith === 'COD' ? ('COD' as const) : ('RAZORPAY' as const);
  return checkoutService.getQuote(userId, { ...base, walletAmountToUse: 0, paymentMethod });
}

export async function placeAssistedOrder(userId: string, data: AssistedOrderRequest, actor: Actor, key?: string) {
  await assertNotSuperAdmin(userId);
  const user = await customer(userId);
  if (user.status !== USER_STATUS.ACTIVE) throw new ValidationError('This account is blocked, so no order can be placed for it');
  if (!(await Address.findOne({ where: { id: data.shippingAddressId, userId }, attributes: ['id'] }))) throw new NotFoundError('Address');
  const body = await checkoutBody(userId, data);
  const result = await runAssistedBy(actor.id, () =>
    checkoutService.createOrderFromCart(userId, { ...body, expectedGrandTotal: data.expectedGrandTotal } as never, key),
  );
  const orderId = (result as { order?: { id?: string }; orderId?: string }).order?.id ?? (result as { orderId?: string }).orderId ?? null;
  await logAudit({
    actorId: actor.id,
    action: 'ORDER_PLACED_BY_ADMIN',
    entityType: 'User',
    entityId: userId,
    metadata: { userId, orderId, payWith: data.payWith, couponCode: data.couponCode ?? null, reason: data.reason },
  });
  return result;
}

/**
 * A one-off discount for one customer, made by an admin and good only for that customer: nobody else can use
 * it, so it can be applied during an assisted order without being a public code.
 */
export const SupportCouponSchema = z
  .object({
    type: z.enum(['PERCENTAGE', 'FIXED']),
    value: z.coerce.number().positive().max(100000),
    maxDiscount: z.coerce.number().positive().max(100000).optional(),
    validDays: z.coerce.number().int().min(1).max(30).default(7),
    reason: adminReason,
  })
  .strict()
  .refine((v) => v.type !== 'PERCENTAGE' || v.value <= 100, { message: 'A percentage is at most 100', path: ['value'] })
  .refine((v) => v.type !== 'FIXED' || v.maxDiscount == null || v.maxDiscount >= v.value, {
    message: 'Max discount cap cannot be less than the fixed discount value',
    path: ['maxDiscount'],
  });
export type SupportCouponRequest = z.infer<typeof SupportCouponSchema>;

export async function issueSupportCoupon(userId: string, data: SupportCouponRequest, actor: Actor): Promise<{ code: string; endDate: Date }> {
  await assertNotSuperAdmin(userId);
  await customer(userId);
  const code = `SUPPORT-${randomBytes(5).toString('hex').toUpperCase()}`;
  const now = new Date();
  const endDate = new Date(now.getTime() + data.validDays * 86_400_000);
  const [adminId] = await findSuperAdminUserIds(1);
  await sequelize.transaction(async (t) => {
    await Coupon.create(
      {
        code,
        type: data.type,
        value: data.value,
        maxDiscountCap: data.maxDiscount ?? null,
        minOrderValue: null,
        minQuantity: null,
        applicableScope: { type: 'all', ids: [] },
        excludedItems: { productIds: [], categoryIds: [] },
        userRestriction: { type: 'specific', value: [userId] },
        config: { supportForUserId: userId },
        usageLimitTotal: 1,
        usageLimitPerUser: 1,
        startDate: now,
        endDate,
        stackable: false,
        priority: 0,
        status: 'ACTIVE',
        discountBearer: 'PLATFORM',
        batchId: null,
        vendorId: null,
        createdById: actor.id ?? adminId,
        updatedBy: null,
        deletedBy: null,
      } as never,
      { transaction: t },
    );
    await logAudit({ actorId: actor.id, action: 'SUPPORT_COUPON_ISSUED', entityType: 'User', entityId: userId, metadata: { userId, code, type: data.type, value: data.value, reason: data.reason }, transaction: t });
  });
  const capText = data.maxDiscount != null ? ` (up to ₹${data.maxDiscount})` : '';
  const discountText =
    data.type === 'PERCENTAGE'
      ? `${data.value}% off${capText}`
      : `₹${data.value} off${capText}`;
  const daysText = `${data.validDays} day${data.validDays === 1 ? '' : 's'}`;
  await Promise.allSettled([
    notificationsService.enqueue({
      userId,
      type: 'ADMIN_MESSAGE',
      referenceType: 'User',
      referenceId: `${userId}:coupon:${code}`,
      templateData: {
        subject: `You received a promo code: ${code}`,
        message: `Support issued a one-time promo code (${code}) for your account: ${discountText}, valid for ${daysText}. Apply it at checkout before it expires.`,
      },
      actorId: actor.id,
    }),
    inAppNotificationsService.bulkCreate([
      {
        userId,
        broadcastId: null,
        title: `Promo code: ${code}`,
        message: `${discountText} · Valid for ${daysText}. Apply ${code} at checkout.`,
        ctaLabel: 'Shop now',
        ctaUrl: '/products',
        category: 'PROMOTION',
      },
    ]),
  ]).catch(() => undefined);
  return { code, endDate };
}

export const CancelOrderSchema = z.object({ reason: adminReason }).strict();
export const OrderParamsSchema = z.object({ id: z.string().uuid(), orderId: z.string().uuid() }).strict();

/**
 * Cancels one of the customer's orders for them, with the reason on record. It goes through the same admin
 * cancel the Orders screen uses, so refunds and stock behave exactly as they do there.
 */
export async function cancelCustomerOrder(userId: string, orderId: string, reason: string, actor: Actor) {
  await assertNotSuperAdmin(userId);
  await customer(userId);
  const order = await Order.findOne({ where: { id: orderId, userId }, attributes: ['id', 'status'] });
  if (!order) throw new NotFoundError('Order');
  if (order.status !== ORDER_STATUS.PENDING && order.status !== ORDER_STATUS.CONFIRMED) {
    throw new ValidationError('Only an order that has not shipped can be cancelled this way');
  }
  const result = await ordersService.updateOrderStatus(orderId, ORDER_STATUS.CANCELLED, actor.id);
  await logAudit({
    actorId: actor.id,
    action: 'ORDER_CANCELLED_FOR_CUSTOMER',
    entityType: 'User',
    entityId: userId,
    metadata: { userId, orderId, reason, before: { status: order.status }, after: { status: ORDER_STATUS.CANCELLED } },
  });
  return result;
}
