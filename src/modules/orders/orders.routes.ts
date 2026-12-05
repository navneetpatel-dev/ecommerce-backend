import { Router } from 'express';
import * as ordersController from './orders.controller';
import { authenticate } from '@middleware/auth.middleware';
import { authorize, requireCustomer } from '@middleware/rbac.middleware';
import { validate } from '@middleware/validate.middleware';
import { PERMISSIONS } from '@core/permissions/permissionKeys';
import { GetOrdersQuerySchema, UpdateOrderStatusSchema } from './orders.dto';

const router = Router();

router.get('/', authenticate, validate(GetOrdersQuerySchema, 'query'), ordersController.getOrders);
router.get('/:id', authenticate, ordersController.getOrderById);
router.post('/:id/cancel', authenticate, requireCustomer, ordersController.cancelOrder);
router.post('/:id/retry-refund', authenticate, authorize(PERMISSIONS.ORDER_REFUND), ordersController.retryCancelRefund);
router.patch('/:id/status', authenticate, authorize(PERMISSIONS.ORDER_MANAGE), validate(UpdateOrderStatusSchema), ordersController.updateOrderStatus);

export default router;
