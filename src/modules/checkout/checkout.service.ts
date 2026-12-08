import { assertAddressDeliverable } from '@modules/userControls/adminAddresses';
import type { Transaction } from 'sequelize';
import { runResourceCreation } from '@core/http/creationOperation';
import { assertCheckoutQuote, checkoutQuoteRevision } from './checkoutQuoteRevision';
import { checkoutPaymentSession } from './checkoutPaymentSession';
import { orderCatalogPhotos } from './orderCatalogPhotos';
import { NotFoundError } from '@core/errors/NotFoundError';
import { ValidationError } from '@core/errors/ValidationError';
import { ForbiddenError } from '@core/errors/ForbiddenError';
import { AppError } from '@core/errors/AppError';
import { CartItem } from '@database/models/cartItem.model';
import { Order, type CashbackBreakdownEntry, type CouponLineSnapshot } from '@database/models/order.model';
import { SubOrder } from '@database/models/subOrder.model';
import { OrderItem } from '@database/models/orderItem.model';
import { restoreStock } from '@modules/inventory/restoreStock';
import { CommissionLedger } from '@database/models/commissionLedger.model';
import { TcsLedger } from '@database/models/tcsLedger.model';
import { Address } from '@database/models/address.model';
import { sequelize } from '@database/models';
import { cartService } from '@modules/cart/cart.service';
import { cartRepository } from '@modules/cart/cart.repository';
import { settingsService } from '@modules/settings/settings.service';
import { customerCouponName } from '@modules/coupons/coupon.utils';
import { couponRejected } from '@modules/coupons/couponErrors';
import { restoreOrderCouponsToCart } from '@modules/coupons/couponUsage';
import {
  buildCashbackBreakdown,
  buildCouponLineSnapshot,
  chargeVendorForFreeShipping,
  resolveCheckoutCouponCodes,
  withOfferCashback,
} from './checkoutCoupons';
import type { LineDiscountShares } from '@modules/coupons/couponLineShares';
import {
  validateCouponSet,
  recordCouponUsagesForOrder,
  destroyCouponUsageForOrder,
  type AppliedCouponBreakdownEntry,
} from '@modules/coupons/couponEngine';
import { fromPaise, roundMoney, sumRupees, toPaise } from '@modules/pricing/money';
import { checkoutAmountDue, combinedDiscount, lineTotal } from '@modules/pricing/displayMoney';
import { buildVendorPricingRows, priceVendorRows } from './vendorPricingPlan';
import { catalogItemsForCod, toCouponLines, toPricedLines } from './checkoutCartLines';
import { checkoutCashbackOffer, type CheckoutCashbackOffer } from '@modules/cashbackOffers/checkoutCashbackOffer';
import { clampWalletApply, settleSubMinRazorpayRemainder } from './razorpayWalletRemainder';
import { RAZORPAY_MIN_AMOUNT_PAISE } from '@core/constants/http';
import type { CancelCheckoutRequest, CreateCheckoutRequest, CheckoutQuoteRequest } from './checkout.dto';
import type { Coupon } from '@database/models/coupon.model';
import { walletService } from '@modules/wallet/wallet.service';
import { WALLET_DESCRIPTIONS } from '@modules/wallet/wallet.constants';
import { rollbackOrderWalletIfNeeded } from '@modules/wallet/walletOrderRollback';
import {
  ORDER_STATUS,
  PAYMENT_STATUS,
  PAYMENT_METHOD,
  WALLET_PAYMENT_METHOD,
  COMMISSION_STATUS,
  DISCOUNT_BEARER,
  WALLET_REFERENCE_TYPE,
  allSubOrdersCancellable,
} from '@core/constants/statuses';
import { ERROR_CODES, ERROR_MESSAGES } from '@core/constants/errors';
import { env } from '@config/env';
import { PINCODE_PATTERN } from '@core/constants/pincode';
import {
  assessCodForCatalogItems,
  type CodBlockerDetail,
} from '@modules/products/pdpPolicy';
import { notifyOrderConfirmed } from '@modules/notifications/orderNotifications';
import { notificationsService } from '@modules/notifications/notifications.service';
import { buildCheckoutOrderTotals, resolveShippingDisplayKey, resolveTaxDisplayKey } from './checkoutOrderTotals';
import { lockAndRecheckCart } from './lockAndRecheckCart';
import { soldTerms } from '@modules/returns/returnWindow';
import { assertCartItemsAvailable, isLineSellable, loadUserCart, type CartWithItems } from './userCart';
import { assertExpectedGrandTotal } from './checkoutTotalCheck';
import { confirmIfPaidAtGateway, paidCannotCancel } from './pendingPaymentGuard';
import { taxInvoiceSnapshotLine, type TaxInvoiceSnapshotLine } from '@modules/pricing/taxInvoiceSnapshot';
import {
  giftWrapInvoiceLine,
  platformInvoiceLineTotalPaise,
  shippingInvoiceLine,
  unissuedPlatformInvoice,
  type PlatformInvoiceSnapshot,
} from '@modules/pricing/platformFeeInvoice';
import { isIntraStateSupply } from '@modules/pricing/gstPlaceOfSupply';
import { tdsRateForSale } from '@modules/pricing/tds194o';
import { preGstCouponBreakdown } from './couponUsageAmounts';
import { withActualLineShares, withActualSavings, totalSaving } from './actualCouponSavings';
import { taxService } from '@modules/tax/tax.service';
import { orderReference } from '@modules/orders/orderReference';
import { changeStock } from '@modules/inventory/stockLedger';

