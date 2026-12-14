import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { hasPaiseFields, omitPaiseFields } from '../orderSerialize.utils';
import { mapOrderItem, mapOrderResponse, mapOrderSummaryResponse, mapSubOrder } from '../orderDisplayMappers';

describe('omitPaiseFields', () => {
  it('removes keys ending with Paise', () => {
    const result = omitPaiseFields({
      unitPrice: 100,
      unitPricePaise: 10000,
      taxAmountPaise: 1800,
    });
    assert.equal(result.unitPrice, 100);
    assert.equal('unitPricePaise' in result, false);
    assert.equal('taxAmountPaise' in result, false);
  });
});

describe('mapOrderItem', () => {
  it('does not leak paise columns', () => {
    const mapped = mapOrderItem({
      id: 'item-1',
      variantId: 'var-1',
      productName: 'Test',
      quantity: 2,
      unitPrice: 100,
      unitPricePaise: 99900,
      taxableAmount: 180,
      taxAmount: 18,
      discountAmount: 0,
      commissionAmount: 0,
      tcsAmount: 0,
      netPayoutAmount: 0,
      lineSubtotal: 200,
    });
    assert.equal(hasPaiseFields(mapped as Record<string, unknown>), false);
    assert.equal(mapped.unitPrice, 100);
    assert.equal(mapped.quantity, 2);
  });

  it('resolves live product images even when the parent product is soft-deleted', () => {
    const mapped = mapOrderItem({
      id: 'item-1',
      variantId: 'var-1',
      productName: 'Archived shirt',
      quantity: 1,
      unitPrice: 100,
      taxableAmount: 100,
      taxAmount: 0,
      discountAmount: 0,
      commissionAmount: 0,
      tcsAmount: 0,
      netPayoutAmount: 0,
      lineSubtotal: 100,
      variant: {
        attributes: { Size: 'M' },
        product: {
          slug: 'archived-shirt',
          deletedAt: new Date('2026-01-01'),
          images: [
            { url: 'https://cdn.example/archived.jpg', isPrimary: true },
          ],
        },
      },
    });
    assert.equal(mapped.imageUrl, 'https://cdn.example/archived.jpg');
    assert.equal(mapped.productSlug, null);
  });
});

describe('mapSubOrder', () => {
  it('maps historical account roles to the customer-facing cancellation actors', () => {
    assert.equal(mapSubOrder({ cancelledByRole: 'VENDOR_OWNER' }).cancelledByRole, 'VENDOR');
    assert.equal(mapSubOrder({ cancelledByRole: 'SUPER_ADMIN' }).cancelledByRole, 'ADMIN');
    assert.equal(mapSubOrder({ cancelledByRole: 'CUSTOMER' }).cancelledByRole, 'CUSTOMER');
  });

  it('does not leak paise columns', () => {
    const mapped = mapSubOrder({
      id: 'sub-1',
      orderId: 'ord-1',
      vendorId: 'ven-1',
      status: 'CONFIRMED',
      subtotal: 200,
      shippingCost: 50,
      shippingCostPaise: 5000,
      shippingDiscountAmount: 0,
      taxAmount: 18,
      taxableAmount: 180,
      discountAmount: 0,
      taxBreakdown: { cgst: 9, sgst: 9, igst: 0 },
      items: [],
    });
    assert.equal(hasPaiseFields(mapped as Record<string, unknown>), false);
    assert.equal(mapped.shippingDisplayKey, 'PAID');
    assert.equal(mapped.taxDisplayKey, 'CGST_SGST');
  });
});

