import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  formatInrAmount,
  formatInvoiceDate,
  formatInvoiceMoney,
  invoiceFundingMethodLabel,
  invoicePaymentSplit,
  paymentMethodLabel,
  paymentStatusLabel,
  renderTaxInvoicePdf,
  rupeesInWords,
  toTaxInvoiceSource,
  toTaxInvoiceSourceFromPlatformInvoice,
  toTaxInvoiceSourceFromSubOrder,
} from '../taxInvoicePdf';

describe('taxInvoicePdf formatters', () => {
  it('groups rupees with the Indian lakh/crore pattern', () => {
    assert.equal(formatInrAmount(291769.74), '2,91,769.74');
    assert.equal(formatInvoiceMoney(271371.3), 'Rs 2,71,371.30');
  });

  it('formats invoice dates from the UTC calendar day', () => {
    assert.equal(formatInvoiceDate(new Date('2026-08-31T18:30:00.000Z')), '31 Aug 2026');
  });

  it('maps payment labels for the invoice header', () => {
    assert.equal(paymentMethodLabel('RAZORPAY'), 'Razorpay');
    assert.equal(paymentMethodLabel('COD'), 'Cash on delivery');
    assert.equal(paymentMethodLabel(null), '--');
    assert.equal(paymentStatusLabel('PENDING'), 'Pending');
    assert.equal(paymentStatusLabel('PAID'), 'Paid');
  });

  it("shows each invoice's own share of the wallet and card payment", () => {
    // ₹1500 order: ₹300 wallet + ₹1200 card, split into a ₹1000 and a ₹500 invoice.
    const order = {
      id: 'o1',
      createdAt: new Date(),
      paymentMethod: 'RAZORPAY',
      paymentStatus: 'PAID',
      walletAmountUsed: 300,
      razorpayAmountPaid: 1200,
      originalTotalAmount: 1500,
      totalAmount: 1500,
      razorpayPaymentId: 'pay_1',
    };
    assert.deepEqual(invoicePaymentSplit(order, 500), {
      walletAmountUsed: 100,
      razorpayAmountPaid: 400,
      cashOnDeliveryAmount: 0,
    });
    assert.deepEqual(invoicePaymentSplit(order, 1000), {
      walletAmountUsed: 200,
      razorpayAmountPaid: 800,
      cashOnDeliveryAmount: 0,
    });
    const cod = { ...order, paymentMethod: 'COD', razorpayAmountPaid: 0, razorpayPaymentId: null };
    const split = invoicePaymentSplit(cod, 500);
    assert.deepEqual(split, { walletAmountUsed: 100, razorpayAmountPaid: 0, cashOnDeliveryAmount: 400 });
    assert.equal(
      invoiceFundingMethodLabel({ paymentMethod: 'COD', totalAmount: 500, ...split }),
      'Wallet + Cash on delivery',
    );
  });

  it('maps invoice funding method from wallet split', () => {
    assert.equal(
      invoiceFundingMethodLabel({
        paymentMethod: 'RAZORPAY',
        walletAmountUsed: 250,
        razorpayAmountPaid: 0,
        totalAmount: 250,
      }),
      'Wallet',
    );
    assert.equal(
      invoiceFundingMethodLabel({
        paymentMethod: 'RAZORPAY',
        walletAmountUsed: 50,
        razorpayAmountPaid: 200,
        totalAmount: 250,
      }),
      'Wallet + Razorpay',
    );
    assert.equal(
      invoiceFundingMethodLabel({
        paymentMethod: 'RAZORPAY',
        walletAmountUsed: 0,
        razorpayAmountPaid: 250,
        totalAmount: 250,
      }),
      'Razorpay',
    );
  });

  it('converts amounts to Indian-system words', () => {
    assert.equal(
      rupeesInWords(310516.87),
      'Rupees Three Lakh Ten Thousand Five Hundred Sixteen and Eighty Seven Paise Only',
    );
  });
});