/** Flat platform fee for checkout-time gift wrapping (v1: hardcoded, not vendor-specific). */
export const GIFT_WRAP_FEE_RUPEES = 49;

function resolveGiftWrapFee(giftWrap?: boolean): number {
  return giftWrap ? GIFT_WRAP_FEE_RUPEES : 0;
}

/** Moved to pricing/tcsLedger: TCS is recorded at dispatch. Re-exported for callers. */
export { persistTcsCollectionLedger } from '@modules/pricing/tcsLedger';

type OrderForRollback = Order & {
  subOrders?: (SubOrder & { items?: OrderItem[] })[];
};

function assertDeliverablePincode(pincode: string) {
  if (!PINCODE_PATTERN.test(String(pincode ?? '').trim())) {
    throw new AppError(ERROR_MESSAGES.PINCODE_INVALID, 422, ERROR_CODES.PINCODE_INVALID);
  }
}

export class CheckoutService {
  async getQuote(
    userId: string,
    data: CheckoutQuoteRequest,
  ): Promise<{
    vendorBreakdowns: Array<{
      vendorId: string;
      vendor: { id: string; businessName: string; slug: string; logoUrl: string | null };
      items: Array<{
        id: string;
        variantId: string;
        productName: string;
        quantity: number;
        unitPrice: number;
        lineSubtotal: number;
        lineTotal: number;
      }>;
      subtotal: number;
      shippingCost: number;
      tax: { cgst: number; sgst: number; igst: number; total: number };
      discount: number;
      total: number;
    }>;
    grandTotal: number;
    quoteRevision: string;
    giftWrapFeeAmount: number;
    cashbackAmount: number;
    /** Platform cashback offer included in cashbackAmount, if the order qualifies. */
    cashbackOffer: CheckoutCashbackOffer | null;
    walletBalance: number;
    walletAmountToUse: number;
    amountDue: number;
    maxWalletApplicable: number;
    appliedCoupon: { code: string; discount: number; cashbackAmount?: number } | null;
    appliedCoupons: Array<{ code: string; discount: number; cashbackAmount?: number }>;
    codAvailable: boolean;
    codUnavailableReason: string | null;
    codReasons: string[];
    codBlockers: CodBlockerDetail[];
    orderTotals: ReturnType<typeof buildCheckoutOrderTotals>;
  }> {
    const cart = await loadUserCart(userId);

    assertCartItemsAvailable(cart);

    const shippingAddress = await Address.findOne({
      where: { id: data.shippingAddressId, userId },
    });
    if (!shippingAddress) {
      throw new NotFoundError('Shipping address');
    }
    assertDeliverablePincode(shippingAddress.pincode);
    assertAddressDeliverable(shippingAddress);

    const availableItems = cart.items.filter(isLineSellable);
    const quoteCart = { ...cart, items: availableItems } as CartWithItems;

    const settings = await settingsService.getPlatformSettings();
    const itemById = new Map(quoteCart.items.map((item) => [String(item.id), item]));
    const plan = await buildVendorPricingRows({
      lines: toPricedLines(quoteCart.items),
      destination: {
        pincode: shippingAddress.pincode,
        state: shippingAddress.state,
      },
      shippingMethodByVendor: data.shippingMethodByVendor,
      settings,
      onMissingRate: 'throw',
    });
    const { rows: baseVendorRows, shippingByVendor, shippingTotal } = plan;

    const couponCodes = await resolveCheckoutCouponCodes(data, cart, {
      userId,
      lines: () => toCouponLines(quoteCart.items, shippingAddress.state),
      shippingTotal,
      shippingByVendor,
    });
    let discount = 0;
    let cashbackAmount = 0;
    let applied: { code: string; discount: number; cashbackAmount?: number } | null = null;
    let appliedCoupons: Array<{
      code: string;
      name?: string;
      type?: string;
      freeShipping?: boolean;
      discount: number;
      cashbackAmount?: number;
      lineShares?: Record<string, number>;
    }> = [];
    let vendorDiscountShares: Record<string, number> = {};
    let vendorShippingDiscountShares: Record<string, number> = {};
    let vendorBorneDiscountShares: Record<string, number> = {};
    let quoteCoupons: Coupon[] = [];
    let lineDiscountShares: LineDiscountShares = {};

    if (couponCodes.length > 0) {
      const result = await validateCouponSet({
        codes: couponCodes,
        userId,
        lines: await toCouponLines(quoteCart.items, shippingAddress.state),
        shippingTotal,
        shippingByVendor,
      });
      if (!result.valid) {
        throw couponRejected(result.reason, result.reasonCode);
      }
      discount = result.discount;
      cashbackAmount = result.cashbackAmount;
      quoteCoupons = result.coupons;
      vendorDiscountShares = result.vendorDiscountShares;
      vendorShippingDiscountShares = result.vendorShippingDiscountShares;
      vendorBorneDiscountShares = result.vendorBorneDiscountShares;
      lineDiscountShares = result.lineDiscountShares;
      appliedCoupons = result.perCoupon.map((entry) => ({
        code: entry.code,
        type: entry.type,
        freeShipping: entry.freeShipping,
        name: customerCouponName(result.coupons.find((coupon) => coupon.code === entry.code) ?? { code: entry.code, type: entry.type }),
        discount: entry.discount,
        cashbackAmount: entry.cashbackAmount,
        lineShares: entry.lineShares,
      }));
      if (result.primaryCoupon) {
        applied = {
          code: result.coupons.map((c) => c.code).join('+'),
          discount,
          cashbackAmount,
        };
      }
    }

    const { pricedByVendor, inclusiveByVendor, actualLineDiscountPaise } = priceVendorRows({
      rows: baseVendorRows,
      shares: {
        vendorDiscountShares,
        vendorShippingDiscountShares,
        vendorBorneDiscountShares,
        lineDiscountShares,
      },
      shippingStateCode: shippingAddress.state,
      settings,
    });
    const cashbackOffer = await checkoutCashbackOffer({
      pricedByVendor,
      categoryOf: (key) => itemById.get(key)?.variant.product.categoryId ?? null,
      paymentMethod: data.paymentMethod,
      coupons: quoteCoupons,
    });
    cashbackAmount = roundMoney(cashbackAmount + (cashbackOffer?.amount ?? 0));

    const vendorBreakdowns = baseVendorRows.map((row) => {
      const vendor = row.vendor;
      const r = pricedByVendor[row.vendorId]!.rupees;
      const inclusive = inclusiveByVendor[row.vendorId];
      return {
        vendorId: row.vendorId,
        vendor: vendor
          ? {
              id: vendor.id,
              businessName: vendor.businessName,
              slug: vendor.slug,
              logoUrl: vendor.logoUrl ?? null,
            }
          : { id: row.vendorId, businessName: 'Marketplace', slug: 'platform', logoUrl: null },
        items: row.lines.map((line) => {
          const item = itemById.get(line.key)!;
          const priced = r.lines.find((entry) => entry.key === line.key);
          return {
            id: item.id,
            variantId: item.variantId,
            // Frozen: category reports keep the category the product was sold under.
            categoryId: item.variant.product.categoryId ?? null,
            productName: item.variant.product.name,
            quantity: item.quantity,
            unitPrice: line.unitPrice,
            lineSubtotal: priced?.lineSubtotal ?? 0,
            lineTotal: priced ? lineTotal(priced.taxableAmount, priced.tax.total) : 0,
            // As the customer sees it: price per piece with GST, and the line before coupons.
            displayUnitPrice: fromPaise(inclusive?.lines[line.key]?.unitPricePaise ?? toPaise(line.unitPrice)),
            lineDisplaySubtotal: fromPaise(inclusive?.lines[line.key]?.lineTotalPaise ?? 0),
          };
        }),
        subtotal: r.subtotal,
        /** The vendor's items as the customer sees them, GST included, before coupons. */
        itemsTotal: fromPaise(inclusive?.itemsPaise ?? 0),
        /** What coupons take off those items, GST included. */
        couponSavings: fromPaise(Math.max(0, (inclusive?.itemsPaise ?? 0) - toPaise(r.taxableAmount) - toPaise(r.tax.total))),
        /** Net of shipping discount — `shippingCharged`, not the gross rate. */
        shippingCost: r.shippingCharged,
        shippingDisplayKey: resolveShippingDisplayKey(r.shippingCharged),
        tax: {
          cgst: r.tax.cgst,
          sgst: r.tax.sgst,
          igst: r.tax.igst,
          total: r.tax.total,
        },
        taxDisplayKey: resolveTaxDisplayKey(r.tax),
        discount: combinedDiscount(r.merchandiseDiscount, r.shippingDiscount),
        // Commission, TCS and payout are the seller's figures; the shopper never sees them.
        total: r.customerTotal,
      };
    });

    const merchandiseGrandTotal = sumRupees(vendorBreakdowns.map((row) => row.total));
    // Flat platform fee, not tied to any vendor — added on top the same way
    // shipping/tax already flow into grandTotal, so it participates in the
    // wallet/COD/Razorpay math below without touching those computations.
    const giftWrapFeeAmount = resolveGiftWrapFee(data.giftWrap);
    const grandTotal = roundMoney(merchandiseGrandTotal + giftWrapFeeAmount);
    const walletBalance = await walletService.getBalance(userId);
    let walletAmountToUse = clampWalletApply(Number(data.walletAmountToUse ?? 0), walletBalance, grandTotal);
    let amountDue = checkoutAmountDue(grandTotal, walletAmountToUse);
    // Mirror place-order sub-min absorb so checkout UI matches settlement.
    const quoteSettled = settleSubMinRazorpayRemainder(grandTotal, walletAmountToUse, walletBalance);
    if (data.paymentMethod !== PAYMENT_METHOD.COD && !('reject' in quoteSettled)) {
      walletAmountToUse = quoteSettled.walletAmountUsed;
      amountDue = quoteSettled.amountDue;
    }
    const maxWalletApplicable = Math.min(walletBalance, grandTotal);
    const codEligibility = await assessCodForCatalogItems(catalogItemsForCod(quoteCart.items), grandTotal);
    const codAvailable = codEligibility.available;

    return {
      vendorBreakdowns,
      grandTotal,
      quoteRevision: checkoutQuoteRevision({
        userId, address: shippingAddress, paymentMethod: data.paymentMethod ?? PAYMENT_METHOD.RAZORPAY,
        shippingMethods: data.shippingMethodByVendor, items: quoteCart.items, rows: plan.rows, prices: pricedByVendor,
        couponCodes, grandTotal, walletUsed: walletAmountToUse, cashback: cashbackAmount,
      }),
      giftWrapFeeAmount,
      orderTotals: buildCheckoutOrderTotals(vendorBreakdowns, giftWrapFeeAmount),
      cashbackAmount,
      cashbackOffer,
      walletBalance,
      walletAmountToUse,
      amountDue,
      maxWalletApplicable,
      // The coupons' figures are what they really take off the bill.
      appliedCoupon: applied && { ...applied, discount: totalSaving(withActualSavings(appliedCoupons, actualLineDiscountPaise)) },
      appliedCoupons: withActualSavings(appliedCoupons, actualLineDiscountPaise),
      codAvailable,
      codUnavailableReason: codEligibility.reasons.length ? codEligibility.reasons.join('; ') : null,
      codReasons: codEligibility.reasons,
      codBlockers: codEligibility.blockers,
    };
  }

