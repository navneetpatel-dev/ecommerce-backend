import assert from 'node:assert/strict';
import { Op } from 'sequelize';
import { GetSubOrdersQuerySchema } from '@modules/suborders/suborders.dto';
import { afterEach, describe, it, mock } from 'node:test';
import { SubOrder } from '@database/models/subOrder.model';
import { CouponUsage } from '@database/models/couponUsage.model';
import { Order } from '@database/models/order.model';
import { ProductVariant } from '@database/models/productVariant.model';
import { CommissionLedger } from '@database/models/commissionLedger.model';
import { TcsLedger } from '@database/models/tcsLedger.model';
import { WalletLedger } from '@database/models/walletLedger.model';
import { sequelize } from '@database/models';
import { AuditLog } from '@database/models/auditLog.model';
import { subordersService } from '@modules/suborders/suborders.service';
import { walletService } from '@modules/wallet/wallet.service';
import { paymentsService } from '@modules/payments/payments.service';
import { notificationsService } from '@modules/notifications/notifications.service';
import {
  ORDER_STATUS,
  PAYMENT_METHOD,
  PAYMENT_STATUS,
} from '@core/constants/statuses';
import { toPaise } from '@modules/pricing/money';

const SUB_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const SUB_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const ORDER_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

describe('SubordersService cancellation refund split', () => {
  afterEach(() => {
    mock.restoreAll();
  });

  let subOrderUpdates: Array<Record<string, unknown>> = [];

  function stubCancellationBase(mockSubOrder: {
    id: string;
    orderId: string;
    status: string;
    subtotal: number;
    customerTotal: number;
    update: (fields: unknown) => Promise<void>;
    reload: () => Promise<unknown>;
  }) {
    mock.method(sequelize, 'transaction', async (callback: (t: unknown) => Promise<unknown>) => {
      return callback({ LOCK: { UPDATE: 'UPDATE' } });
    });

    mock.method(SubOrder, 'findByPk', async (_id: string, options?: { include?: unknown }) => {
      if (options?.include) {
        return {
          ...mockSubOrder,
          items: [{ variantId: 'var-1', quantity: 1 }],
          order: { id: ORDER_ID, userId: 'user-123' },
        } as unknown as SubOrder;
      }
      return mockSubOrder as unknown as SubOrder;
    });

    subOrderUpdates = [];
    mock.method(SubOrder, 'update', async (values: Record<string, unknown>) => {
      subOrderUpdates.push(values);
      return [1] as never;
    });
    mock.method(ProductVariant, 'increment', async () => undefined);
    mock.method(CommissionLedger, 'destroy', async () => 1);
    mock.method(TcsLedger, 'destroy', async () => 1);
    mock.method(notificationsService, 'sendOrderCancelled', () => undefined);
    mock.method(notificationsService, 'sendSubOrderCancelled', () => undefined);
    mock.method(AuditLog, 'create', async () => ({}) as never);
  }

  it('full cancel of mixed-payment last suborder credits wallet once for the wallet share and refunds Razorpay for the rest', async () => {
    const mockSubOrder = {
      id: SUB_A,
      orderId: ORDER_ID,
      status: ORDER_STATUS.CONFIRMED,
      subtotal: 1000,
      customerTotal: 1000,
      update: async () => undefined,
      reload: async () => mockSubOrder,
    };
    stubCancellationBase(mockSubOrder);

    const creditAmounts: number[] = [];
    mock.method(walletService, 'credit', async (_userId: string, amount: number) => {
      creditAmounts.push(amount);
      return {} as never;
    });

    mock.method(WalletLedger, 'findOne', async () => null);
    // No earlier part of this order was cancelled, so no wallet share was returned yet.
    mock.method(WalletLedger, 'findAll', async () => []);

    mock.method(Order, 'findByPk', async () => ({
      id: ORDER_ID,
      userId: 'user-123',
      paymentStatus: PAYMENT_STATUS.PAID,
      paymentMethod: PAYMENT_METHOD.RAZORPAY,
      status: ORDER_STATUS.CONFIRMED,
      totalAmount: 1000,
      originalTotalAmount: 1000,
      walletAmountUsed: 300,
      razorpayAmountPaid: 700,
      razorpayPaymentId: 'pay_mixed_1',
    }) as unknown as Order);

    mock.method(SubOrder, 'findAll', async () => [
      { id: SUB_A, status: ORDER_STATUS.CANCELLED, customerTotal: 1000, subtotal: 1000 },
    ] as unknown as SubOrder[]);

    // No coupon on the order: nothing to give back when the last part is cancelled.

    mock.method(CouponUsage, 'findAll', async () => []);

    mock.method(Order, 'update', async () => [1]);

    const razorpayAmounts: number[] = [];
    mock.method(paymentsService, 'createRazorpayRefund', async (_paymentId: string, amountPaise: number) => {
      razorpayAmounts.push(amountPaise);
      return 'rfnd_mixed_1';
    });

    await subordersService.updateStatus(SUB_A, ORDER_STATUS.CANCELLED, undefined, 'actor-1');

    const walletSum = creditAmounts.reduce((s, n) => s + n, 0);
    assert.equal(creditAmounts.length >= 1, true);
    assert.equal(walletSum, 300);
    assert.equal(
      creditAmounts.some((n) => n === 1000 || n === 1300),
      false,
    );
    assert.equal(razorpayAmounts.length, 1);
    assert.equal(razorpayAmounts[0], toPaise(700));
  });

  it('partial cancel of a cash-only order refunds only that suborder and does not roll back order wallet', async () => {
    const mockSubOrder = {
      id: SUB_A,
      orderId: ORDER_ID,
      status: ORDER_STATUS.CONFIRMED,
      subtotal: 500,
      customerTotal: 500,
      update: async () => undefined,
      reload: async () => mockSubOrder,
    };
    stubCancellationBase(mockSubOrder);

    const creditAmounts: number[] = [];
    mock.method(walletService, 'credit', async (_userId: string, amount: number) => {
      creditAmounts.push(amount);
      return {} as never;
    });

    let walletLedgerLookups = 0;
    mock.method(WalletLedger, 'findOne', async () => {
      walletLedgerLookups += 1;
      return null;
    });

    mock.method(Order, 'findByPk', async () => ({
      id: ORDER_ID,
      userId: 'user-123',
      paymentStatus: PAYMENT_STATUS.PAID,
      paymentMethod: PAYMENT_METHOD.RAZORPAY,
      status: ORDER_STATUS.CONFIRMED,
      totalAmount: 1000,
      originalTotalAmount: 1000,
      walletAmountUsed: 0,
      razorpayAmountPaid: 1000,
      razorpayPaymentId: 'pay_cash_1',
    }) as unknown as Order);

    mock.method(SubOrder, 'findAll', async () => [
      { id: SUB_A, status: ORDER_STATUS.CANCELLED, customerTotal: 500, subtotal: 500 },
      { id: SUB_B, status: ORDER_STATUS.CONFIRMED, customerTotal: 500, subtotal: 500 },
    ] as unknown as SubOrder[]);

    let parentOrderUpdated = false;
    // No coupon on the order: nothing to give back when the last part is cancelled.
    mock.method(CouponUsage, 'findAll', async () => []);
    mock.method(Order, 'update', async () => {
      parentOrderUpdated = true;
      return [1];
    });

    const razorpayAmounts: number[] = [];
    mock.method(paymentsService, 'createRazorpayRefund', async (_paymentId: string, amountPaise: number) => {
      razorpayAmounts.push(amountPaise);
      return 'rfnd_partial_1';
    });

    await subordersService.updateStatus(SUB_A, ORDER_STATUS.CANCELLED, undefined, 'actor-1');

    const walletSum = creditAmounts.reduce((s, n) => s + n, 0);
    assert.equal(walletSum, 0);
    assert.equal(creditAmounts.length, 0);
    assert.equal(walletLedgerLookups, 0);
    assert.equal(parentOrderUpdated, false);
    assert.equal(razorpayAmounts.length, 1);
    assert.equal(razorpayAmounts[0], toPaise(500));
    // The part records its own card refund, though it is not the order's last part.
    assert.deepEqual(subOrderUpdates, [
      { cancelRefundAmountPaise: toPaise(500), cancelRefundStatus: 'PENDING', cancelRazorpayRefundId: null },
      { cancelRefundStatus: 'INITIATED', cancelRazorpayRefundId: 'rfnd_partial_1' },
    ]);
  });

  it('records FAILED on the part when its card refund cannot be issued', async () => {
    const mockSubOrder = {
      id: SUB_A,
      orderId: ORDER_ID,
      status: ORDER_STATUS.CONFIRMED,
      subtotal: 500,
      customerTotal: 500,
      update: async () => undefined,
      reload: async () => ({ ...mockSubOrder, order: { id: ORDER_ID, userId: 'user-123' } }),
    };
    stubCancellationBase(mockSubOrder);
    mock.method(walletService, 'credit', async () => ({}) as never);
    mock.method(WalletLedger, 'findOne', async () => null);
    mock.method(Order, 'findByPk', async () => ({
      id: ORDER_ID,
      userId: 'user-123',
      paymentStatus: PAYMENT_STATUS.PAID,
      paymentMethod: PAYMENT_METHOD.RAZORPAY,
      status: ORDER_STATUS.CONFIRMED,
      totalAmount: 1000,
      originalTotalAmount: 1000,
      walletAmountUsed: 0,
      razorpayAmountPaid: 1000,
      razorpayPaymentId: 'pay_cash_1',
    }) as unknown as Order);
    mock.method(SubOrder, 'findAll', async () => [
      { id: SUB_A, status: ORDER_STATUS.CANCELLED, customerTotal: 500, subtotal: 500 },
      { id: SUB_B, status: ORDER_STATUS.CONFIRMED, customerTotal: 500, subtotal: 500 },
    ] as unknown as SubOrder[]);
    mock.method(CouponUsage, 'findAll', async () => []);
    const orderUpdate = mock.method(Order, 'update', async () => [1]);
    mock.method(paymentsService, 'createRazorpayRefund', async () => {
      throw new Error('gateway down');
    });

    const orderEmail = mock.method(notificationsService, 'sendOrderCancelled', () => undefined);
    const partEmail = mock.method(notificationsService, 'sendSubOrderCancelled', () => undefined);
    await subordersService.updateStatus(SUB_A, ORDER_STATUS.CANCELLED, undefined, 'actor-1');

    // One part of two: the customer hears about the part, not a cancelled order.
    assert.equal(partEmail.mock.callCount(), 1);
    assert.equal(orderEmail.mock.callCount(), 0);
    assert.equal(subOrderUpdates.at(-1)?.cancelRefundStatus, 'FAILED');
    assert.ok(subOrderUpdates.at(-1)?.cancelRefundLastAttemptAt instanceof Date);
    // Not the last part: the order's own refund status is left alone.
    assert.equal(orderUpdate.mock.callCount(), 0);
  });

  it('refuses to cancel an already-cancelled part, so restock and refunds never run twice', async () => {
    const mockSubOrder = {
      id: SUB_A,
      orderId: ORDER_ID,
      status: ORDER_STATUS.CANCELLED,
      subtotal: 500,
      customerTotal: 500,
      update: async () => undefined,
      reload: async () => mockSubOrder,
    };
    stubCancellationBase(mockSubOrder);
    mock.method(Order, 'findByPk', async () => ({ id: ORDER_ID }) as unknown as Order);
    const restock = mock.method(ProductVariant, 'increment', async () => undefined);
    const credit = mock.method(walletService, 'credit', async () => ({}) as never);
    const refund = mock.method(paymentsService, 'createRazorpayRefund', async () => 'rfnd_x');

    await assert.rejects(
      subordersService.updateStatus(SUB_A, ORDER_STATUS.CANCELLED, undefined, 'actor-1'),
      /Cannot move an order from CANCELLED to CANCELLED/,
    );
    assert.equal(restock.mock.callCount(), 0);
    assert.equal(credit.mock.callCount(), 0);
    assert.equal(refund.mock.callCount(), 0);
  });

  it('refuses to confirm, ship or cancel a part of an online order still awaiting payment', async () => {
    const mockSubOrder = {
      id: SUB_A,
      orderId: ORDER_ID,
      status: ORDER_STATUS.PENDING,
      subtotal: 500,
      customerTotal: 500,
      update: async () => undefined,
      reload: async () => mockSubOrder,
    };
    stubCancellationBase(mockSubOrder);
    mock.method(Order, 'findByPk', async () => ({
      id: ORDER_ID,
      paymentMethod: PAYMENT_METHOD.RAZORPAY,
      paymentStatus: PAYMENT_STATUS.PENDING,
    }) as unknown as Order);
    const restock = mock.method(ProductVariant, 'increment', async () => undefined);

    for (const next of [ORDER_STATUS.CONFIRMED, ORDER_STATUS.SHIPPED, ORDER_STATUS.CANCELLED]) {
      await assert.rejects(
        subordersService.updateStatus(SUB_A, next, 'AWB123', 'actor-1'),
        /awaiting payment/,
      );
    }
    assert.equal(restock.mock.callCount(), 0);
    assert.equal(subOrderUpdates.length, 0);
  });

  it('combines payment and order-date filters with the authenticated vendor scope', async () => {
    let capturedOptions: Record<string, unknown> | undefined;
    mock.method(SubOrder, 'findAndCountAll', async (options: Record<string, unknown>) => {
      capturedOptions = options;
      return {
        rows: [],
        count: 0,
      };
    });

    const query = GetSubOrdersQuerySchema.parse({
      page: 1,
      limit: 10,
      status: ORDER_STATUS.PROCESSING,
      search: 'INV-2026',
      vendorId: 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',
      paymentStatus: PAYMENT_STATUS.PENDING,
      paymentMethod: PAYMENT_METHOD.COD,
      createdFrom: '2026-12-14',
      createdTo: '2026-12-14',
    });
    const result = await subordersService.list('vendor-1', query);

    assert.equal(result.pagination.total, 0);
    assert.ok(capturedOptions);
    const where = capturedOptions.where as Record<string, unknown>;
    assert.equal(where.vendorId, 'vendor-1');
    assert.equal(where.status, ORDER_STATUS.PROCESSING);
    assert.ok((where as Record<symbol, unknown>)[Op.and]);
    const includes = capturedOptions.include as Array<{ as: string; required?: boolean; where?: unknown }>;
    const parentOrder = includes.find((include) => include.as === 'order');
    assert.equal(parentOrder?.required, true);
    assert.deepEqual(parentOrder?.where, {
      [Op.or]: [
        { paymentMethod: PAYMENT_METHOD.COD },
        { paymentStatus: { [Op.ne]: PAYMENT_STATUS.PENDING } },
      ],
      paymentStatus: PAYMENT_STATUS.PENDING,
      paymentMethod: PAYMENT_METHOD.COD,
      createdAt: {
        [Op.gte]: new Date('2026-12-13T18:30:00.000Z'),
        [Op.lte]: new Date('2026-12-14T18:29:59.999Z'),
      },
    });
  });
});