describe('mapOrderSummaryResponse', () => {
  it('uses the same total as order detail after a partial COD cancellation', () => {
    const cancelled = { status: 'CANCELLED', taxableAmount: 190, taxAmount: 34.20, shippingCost: 59 };
    const kept = { status: 'DELIVERED', taxableAmount: 404, taxAmount: 72.72, shippingCost: 59 };
    const order = { totalAmount: 818.92, paymentMethod: 'COD', subOrders: [cancelled, kept] };
    assert.equal(mapOrderSummaryResponse(order).totalAmount, 535.72);
    assert.equal(mapOrderSummaryResponse(order).totalAmount, mapOrderResponse(order).totalAmount);
    assert.equal(mapOrderSummaryResponse({ ...order, subOrders: [cancelled, cancelled] }).totalAmount, 818.92);
  });

  it('returns lean order summary without nested subOrders or shippingAddress', () => {
    const raw = {
      id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
      userId: 'user-1',
      totalAmount: 499.5,
      status: 'CONFIRMED',
      paymentStatus: 'PAID',
      paymentMethod: 'RAZORPAY',
      user: { name: 'Bob' },
      createdAt: '2026-11-24T12:00:00Z',
      shippingAddress: { line1: '123 Test St', city: 'Mumbai' },
      subOrders: [{ id: 'sub-1', items: [] }],
    };
    const summary = mapOrderSummaryResponse(raw as any) as any;
    assert.equal(summary.id, 'a1b2c3d4-e5f6-7890-abcd-ef1234567890');
    assert.equal(summary.customerName, 'Bob');
    assert.equal(summary.totalAmount, 499.5);
    assert.equal(summary.status, 'CONFIRMED');
    assert.equal(summary.shippingAddress, undefined);
    assert.equal(summary.subOrders, undefined);
  });
});

describe('mapOrderResponse', () => {
  it('reports the card money refunded for cancelled parts and whole-order cancels', () => {
    const mapped = mapOrderResponse({
      id: 'order-1',
      totalAmount: 1500,
      cancelRefundStatus: 'NONE',
      cancelRefundAmountPaise: null,
      subOrders: [
        { id: 's1', status: 'CANCELLED', subtotal: 500, customerTotal: 500, cancelRefundAmountPaise: 40_000, cancelRefundStatus: 'INITIATED' },
        { id: 's2', status: 'CANCELLED', subtotal: 300, customerTotal: 300, cancelRefundAmountPaise: 24_000, cancelRefundStatus: 'FAILED' },
        { id: 's3', status: 'CONFIRMED', subtotal: 700, customerTotal: 700 },
      ],
    });
    // The failed ₹240 has not reached the card yet.
    assert.equal(mapped.cancellationRefundAmount, 400);
    assert.equal(mapped.subOrders[1]!.cancelRefundStatus, 'FAILED');
    assert.equal(mapped.subOrders[1]!.cancelRefundAmount, 240);
  });

  it('does not leak paise columns from the order or nested sub-orders', () => {
    const mapped = mapOrderResponse({
      id: 'order-1',
      userId: 'user-1',
      totalAmount: 200,
      totalAmountPaise: 20_000,
      walletAmountUsed: 0,
      discountTotal: 0,
      status: 'CONFIRMED',
      paymentStatus: 'PAID',
      subOrders: [{
        id: 'sub-1',
        orderId: 'order-1',
        vendorId: 'vendor-1',
        subtotal: 200,
        subtotalPaise: 20_000,
        shippingCost: 0,
        shippingDiscountAmount: 0,
        taxableAmount: 200,
        taxAmount: 0,
        discountAmount: 0,
        items: [],
      }],
    });

    assert.equal(hasPaiseFields(mapped as Record<string, unknown>), false);
    assert.equal(
      hasPaiseFields(mapped.subOrders[0] as Record<string, unknown>),
      false,
    );
  });

  it('preserves mixed GST semantics from raw sub-order tax breakdowns', () => {
    const mapped = mapOrderResponse({
      id: 'order-mixed-tax',
      userId: 'user-1',
      totalAmount: 236,
      walletAmountUsed: 0,
      discountTotal: 0,
      status: 'CONFIRMED',
      paymentStatus: 'PAID',
      subOrders: [
        {
          id: 'sub-mixed',
          subtotal: 200,
          shippingCost: 0,
          shippingDiscountAmount: 0,
          taxableAmount: 200,
          taxAmount: 36,
          taxBreakdown: { cgst: 9, sgst: 9, igst: 18 },
          discountAmount: 0,
          items: [],
        },
      ],
    });

    assert.equal(mapped.subOrders[0]?.taxDisplayKey, 'GST');
    assert.equal(mapped.taxDisplayKey, 'GST');
  });
});