  async createOrderFromCart(userId: string, data: CreateCheckoutRequest, key?: string) {
    const create = async (t: Transaction) => {
      // One checkout per cart at a time. Without the lock a second request (double click,
      // second tab) reads the same items, waits on the variant locks, and once the first
      // commits and clears the cart places a second order from what it already read.
      await cartRepository.lockByUser(userId, t);
      const cart = await loadUserCart(userId, t);

      assertCartItemsAvailable(cart);
      await lockAndRecheckCart(cart, t);

      const shippingAddress = await Address.findOne({
        where: { id: data.shippingAddressId, userId },
        transaction: t,
      });

      if (!shippingAddress) {
        throw new NotFoundError('Shipping address');
      }
      assertDeliverablePincode(shippingAddress.pincode);
      assertAddressDeliverable(shippingAddress);

      const settings = await settingsService.getPlatformSettings();
      const itemById = new Map(cart.items.map((item) => [String(item.id), item]));
      const plan = await buildVendorPricingRows({
        lines: toPricedLines(cart.items),
        destination: {
          pincode: shippingAddress.pincode,
          state: shippingAddress.state,
        },
        shippingMethodByVendor: data.shippingMethodByVendor,
        settings,
        onMissingRate: 'throw',
        transaction: t,
      });
      const { shippingByVendor, shippingTotal } = plan;
      const vendorPrep = Object.fromEntries(
        plan.rows.map((row) => [row.vendorId, { row, items: row.lines.map((line) => itemById.get(line.key)!) }]),
      );

      const couponCodes = await resolveCheckoutCouponCodes(data, cart, {
        userId,
        lines: () => toCouponLines(cart.items, shippingAddress.state),
        shippingTotal,
        shippingByVendor,
      });
      let couponResult: Awaited<ReturnType<typeof validateCouponSet>> | null = null;
      let cashbackAmount = 0;
      let cashbackBreakdown: CashbackBreakdownEntry[] | null = null;
      let couponLineBreakdown: CouponLineSnapshot[] | null = null;
      let coupons: Coupon[] = [];
      let primaryCoupon: Coupon | null = null;
      let vendorDiscountShares: Record<string, number> = {};
      let vendorShippingDiscountShares: Record<string, number> = {};
      let vendorBorneDiscountShares: Record<string, number> = {};
      let vendorBorneShippingShares: Record<string, number> = {};
      let lineDiscountShares: LineDiscountShares = {};
      let appliedCouponBreakdown: AppliedCouponBreakdownEntry[] = [];

      if (couponCodes.length > 0) {
        const result = await validateCouponSet({
          codes: couponCodes,
          userId,
          lines: await toCouponLines(cart.items, shippingAddress.state),
          shippingTotal,
          shippingByVendor,
          transaction: t,
        });
        if (!result.valid) {
          throw couponRejected(result.reason, result.reasonCode);
        }
        couponResult = result;
        cashbackAmount = result.cashbackAmount;
        // A coupon that gave nothing (capped away, shipping already free) spends no use.
        const benefitting = new Set(
          result.perCoupon
            .filter((entry) => entry.discount > 0 || entry.cashbackAmount > 0)
            .map((entry) => entry.code),
        );
        coupons = result.coupons.filter((coupon) => benefitting.has(coupon.code));
        primaryCoupon = coupons.find((coupon) => !coupon.vendorId) ?? coupons[0] ?? null;
        vendorDiscountShares = result.vendorDiscountShares;
        vendorShippingDiscountShares = result.vendorShippingDiscountShares;
        vendorBorneDiscountShares = result.vendorBorneDiscountShares;
        vendorBorneShippingShares = result.vendorBorneShippingShares;
        lineDiscountShares = result.lineDiscountShares;
        cashbackBreakdown = buildCashbackBreakdown(result.perCoupon);
        couponLineBreakdown = buildCouponLineSnapshot(result.perCoupon, coupons);
      }

      const { pricedByVendor, bearerByVendor, customerGrandTotalPaise, actualLineDiscountPaise: actualLines } = priceVendorRows({
        rows: plan.rows,
        shares: {
          vendorDiscountShares,
          vendorShippingDiscountShares,
          vendorBorneDiscountShares,
          lineDiscountShares,
        },
        shippingStateCode: shippingAddress.state,
        settings,
      });
      const cashbackOffer = await checkoutCashbackOffer({
        pricedByVendor,
        categoryOf: (key) => itemById.get(key)?.variant.product.categoryId ?? null,
        paymentMethod: data.paymentMethod,
        coupons,
        transaction: t,
      });
      cashbackAmount = roundMoney(cashbackAmount + (cashbackOffer?.amount ?? 0));
      // With per-coupon cashback, the platform offer needs its own entry or it is never credited.
      if (cashbackBreakdown?.length && cashbackOffer) {
        cashbackBreakdown = withOfferCashback(cashbackBreakdown, cashbackOffer, plan.rows, pricedByVendor);
      }

      // Summed from the engine's paise breakdown, so the order totals are exact.
      let merchandisePaise = 0;
      let orderTaxPaise = 0;
      let orderShippingPaise = 0;
      let orderDiscountPaise = 0;
      for (const priced of Object.values(pricedByVendor)) {
        merchandisePaise += priced.paise.subtotalPaise;
        orderTaxPaise += priced.paise.tax.total;
        orderShippingPaise += priced.paise.shippingChargedPaise;
        orderDiscountPaise += priced.paise.merchandiseDiscountPaise + priced.paise.shippingDiscountPaise;
      }
      // The discount as the engine applied it (off the pre-GST value), like the parts'
      // own discount amounts that returns and invoices reverse.
      const discountTotal = fromPaise(orderDiscountPaise);
      // Each coupon's part of it, for its usage record (what the coupon cost its funder).
      if (couponResult) {
        appliedCouponBreakdown = preGstCouponBreakdown(couponResult.perCoupon, coupons, pricedByVendor, actualLines);
        // Returns hold back from what each line really gave, not the promised figure.
        if (couponLineBreakdown) couponLineBreakdown = withActualLineShares(couponLineBreakdown, lineDiscountShares, actualLines);
      }
      const [merchandiseSubtotal, orderTaxTotal, orderShippingTotal] = [fromPaise(merchandisePaise), fromPaise(orderTaxPaise), fromPaise(orderShippingPaise)];

      // Flat platform fee, not part of any vendor's priced rows — added on top
      // the same way the quote adds it to grandTotal, so it flows into COD
      // eligibility, wallet clamp, amountDue and the Razorpay order amount below.
      const giftWrapFeeAmount = resolveGiftWrapFee(data.giftWrap);
      const orderTotalRupees = roundMoney(fromPaise(customerGrandTotalPaise) + giftWrapFeeAmount);
      assertExpectedGrandTotal(data.expectedGrandTotal, orderTotalRupees);
      if (data.paymentMethod === PAYMENT_METHOD.COD) {
        const codEligibility = await assessCodForCatalogItems(catalogItemsForCod(cart.items), orderTotalRupees);
        if (!codEligibility.available) {
          const detail = codEligibility.reasons.join('; ');
          throw new ValidationError(
            detail
              ? `${ERROR_MESSAGES.COD_NOT_AVAILABLE}: ${detail}.`
              : ERROR_MESSAGES.COD_NOT_AVAILABLE,
          );
        }
      }
      const requestedWallet = Math.max(0, Number(data.walletAmountToUse ?? 0));
      let walletAmountUsed = 0;
      let walletBalance: number | null = null;
      if (requestedWallet > 0) {
        if (data.paymentMethod === PAYMENT_METHOD.COD) {
          throw new ValidationError(ERROR_MESSAGES.WALLET_INVALID_AMOUNT);
        }
        walletBalance = await walletService.getBalance(userId, t);
        walletAmountUsed = clampWalletApply(requestedWallet, walletBalance, orderTotalRupees);
      }
      let amountDue = checkoutAmountDue(orderTotalRupees, walletAmountUsed);

      // Absorb sub-₹1 Razorpay remainder into full wallet when possible; else reject
      // before order create / wallet debit (avoids debit-then-fail at PG create).
      if (data.paymentMethod === PAYMENT_METHOD.RAZORPAY) {
        const duePaise = toPaise(amountDue);
        if (duePaise > 0 && duePaise < RAZORPAY_MIN_AMOUNT_PAISE) {
          if (walletBalance == null) {
            walletBalance = await walletService.getBalance(userId, t);
          }
          const settled = settleSubMinRazorpayRemainder(orderTotalRupees, walletAmountUsed, walletBalance);
          if ('reject' in settled) {
            throw new ValidationError(ERROR_MESSAGES.ORDER_AMOUNT_BELOW_RAZORPAY_MIN);
          }
          walletAmountUsed = settled.walletAmountUsed;
          amountDue = settled.amountDue;
        }
      }

      if (key || data.quoteRevision) {
        const revision = checkoutQuoteRevision({
          userId, address: shippingAddress, paymentMethod: data.paymentMethod, shippingMethods: data.shippingMethodByVendor,
          items: cart.items, rows: plan.rows, prices: pricedByVendor, couponCodes,
          grandTotal: orderTotalRupees, walletUsed: walletAmountUsed, cashback: cashbackAmount,
        });
        assertCheckoutQuote(data.quoteRevision, revision);
      }

      // Gift wrapping is the platform's own service: its fee includes 18% GST and gets
      // the platform's tax invoice. Amounts freeze now; the number is issued at dispatch
      // (pricing/taxInvoiceIssue), so an order cancelled before shipping gets none.
      let platformInvoiceSnapshot: PlatformInvoiceSnapshot | null = null;
      const platformIntraState = isIntraStateSupply(settings.platformState, shippingAddress.state);
      if (data.giftWrap && giftWrapFeeAmount > 0) {
        const intraState = platformIntraState;
        const line = giftWrapInvoiceLine(giftWrapFeeAmount, intraState);
        platformInvoiceSnapshot = {
          invoiceNumber: null,
          issuedAt: null,
          intraState,
          lines: [line],
          totalPaise: platformInvoiceLineTotalPaise(line),
        };
      }

      const orderRow = await Order.create(
        {
          userId,
          shippingAddressId: data.shippingAddressId,
          couponId: primaryCoupon?.id ?? null,
          appliedCouponIds: coupons.map((c) => c.id),
          appliedCouponBreakdown,
          totalAmount: orderTotalRupees,
          discountTotal,
          merchandiseSubtotal,
          taxTotal: orderTaxTotal,
          shippingTotal: orderShippingTotal,
          amountDue,
          giftWrap: data.giftWrap ?? false,
          giftMessage: data.giftWrap ? (data.giftMessage ?? null) : null,
          giftWrapFeeAmount: data.giftWrap ? giftWrapFeeAmount : null,
          platformInvoiceSnapshot,
          status: ORDER_STATUS.PENDING,
          paymentStatus: PAYMENT_STATUS.PENDING,
          paymentMethod: data.paymentMethod,
          walletAmountUsed,
          pendingCashbackAmount: cashbackAmount,
          cashbackCreditedAt: null,
          cashbackBreakdown: cashbackBreakdown?.length ? cashbackBreakdown : null,
          couponLineBreakdown,
          cashbackOfferId: cashbackOffer?.offerId ?? null,
          originalTotalAmount: orderTotalRupees,
          razorpayAmountPaid: data.paymentMethod === PAYMENT_METHOD.COD ? 0 : Math.max(0, amountDue),
          razorpayOrderId: null,
          razorpayPaymentId: null,
        },
        { transaction: t },
      );

      if (walletAmountUsed > 0) {
        await walletService.debit(
          userId,
          walletAmountUsed,
          { type: WALLET_REFERENCE_TYPE.ORDER, id: orderRow.id },
          `${WALLET_DESCRIPTIONS.CHECKOUT_SPEND} #${orderRow.id.slice(0, 8)}`,
          t,
        );
      }

      // Wallet covers full amount — mark paid (and paid by wallet, B-39) inside the same transaction.
      if (data.paymentMethod === PAYMENT_METHOD.RAZORPAY && amountDue <= 0) {
        await orderRow.update(
          {
            paymentStatus: PAYMENT_STATUS.PAID,
            status: ORDER_STATUS.CONFIRMED,
            paymentMethod: WALLET_PAYMENT_METHOD,
          },
          { transaction: t },
        );
      }

      // COD has no payment webhook — confirm placement so fulfillment + reports can see it.
      if (data.paymentMethod === PAYMENT_METHOD.COD) {
        await orderRow.update({ status: ORDER_STATUS.CONFIRMED }, { transaction: t });
      }

      const photoFor = await orderCatalogPhotos([...new Set(cart.items.map((item) => item.variant.product.id))], t);
      for (const [vendorId, prep] of Object.entries(vendorPrep)) {
        const priced = pricedByVendor[vendorId]!;
        const r = priced.rupees;
        const p = priced.paise;
        const bearer = bearerByVendor[vendorId] ?? DISCOUNT_BEARER.PLATFORM;
        const resolvedVendorId = vendorId === 'platform' ? null : vendorId;

        const subOrder = await SubOrder.create(
          {
            orderId: orderRow.id,
            vendorId: resolvedVendorId,
            status: ORDER_STATUS.PENDING,
            shippingCharged: r.shippingCharged,
            customerTotal: r.customerTotal,
            taxBreakdown: r.tax,
            subtotalPaise: p.subtotalPaise,
            shippingCostPaise: p.shippingCostPaise,
            shippingDiscountAmountPaise: p.shippingDiscountPaise,
            taxAmountPaise: p.tax.total,
            taxableAmountPaise: p.taxablePaise,
            supplyTaxablePaise: p.supplyTaxablePaise,
            supplyTaxPaise: p.supplyTax.total,
            discountAmountPaise: p.merchandiseDiscountPaise,
            commissionAmountPaise: p.commissionPaise,
            tcsAmountPaise: p.tcsPaise,
            netPayoutAmountPaise: p.netPayoutPaise,
            roundingAdjustmentPaise: p.roundingAdjustmentPaise,
            // Section 52 TCS rate the sale was priced with; its TCS is recorded at dispatch.
            tcsRatePercent: Number(settings.tcsRatePercent ?? 0),
            // Shipping is the platform's own service: 18% GST included in the fee, on the
            // platform's invoice for this part (numbered at its dispatch), not the vendor's.
            shippingInvoiceSnapshot:
              p.shippingChargedPaise > 0
                ? unissuedPlatformInvoice([shippingInvoiceLine(p.shippingChargedPaise, platformIntraState)], platformIntraState)
                : null,
            // The tax invoice number is issued at dispatch (pricing/taxInvoiceIssue).
            taxInvoiceNumber: null,
            taxInvoiceIssuedAt: null,
            trackingId: null,
          },
          { transaction: t },
        );

        const lineByKey = Object.fromEntries(priced.paise.lines.map((row) => [row.key, row]));
        const lineRupeesByKey = Object.fromEntries(priced.rupees.lines.map((row) => [row.key, row]));

        const invoiceLines: TaxInvoiceSnapshotLine[] = [];
        for (const item of prep.items) {
          const linePaise = lineByKey[item.id]!;
          const lineRupees = lineRupeesByKey[item.id]!;
          const orderItem = await OrderItem.create(
            {
              subOrderId: subOrder.id,
              variantId: item.variantId,
              productName: item.variant.product.name,
              catalogSnapshot: {
                attributes: item.variant.attributes ?? {},
                imageUrl: photoFor(item.variant.product.id, item.variant.id),
                sku: item.variant.sku,
              },
              ...(await soldTerms(item.variant.product.categoryId, { transaction: t, defaultDays: settings.defaultReturnWindow })),
              quantity: item.quantity,
              lineSubtotal: lineRupees.lineSubtotal,
              lineTotal: lineTotal(lineRupees.taxableAmount, lineRupees.tax.total),
              taxBreakdown: lineRupees.tax,
              unitPricePaise: linePaise.unitPricePaise,
              discountAmountPaise: linePaise.discountPaise,
              taxableAmountPaise: linePaise.taxablePaise,
              taxAmountPaise: linePaise.tax.total,
              supplyTaxablePaise: linePaise.supplyTaxablePaise,
              supplyTaxPaise: linePaise.supplyTax.total,
              commissionAmountPaise: linePaise.commissionPaise,
              tcsAmountPaise: linePaise.tcsPaise,
              netPayoutAmountPaise: linePaise.netPayoutPaise,
            },
            { transaction: t },
          );
          // HSN frozen with the amounts: the product's own code, else its category rule's.
          const hsnCode = await taxService.resolveHsnCode(item.variant.product);
          invoiceLines.push(taxInvoiceSnapshotLine(orderItem.id, linePaise, hsnCode));

          const sale = { reason: 'ORDER_PLACED', actorId: userId, referenceType: 'Order', referenceId: orderRow.id } as const;
          await changeStock(item.variantId, -item.quantity, sale, t);
        }
        // The vendor's invoice is for the goods: value of supply + GST (the shipping on
        // this part is on the platform's shipping invoice). A coupon the platform funds is
        // paid by the platform — its share and the GST on it — not the customer.
        const invoiceValuePaise = p.supplyTaxablePaise + p.supplyTax.total;
        const platformContributionPaise = invoiceValuePaise - (p.taxablePaise + p.tax.total);
        await subOrder.update(
          {
            taxInvoiceSnapshot: {
              totalPaise: invoiceValuePaise,
              lines: invoiceLines,
              ...(platformContributionPaise > 0 ? { platformContributionPaise } : {}),
            },
          },
          { transaction: t },
        );

        if (vendorId !== 'platform') {
          // Frozen here so a later platform rate change only affects later sales. A sole
          // proprietor within the 194-O(4) threshold for the financial year pays none.
          const tdsRatePercent = await tdsRateForSale({
            vendorId,
            entityType: prep.row.vendor?.entityType,
            // 194-O on the gross amount of the sale: its value of supply.
            saleTaxablePaise: p.supplyTaxablePaise,
            settings,
            transaction: t,
          });
          await CommissionLedger.create(
            {
              vendorId,
              subOrderId: subOrder.id,
              commissionRate:
                p.commissionBasePaise > 0
                  ? Math.round((p.commissionPaise / p.commissionBasePaise) * 10000) / 100
                  : prep.row.commissionRatePercent,
              discountBearer: bearer,
              saleAmountPaise: p.commissionBasePaise,
              commissionAmountPaise: p.commissionPaise,
              taxableAmountPaise: p.taxablePaise,
              supplyTaxablePaise: p.supplyTaxablePaise,
              discountAmountPaise: p.merchandiseDiscountPaise,
              taxAmountPaise: p.tax.total,
              tcsAmountPaise: p.tcsPaise,
              netPayoutAmountPaise: p.netPayoutPaise,
              shippingCollectedPaise: p.shippingChargedPaise,
              tdsRatePercent,
              status: COMMISSION_STATUS.PENDING,
            },
            { transaction: t },
          );

          await chargeVendorForFreeShipping({
            vendorId,
            subOrderId: subOrder.id,
            sharePaise: toPaise(vendorBorneShippingShares[vendorId] ?? 0),
            shippingDiscountPaise: p.shippingDiscountPaise,
            transaction: t,
          });

          // TCS is recorded when the part is dispatched and invoiced (pricing/tcsLedger),
          // at the rate frozen on the sub-order here.
        }
      }

      // Every order holds its coupon use from placement, under the coupon lock taken by
      // validation: recorded only at payment, several unpaid online checkouts each passed
      // the limit. A cancelled or expired checkout gives the use back.
      if (coupons.length > 0) {
        await recordCouponUsagesForOrder({
          coupons,
          breakdown: appliedCouponBreakdown,
          discountTotal,
          userId,
          orderId: orderRow.id,
          actorId: userId,
          transaction: t,
        });
      }

      await cart.update({ couponCode: null, couponCodes: [] }, { transaction: t });

      await CartItem.destroy({
        where: { cartId: cart.id },
        transaction: t,
      });

      if (orderRow.paymentMethod !== PAYMENT_METHOD.RAZORPAY) {
        t.afterCommit(() => void notifyOrderConfirmed(orderRow.id));
      }
      return orderRow.id;
    };
    const orderId = key
      ? await runResourceCreation({ actorId: userId, kind: 'CHECKOUT', key, payload: data, create })
      : await sequelize.transaction(create);
    return checkoutPaymentSession(orderId);
  }