describe('renderTaxInvoicePdf', () => {
  it('writes a non-empty PDF buffer', async () => {
    const pdf = await renderTaxInvoicePdf({
      invoiceNo: 'TW/2526/00000001',
      orderId: '992c2f63-a976-4600-bfec-169f675305f8',
      invoiceDate: new Date('2026-08-31T00:00:00.000Z'),
      paymentMethod: 'RAZORPAY',
      paymentStatus: 'PENDING',
      totalAmount: 310516.87,
      buyerName: 'Ada Lovelace',
      shippingAddress: {
        line1: '604 MG Road',
        city: 'Chennai',
        state: 'Tamil Nadu',
        pincode: '16355',
        country: 'India',
      },
      seller: {
        businessName: 'TechWorld',
        gstNumber: '29AABC0000N1Z1',
        state: 'Karnataka',
        items: [
          {
            productName: 'Electronics Max 222',
            sku: 'EL-222',
            hsn: '--',
            quantity: 95,
            unitPrice: 2856.54,
            taxable: 271371.3,
            cgst: 0,
            sgst: 0,
            igst: 13568.56,
          },
        ],
      },
    });
    assert.ok(pdf.length > 1000);
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  });

  it('renders wallet funding meta without shrinking grand total', async () => {
    const pdf = await renderTaxInvoicePdf({
      invoiceNo: 'TW/2526/00000009',
      orderId: 'wallet-order-1',
      invoiceDate: new Date('2026-08-31T00:00:00.000Z'),
      paymentMethod: 'RAZORPAY',
      paymentStatus: 'PAID',
      walletAmountUsed: 100,
      razorpayAmountPaid: 150,
      totalAmount: 250,
      buyerName: 'Ada Lovelace',
      seller: {
        businessName: 'TechWorld',
        gstNumber: '29AABC0000N1Z1',
        state: 'Karnataka',
        items: [
          {
            productName: 'Gadget',
            sku: 'G-1',
            hsn: '8517',
            quantity: 1,
            unitPrice: 211.86,
            taxable: 211.86,
            cgst: 0,
            sgst: 0,
            igst: 38.14,
          },
        ],
      },
    });
    assert.ok(pdf.length > 1000);
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  });
});

