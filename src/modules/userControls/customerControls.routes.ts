import { Router } from 'express';
import { authenticate } from '@middleware/auth.middleware';
import { authorize } from '@middleware/rbac.middleware';
import { validate } from '@middleware/validate.middleware';
import { sensitiveAdminRateLimiter } from '@middleware/rateLimiter.middleware';
import { PERMISSIONS } from '@core/permissions/permissionKeys';
import { AddressParamsSchema, BlacklistAddressSchema, CreateAddressSchema, EditAddressSchema, VerifyAddressSchema } from './adminAddresses';
import { AssistedOrderSchema, CancelOrderSchema, OrderParamsSchema, CartEditQtySchema, CartEditSchema, CartItemParamsSchema, CartRemoveSchema, SupportCouponSchema } from './assistedCheckout';
import { ContentItemsQuerySchema, ModerateContentSchema } from './contentModeration';
import { AdjustBalanceSchema, CustomerListQuerySchema } from './customerViews';
import { IdParamsSchema } from './userControls.dto';
import { customerControls as c } from './customerControls.controller';

const router = Router();
const read = [authenticate, authorize(PERMISSIONS.USER_MANAGE), validate(IdParamsSchema, 'params')];
const write = [...read, sensitiveAdminRateLimiter];

// What the customer detail tabs show.
router.get('/:id/returns', ...read, validate(CustomerListQuerySchema, 'query'), c.returns);
router.get('/:id/tickets', ...read, validate(CustomerListQuerySchema, 'query'), c.tickets);
router.get('/:id/wallet', ...read, validate(CustomerListQuerySchema, 'query'), c.wallet);
router.get('/:id/cashback', ...read, c.cashback);
router.post('/:id/wallet-adjust', authenticate, authorize(PERMISSIONS.WALLET_ADJUST), sensitiveAdminRateLimiter, validate(IdParamsSchema, 'params'), validate(AdjustBalanceSchema), c.adjustBalance);

// Saved delivery addresses.
// The list has its own path: the plain `/:id/addresses` already exists and is left as it was.
router.get('/:id/admin-addresses', ...read, c.addresses);
router.post('/:id/admin-addresses', ...write, validate(CreateAddressSchema), c.createAddress);
router.patch('/:id/addresses/:addressId', ...write.slice(0, 2), sensitiveAdminRateLimiter, validate(AddressParamsSchema, 'params'), validate(EditAddressSchema), c.editAddress);
router.post('/:id/addresses/:addressId/verify', ...write.slice(0, 2), sensitiveAdminRateLimiter, validate(AddressParamsSchema, 'params'), validate(VerifyAddressSchema), c.verifyAddress);
router.post('/:id/addresses/:addressId/blacklist', ...write.slice(0, 2), sensitiveAdminRateLimiter, validate(AddressParamsSchema, 'params'), validate(BlacklistAddressSchema), c.blacklistAddress);
router.post('/:id/addresses/:addressId/unblacklist', ...write.slice(0, 2), sensitiveAdminRateLimiter, validate(AddressParamsSchema, 'params'), validate(VerifyAddressSchema), c.unblacklistAddress);

// The customer's cart and an order placed for them.
router.get('/:id/cart', ...read, c.cart);
router.post('/:id/cart/items', ...write, validate(CartEditSchema), c.addCartLine);
router.patch('/:id/cart/items/:itemId', ...write.slice(0, 2), sensitiveAdminRateLimiter, validate(CartItemParamsSchema, 'params'), validate(CartEditQtySchema), c.changeCartLine);
router.delete('/:id/cart/items/:itemId', ...write.slice(0, 2), sensitiveAdminRateLimiter, validate(CartItemParamsSchema, 'params'), validate(CartRemoveSchema), c.removeCartLine);
router.post('/:id/assisted-quote', ...write, validate(AssistedOrderSchema.omit({ reason: true })), c.quote);
router.post('/:id/assisted-orders', ...write, validate(AssistedOrderSchema), c.placeOrder);
router.post('/:id/orders/:orderId/cancel', ...write.slice(0, 2), sensitiveAdminRateLimiter, validate(OrderParamsSchema, 'params'), validate(CancelOrderSchema), c.cancelOrder);
router.post('/:id/support-coupon', ...write, validate(SupportCouponSchema), c.supportCoupon);

// One-click moderation of everything the customer posted.
router.get('/:id/content-counts', ...read, c.contentCounts);
router.get('/:id/content-items', ...read, validate(ContentItemsQuerySchema, 'query'), c.contentItems);
router.post('/:id/moderate-content', ...write, validate(ModerateContentSchema), c.moderateContent);

export const customerControlsRouter = router;