  /**
   * Pay-now for an order that already has a Razorpay order id. Returns the same
   * checkout payload as placement, without creating a second gateway order.
   */
  async resumePendingPayment(
    userId: string,
    orderId: string,
  ): Promise<{
    orderId: string;
    razorpayOrderId: string;
    amount: number;
    currency: string;
    keyId: string;
    checkoutConfigId?: string;
  }> {
    await confirmIfPaidAtGateway(orderId, userId);
    const order = await Order.findByPk(orderId);
    if (!order) throw new NotFoundError('Order');
    if (order.userId !== userId) {
      throw new ForbiddenError(ERROR_MESSAGES.NO_ACCESS_TO_ORDER);
    }
    const payable =
      order.paymentMethod === PAYMENT_METHOD.RAZORPAY &&
      order.paymentStatus === PAYMENT_STATUS.PENDING &&
      order.status !== ORDER_STATUS.CANCELLED &&
      Boolean(order.razorpayOrderId);
    if (!payable) {
      throw new ValidationError(ERROR_MESSAGES.CHECKOUT_PAYMENT_NOT_OPEN);
    }
    if (!env.RAZORPAY_KEY_ID) {
      throw new AppError(ERROR_MESSAGES.RAZORPAY_NOT_CONFIGURED, 503, ERROR_CODES.RAZORPAY_NOT_CONFIGURED);
    }
    const storedDue = Number(order.razorpayAmountPaid ?? 0);
    const amountRupees = storedDue > 0 ? storedDue : checkoutAmountDue(Number(order.totalAmount), Number(order.walletAmountUsed ?? 0));
    const amount = toPaise(amountRupees);
    if (amount < RAZORPAY_MIN_AMOUNT_PAISE) {
      throw new ValidationError(ERROR_MESSAGES.ORDER_AMOUNT_BELOW_RAZORPAY_MIN);
    }
    return {
      orderId: order.id,
      razorpayOrderId: String(order.razorpayOrderId),
      amount,
      currency: 'INR',
      keyId: env.RAZORPAY_KEY_ID,
      ...(env.RAZORPAY_CHECKOUT_CONFIG_ID ? { checkoutConfigId: env.RAZORPAY_CHECKOUT_CONFIG_ID } : {}),
    };
  }