describe('toTaxInvoiceSourceFromSubOrder', () => {
  it('maps a single sub-order with HSN and customerTotal', () => {
    const source = toTaxInvoiceSourceFromSubOrder(
      {
        id: '992c2f63-a976-4600-bfec-169f675305f8',
        createdAt: new Date('2026-08-31T00:00:00.000Z'),
        paymentMethod: 'RAZORPAY',
        paymentStatus: 'PENDING',
        user: { name: 'Ada Lovelace' },
        shippingAddress: {
          line1: '604 MG Road',
          line2: null,
          city: 'Chennai',
          state: 'Tamil Nadu',
          pincode: '16355',
          country: 'India',
        },
      },
      {
        id: 'sub-1',
        taxInvoiceNumber: 'TW/2526/00000001',
        taxInvoiceIssuedAt: new Date('2026-08-31T00:00:00.000Z'),
        customerTotal: 284939.86,
        vendor: {
          businessName: 'TechWorld',
          gstNumber: '29AABC0000N1Z1',
          state: 'Karnataka',
        },
        items: [
          {
            id: 'item-a',
            productName: 'Electronics Max 222',
            quantity: 95,
            unitPrice: 2856.54,
            taxableAmount: 271371.3,
            taxBreakdown: { cgst: 0, sgst: 0, igst: 13568.56 },
            variant: { sku: 'EL-222', product: { categoryId: 'cat-a' } },
          },
        ],
      },
      new Map([['item-a', 'HSN00001234']]),
    );

    assert.equal(source.invoiceNo, 'TW/2526/00000001');
    assert.equal(source.buyerName, 'Ada Lovelace');
    assert.equal(source.totalAmount, 284939.86);
    assert.equal(source.seller.items[0]?.hsn, 'HSN00001234');
  });

  it('threads walletAmountUsed and razorpayAmountPaid from the order', () => {
    const source = toTaxInvoiceSourceFromSubOrder(
      {
        id: 'wallet-order',
        createdAt: new Date('2026-08-31T00:00:00.000Z'),
        paymentMethod: 'RAZORPAY',
        paymentStatus: 'PAID',
        walletAmountUsed: 100,
        razorpayAmountPaid: 184.86,
        user: { name: 'Ada Lovelace' },
      },
      {
        id: 'sub-wallet',
        taxInvoiceNumber: 'TW/2526/00000010',
        taxInvoiceIssuedAt: new Date('2026-08-31T00:00:00.000Z'),
        customerTotal: 284.86,
        vendor: {
          businessName: 'TechWorld',
          gstNumber: '29AABC0000N1Z1',
          state: 'Karnataka',
        },
        items: [
          {
            productName: 'Gadget',
            quantity: 1,
            unitPrice: 241.41,
            taxableAmount: 241.41,
            taxBreakdown: { cgst: 0, sgst: 0, igst: 43.45 },
            variant: { sku: 'G-1', product: { categoryId: 'cat-a' } },
          },
        ],
      },
      new Map([['item-g', '8517']]),
    );

    assert.equal(source.walletAmountUsed, 100);
    assert.equal(source.razorpayAmountPaid, 184.86);
    assert.equal(source.totalAmount, 284.86);
  });

  it('preserves DECIMAL strings on unit price and tax', () => {
    const source = toTaxInvoiceSource(
      'DD/2526/00000002',
      {
        id: '16aa306c-3cf5-4685-a5ad-d810563c9cb5',
        createdAt: new Date('2026-08-31T00:00:00.000Z'),
        paymentMethod: 'RAZORPAY',
        paymentStatus: 'PENDING',
        totalAmount: '2364.16' as unknown as number,
        subOrders: [
          {
            id: 'sub-2',
            taxInvoiceNumber: 'DD/2526/00000002',
            customerTotal: 2364.16,
            vendor: { businessName: 'DecorDen' },
            items: [
              {
                productName: 'Furniture Pro 286',
                quantity: 1,
                unitPrice: '1847.00' as unknown as number,
                taxableAmount: '1847.00' as unknown as number,
                taxBreakdown: { cgst: '0.00', sgst: '0.00', igst: '517.16' },
              },
            ],
          },
        ],
      },
      new Map(),
    );

    assert.equal(source.totalAmount, 2364.16);
    assert.equal(source.seller.items[0]?.unitPrice, 1847);
    assert.equal(source.seller.items[0]?.igst, 517.16);
  });

  it('ignores stale tax breakdown on returned lines', () => {
    const source = toTaxInvoiceSourceFromSubOrder(
      {
        id: 'returned-order',
        createdAt: new Date('2026-08-31T00:00:00.000Z'),
        paymentMethod: 'RAZORPAY',
        paymentStatus: 'PAID',
      },
      {
        id: 'sub-3',
        taxInvoiceNumber: 'DD/2526/00000003',
        customerTotal: 0,
        vendor: { businessName: 'DecorDen' },
        items: [
          {
            productName: 'Returned item',
            quantity: 1,
            unitPrice: 1847,
            taxableAmount: 0,
            taxAmount: 0,
            taxBreakdown: { cgst: 0, sgst: 0, igst: 517.16 },
          },
        ],
      },
      new Map(),
    );

    const line = source.seller.items[0];
    assert.equal(line?.taxable, 0);
    assert.equal(line?.cgst, 0);
    assert.equal(line?.sgst, 0);
    assert.equal(line?.igst, 0);
    assert.equal(source.totalAmount, 0);
  });

  it('renders the amounts issued at checkout, not the lines a return rewrote', () => {
    const source = toTaxInvoiceSourceFromSubOrder(
      {
        id: 'order-snap',
        createdAt: new Date('2026-09-01T00:00:00.000Z'),
        paymentMethod: 'RAZORPAY',
        paymentStatus: 'PAID',
      },
      {
        id: 'sub-snap',
        taxInvoiceNumber: 'SN/2627/00000001',
        taxInvoiceIssuedAt: new Date('2026-09-01T00:00:00.000Z'),
        // After one of two units was returned.
        customerTotal: 590,
        items: [
          {
            id: 'item-1',
            productName: 'Brass Lamp',
            catalogSnapshot: { sku: 'BL-AS-ORDERED' },
            quantity: 1,
            unitPrice: 500,
            taxableAmount: 500,
            taxAmount: 90,
            taxBreakdown: { cgst: 45, sgst: 45, igst: 0 },
            variant: null,
          },
        ],
        taxInvoiceSnapshot: {
          totalPaise: 118001,
          lines: [
            {
              orderItemId: 'item-1',
              quantity: 2,
              unitPricePaise: 50000,
              taxablePaise: 100001,
              cgstPaise: 9000,
              sgstPaise: 9000,
              igstPaise: 0,
            },
          ],
        },
      },
      new Map([['item-1', '9405']]),
    );

    const line = source.seller.items[0];
    assert.equal(line?.productName, 'Brass Lamp');
    assert.equal(line?.hsn, '9405');
    assert.equal(line?.sku, 'BL-AS-ORDERED');
    assert.equal(line?.quantity, 2);
    assert.equal(line?.taxable, 1000.01);
    assert.equal(line?.cgst, 90);
    assert.equal(line?.sgst, 90);
    assert.equal(source.totalAmount, 1180.01);
  });

  it('uses the HSN, rate and discount frozen on the invoice line', () => {
    const source = toTaxInvoiceSourceFromSubOrder(
      {
        id: 'order-frozen',
        createdAt: new Date('2026-09-01T00:00:00.000Z'),
        paymentMethod: 'RAZORPAY',
        paymentStatus: 'PAID',
      },
      {
        id: 'sub-frozen',
        taxInvoiceNumber: 'SN/2627/00000002',
        taxInvoiceIssuedAt: new Date('2026-09-01T00:00:00.000Z'),
        items: [
          {
            id: 'item-9',
            productName: 'Cotton Tee',
            quantity: 2,
            unitPrice: 500,
            taxableAmount: 900,
            taxBreakdown: { cgst: 22.5, sgst: 22.5, igst: 0, gstPercentage: 12 },
          },
        ],
        taxInvoiceSnapshot: {
          totalPaise: 94500,
          lines: [
            {
              orderItemId: 'item-9',
              quantity: 2,
              unitPricePaise: 50000,
              taxablePaise: 90000,
              cgstPaise: 2250,
              sgstPaise: 2250,
              igstPaise: 0,
              hsnCode: '6109',
              gstPercentage: 5,
            },
          ],
        },
      },
      // Today's rule would say something else: the frozen code wins.
      new Map([['item-9', '9999']]),
    );

    const line = source.seller.items[0];
    assert.equal(line?.hsn, '6109');
    assert.equal(line?.gstRate, 5);
    // ₹1,000 before the coupon, ₹900 taxable: ₹100 discount on the invoice.
    assert.equal(line?.discount, 100);
    assert.equal(line?.taxable, 900);
  });

  it('maps the platform invoice for the gift-wrap fee, seller being the platform', () => {
    const source = toTaxInvoiceSourceFromPlatformInvoice(
      {
        id: 'order-gift',
        createdAt: new Date('2026-09-01T00:00:00.000Z'),
        paymentMethod: 'RAZORPAY',
        paymentStatus: 'PAID',
      },
      {
        invoiceNumber: 'PL/2627/00000007',
        issuedAt: '2026-09-01T00:00:00.000Z',
        intraState: true,
        totalPaise: 4900,
        lines: [
          {
            description: 'Gift wrapping',
            sac: '9985',
            quantity: 1,
            gstRatePercent: 18,
            taxablePaise: 4153,
            cgstPaise: 373,
            sgstPaise: 374,
            igstPaise: 0,
          },
        ],
      },
      { legalName: 'Ink & Brass Pvt Ltd', gstin: '29AAACI0000A1Z5', state: 'Karnataka' },
    );
    assert.equal(source.invoiceNo, 'PL/2627/00000007');
    assert.equal(source.seller.businessName, 'Ink & Brass Pvt Ltd');
    assert.equal(source.seller.gstNumber, '29AAACI0000A1Z5');
    assert.deepEqual(source.seller.items[0], {
      productName: 'Gift wrapping',
      sku: null,
      hsn: '9985',
      quantity: 1,
      unitPrice: 41.53,
      discount: 0,
      gstRate: 18,
      taxable: 41.53,
      cgst: 3.73,
      sgst: 3.74,
      igst: 0,
    });
    assert.equal(source.totalAmount, 49);
  });
});