describe('order bill as the customer saw it (GST included)', () => {
  const vendor = { id: 'v1', businessName: 'Seller' };

  it('shows each line with GST and what the coupon took off, adding up to the total', () => {
    // Two ₹1,000 (pre-GST) pieces at 18% IGST and a ₹200 coupon (₹169.49 off pre-GST).
    const couponed = {
      id: 'i1',
      quantity: 2,
      unitPrice: 1000,
      lineSubtotal: 2000,
      discountAmount: 169.49,
      taxableAmount: 1830.51,
      taxAmount: 329.49,
      taxBreakdown: { cgst: 0, sgst: 0, igst: 329.49, total: 329.49, gstPercentage: 18 },
    };
    const plain = {
      id: 'i2',
      quantity: 1,
      unitPrice: 99.99,
      lineSubtotal: 99.99,
      discountAmount: 0,
      taxableAmount: 99.99,
      taxAmount: 18,
      taxBreakdown: { cgst: 9, sgst: 9, igst: 0, total: 18, gstPercentage: 18 },
    };
    const item = mapOrderItem(couponed);
    assert.equal(item.displayUnitPrice, 1180);
    assert.equal(item.lineDisplaySubtotal, 2360);
    // No coupon: exactly what was paid for the line.
    assert.equal(mapOrderItem(plain).lineDisplaySubtotal, 117.99);

    const order = mapOrderResponse({
      id: 'o1',
      totalAmount: 2277.99,
      walletAmountUsed: 0,
      paymentMethod: 'COD',
      subOrders: [
        {
          id: 's1',
          vendor,
          status: 'CONFIRMED',
          subtotal: 2099.99,
          shippingCost: 0,
          shippingDiscountAmount: 0,
          discountAmount: 169.49,
          taxableAmount: 1930.5,
          taxAmount: 347.49,
          items: [couponed, plain],
        },
      ],
    });
    assert.equal(order.itemsTotal, 2477.99);
    assert.equal(order.couponSavings, 200);
    // items − coupon savings + shipping = total
    assert.equal(Math.round((order.itemsTotal - order.couponSavings) * 100), Math.round(order.totalAmount * 100));
  });
});

describe('order bill after returns', () => {
  const vendor = { id: 'v1', businessName: 'Seller' };
  const kept = {
    id: 'k1',
    quantity: 1,
    unitPrice: 1000,
    lineSubtotal: 1000,
    discountAmount: 0,
    taxableAmount: 1000,
    taxAmount: 180,
    taxBreakdown: { cgst: 0, sgst: 0, igst: 180, total: 180, gstPercentage: 18 },
  };
  // Fully returned: the line is zeroed and its breakdown cleared.
  const returned = {
    id: 'r1',
    quantity: 1,
    unitPrice: 500,
    lineSubtotal: 0,
    discountAmount: 0,
    taxableAmount: 0,
    taxAmount: 0,
    taxBreakdown: null,
  };

  function order(totalAmount: number, giftWrapFeeAmount: number | null = null) {
    return mapOrderResponse({
      id: 'o1',
      totalAmount,
      giftWrapFeeAmount,
      walletAmountUsed: 0,
      paymentMethod: 'COD',
      subOrders: [
        {
          id: 's1',
          vendor,
          status: 'DELIVERED',
          subtotal: 1000,
          shippingCost: 49,
          shippingDiscountAmount: 0,
          discountAmount: 0,
          taxableAmount: 1000,
          taxAmount: 180,
          items: [kept, returned],
        },
      ],
    });
  }

  it('leaves a fully returned line off the bill instead of dropping the bill', () => {
    const bill = order(1229);
    assert.equal(bill.itemsTotal, 1180);
    assert.equal(bill.couponSavings, 0);
    assert.equal(bill.returnAdjustment, null);
  });

  it('shows shipping refunded or a return fee kept, so the bill adds up to the total', () => {
    // The ₹49 shipping was refunded with the return: the total is ₹49 less than the rows.
    assert.deepEqual(order(1180).returnAdjustment, { amount: 49, credit: true });
    // A ₹30 return shipping fee was kept from the refund.
    assert.deepEqual(order(1259).returnAdjustment, { amount: 30, credit: false });
  });

  it('counts the gift-wrap fee in the bill', () => {
    assert.equal(order(1279, 50).returnAdjustment, null);
  });
});