  async cancelPendingCheckout(userId: string, data: CancelCheckoutRequest): Promise<{ restored: boolean; orderId: string }> {
    await confirmIfPaidAtGateway(data.orderId, userId);
    const orderResult = await sequelize.transaction(async (t) => {
      const locked = await Order.findByPk(data.orderId, {
        transaction: t,
        lock: t.LOCK.UPDATE,
      });

      if (!locked) {
        throw new NotFoundError('Order');
      }
      if (locked.userId !== userId) {
        throw new ForbiddenError(ERROR_MESSAGES.NO_ACCESS_TO_ORDER);
      }
      if (locked.paymentStatus === PAYMENT_STATUS.PAID) throw paidCannotCancel();
      if (locked.status === ORDER_STATUS.CANCELLED) {
        const walletRestored = await rollbackOrderWalletIfNeeded(locked, userId, t);
        if (walletRestored) {
          await locked.update({ walletAmountUsed: 0 }, { transaction: t });
        }
        return { restored: walletRestored, orderId: locked.id };
      }

      const orderResult = await Order.findByPk(data.orderId, {
        include: [
          {
            model: SubOrder,
            as: 'subOrders',
            include: [{ model: OrderItem, as: 'items' }],
          },
        ],
        transaction: t,
      });

      if (!orderResult) {
        throw new NotFoundError('Order');
      }

      const order = orderResult as OrderForRollback;

      // COD orders stay paymentStatus PENDING all the way to delivery, so the PAID check above
      // never catches them — this is the only cancel path a COD order can reach at all (the
      // frontend's own cancel button requires paymentStatus === PAID). Without this guard a
      // customer could cancel their own already-SHIPPED COD order, restocking inventory and
      // deleting commission/TCS ledgers for goods the vendor already fulfilled.
      if (!allSubOrdersCancellable(order.subOrders ?? [])) {
        throw new ValidationError(ERROR_MESSAGES.ORDER_CANCEL_ITEMS_SHIPPED);
      }

      const restoreLines: Array<{ variantId: string; quantity: number }> = [];

      for (const subOrder of order.subOrders ?? []) {
        for (const item of subOrder.items ?? []) {
          restoreLines.push({ variantId: item.variantId, quantity: item.quantity });
          const undone = { reason: 'ORDER_CANCELLED', actorId: userId, referenceType: 'Order', referenceId: order.id } as const;
          await restoreStock(item.variantId, item.quantity, undone, t);
        }

        await subOrder.update({ status: ORDER_STATUS.CANCELLED }, { transaction: t });

        await CommissionLedger.destroy({
          where: { subOrderId: subOrder.id, status: COMMISSION_STATUS.PENDING },
          transaction: t,
        });
        await TcsLedger.destroy({
          where: { subOrderId: subOrder.id },
          transaction: t,
        });
      }

      await destroyCouponUsageForOrder(order.id, t);

      await cartService.restoreItemsToUserCart(userId, restoreLines, t);
      await restoreOrderCouponsToCart(order, userId, t);

      await rollbackOrderWalletIfNeeded(order, userId, t);

      await order.update(
        {
          status: ORDER_STATUS.CANCELLED,
          paymentStatus: PAYMENT_STATUS.FAILED,
          walletAmountUsed: 0,
        },
        { transaction: t },
      );

      t.afterCommit(() => void notificationsService.sendOrderCancelled(order.userId, order.id, {
        orderId: order.id,
        orderNumber: orderReference(order.id),
      }));

      return { restored: true, orderId: order.id };
    });

    return { restored: orderResult.restored, orderId: orderResult.orderId };
  }
}

export const checkoutService = new CheckoutService();
