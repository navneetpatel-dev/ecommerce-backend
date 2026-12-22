import { getRequestContext } from '@core/context/requestContext';
import { Op, type Transaction } from 'sequelize';
import { randomUUID } from 'crypto';
import { NotificationLog, type NotificationType } from '@database/models/notificationLog.model';
import { User } from '@database/models/user.model';
import type { ListNotificationLogsQuery } from './notifications.dto';
import { isMarketingNotification, type EmailTemplateData } from './templates/registry';
import { NOTIFICATION_SYSTEM_MESSAGES } from './emailCopy';
import { enqueueNotification, type EmailAttachmentSpec, type EnqueueParams } from './notificationDelivery';

export { EMAIL_JOB_NAME, type EmailJobPayload } from './notificationDelivery';

function todayBucket(): string {
  return new Date().toISOString().slice(0, 10);
}

import { broadcastService, type BroadcastInput, type BroadcastSendResult } from './broadcast.service';

type ReviewedProduct = { id: string; status?: string; reviewedAt?: Date | string | null };
const decisionReference = (product: ReviewedProduct) =>
  `${product.id}:${product.reviewedAt ? new Date(product.reviewedAt).getTime() : 0}`;

export class NotificationsService {
  async listLogs(filters: ListNotificationLogsQuery = {}) {
    const where: Record<string | symbol, unknown> = {};
    if (filters.type) where.type = filters.type;
    if (filters.channel) where.channel = filters.channel;
    if (filters.status) where.status = filters.status;
    if (filters.errorCategory) where.errorCategory = filters.errorCategory;
    if (filters.referenceId) where.referenceId = filters.referenceId;

    const search = filters.search?.trim();
    if (search) {
      where[Op.or] = [
        { recipientEmail: { [Op.iLike]: `%${search}%` } },
        { '$user.email$': { [Op.iLike]: `%${search}%` } },
      ];
    }
    const userInclude = { model: User, as: 'user', attributes: ['email'], required: false };

    return NotificationLog.findAll({
      where,
      limit: 100,
      include: [userInclude],
      order: [['createdAt', 'DESC']],
    });
  }

  /**
   * Resolves broadcast targets (by role or explicit userIds) and enqueues an
   * ADMIN_BROADCAST email to each via the same `enqueue` primitive every
   * other trigger uses — no parallel send path.
   */
  async broadcast(
    actorId: string,
    params: BroadcastInput,
  ): Promise<BroadcastSendResult> {
    return broadcastService.sendOrSchedule(actorId, params);
  }

  /** Creates (or reuses) a PENDING NotificationLog and queues delivery; see notificationDelivery. */
  enqueue(params: EnqueueParams): Promise<NotificationLog | null> {
    return enqueueNotification(params);
  }

  async createTest(actorId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const type = (body.type as NotificationType) ?? 'WELCOME';
    const userId = String(body.userId ?? actorId);
    const referenceId = String(body.referenceId ?? randomUUID());
    const log = await this.enqueue({
      userId,
      type,
      referenceType: String(body.referenceType ?? 'User'),
      referenceId,
      templateData: (body.templateData as EmailTemplateData) ?? {},
      actorId,
      urgency: isMarketingNotification(type) ? 'marketing' : 'transactional',
    });

    return {
      ...(log?.get({ plain: true }) ?? {}),
      message: NOTIFICATION_SYSTEM_MESSAGES.queuedForDelivery,
    };
  }

  // --- Typed helpers (trigger matrix) ---

  /**
   * `resend` is a shopper explicitly asking again: it gets its own reference, otherwise the
   * duplicate guard would return today's already-sent email and nothing new would arrive.
   */
  sendEmailVerification(userId: string, templateData: EmailTemplateData = {}, options: { strict?: boolean; resend?: boolean } = {}) {
    return this.enqueue({
      userId,
      type: 'EMAIL_VERIFICATION',
      referenceType: 'User',
      referenceId: options.resend ? `${userId}:${Date.now()}` : `${userId}:${todayBucket()}`,
      templateData,
      strict: options.strict,
    });
  }

  sendPasswordReset(userId: string, templateData: EmailTemplateData, options: { strict?: boolean } = {}) {
    return this.enqueue({
      userId,
      type: 'PASSWORD_RESET',
      referenceType: 'User',
      referenceId: randomUUID(),
      templateData,
      strict: options.strict,
    });
  }

  sendAdminUserInvite(userId: string, templateData: EmailTemplateData, options: { strict?: boolean } = {}) {
    return this.enqueue({
      userId,
      type: 'ADMIN_USER_INVITE',
      referenceType: 'User',
      referenceId: randomUUID(),
      templateData,
      strict: options.strict,
    });
  }

  sendAdminVendorOwnerInvite(
    userId: string,
    vendorId: string,
    templateData: EmailTemplateData,
    options: { strict?: boolean } = {},
  ) {
    return this.enqueue({
      userId,
      type: 'ADMIN_VENDOR_OWNER_INVITE',
      referenceType: 'Vendor',
      referenceId: `${vendorId}:${randomUUID()}`,
      templateData,
      strict: options.strict,
    });
  }

  sendLoginOtp(userId: string, otpId: string, templateData: EmailTemplateData, options: { strict?: boolean } = {}) {
    return this.enqueue({
      userId,
      type: 'LOGIN_OTP',
      referenceType: 'OtpCode',
      referenceId: otpId,
      templateData,
      strict: options.strict,
    });
  }

  sendWelcome(userId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'WELCOME',
      referenceType: 'User',
      referenceId: userId,
      templateData,
    });
  }

  sendOrderConfirmation(userId: string, orderId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'ORDER_CONFIRMATION',
      referenceType: 'Order',
      referenceId: orderId,
      templateData: {
        ...templateData,
        orderId,
        // An order a Super Admin placed for the customer says so, for transparency.
        supportNote: getRequestContext()?.assistedBy ? ' This order was placed for you by our support team, at your request.' : '',
      },
    });
  }

  sendVendorNewOrder(vendorUserId: string, subOrderId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId: vendorUserId,
      type: 'VENDOR_NEW_ORDER',
      referenceType: 'SubOrder',
      referenceId: subOrderId,
      templateData,
    });
  }

  sendPaymentReceipt(userId: string, orderId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'PAYMENT_RECEIPT',
      referenceType: 'Order',
      referenceId: orderId,
      templateData: { ...templateData, orderId },
    });
  }

  sendPaymentFailed(userId: string, orderId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'PAYMENT_FAILED',
      referenceType: 'Order',
      referenceId: `${orderId}:failed:${todayBucket()}`,
      templateData: { ...templateData, orderId },
    });
  }

  sendSubOrderShipped(userId: string, subOrderId: string, templateData: EmailTemplateData = {}, attachments?: EmailAttachmentSpec[]) {
    return this.enqueue({
      userId,
      type: 'SUBORDER_SHIPPED',
      referenceType: 'SubOrder',
      referenceId: subOrderId,
      templateData,
      attachments,
    });
  }

  sendSubOrderDelivered(userId: string, subOrderId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'SUBORDER_DELIVERED',
      referenceType: 'SubOrder',
      referenceId: subOrderId,
      templateData,
    });
  }

  /** At most one review request per shopper per day, covering one order (not one per seller part). */
  sendReviewRequest(userId: string, _orderId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'REVIEW_REQUEST',
      referenceType: 'ReviewRequestDay',
      referenceId: `${userId}:${todayBucket()}`,
      templateData,
      urgency: 'marketing',
    });
  }

  sendOrderCancelled(userId: string, orderId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'ORDER_CANCELLED',
      referenceType: 'Order',
      referenceId: orderId,
      templateData: { ...templateData, orderId },
    });
  }

  /** One vendor's part of an order cancelled, the rest still going. */
  sendSubOrderCancelled(userId: string, subOrderId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({ userId, type: 'SUBORDER_CANCELLED', referenceType: 'SubOrder', referenceId: subOrderId, templateData });
  }

  /** A return's status update: one email per status (approved, picked up, rejected…), not per return. */
  sendOrderReturned(userId: string, returnId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'ORDER_RETURNED',
      referenceType: `ReturnRequest:${String(templateData.status ?? 'UPDATED')}`,
      referenceId: returnId,
      templateData,
    });
  }

  sendRefundProcessed(
    userId: string,
    referenceId: string,
    templateData: EmailTemplateData = {},
    referenceType = 'ReturnRequest',
    transaction?: Transaction,
  ) {
    return this.enqueue({
      userId,
      transaction,
      type: 'REFUND_PROCESSED',
      referenceType,
      referenceId,
      templateData,
    });
  }

  sendRefundInitiated(
    userId: string,
    referenceId: string,
    templateData: EmailTemplateData = {},
    referenceType = 'ReturnRequest',
  ) {
    return this.enqueue({
      userId,
      type: 'REFUND_INITIATED',
      referenceType,
      referenceId,
      templateData,
    });
  }

  sendWalletRechargeFailed(
    userId: string,
    rechargeId: string,
    templateData: EmailTemplateData = {},
  ) {
    const reason = String(templateData.reason ?? 'payment_failed');
    const reasonMessage =
      reason === 'max_balance_refunded'
        ? 'Your payment has been refunded to your original payment method.'
        : reason === 'max_balance_refund_initiated'
          ? 'Your payment is being refunded because your wallet balance limit was reached.'
          : 'The payment did not complete. You can try again from your wallet page.';
    return this.enqueue({
      userId,
      type: 'WALLET_RECHARGE_FAILED',
      referenceType: 'WalletRechargeOrder',
      referenceId: `${rechargeId}:${reason}:${todayBucket()}`,
      templateData: { ...templateData, rechargeId, reasonMessage },
    });
  }

  sendVendorApplicationReceived(userId: string, vendorId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'VENDOR_APPLICATION_RECEIVED',
      referenceType: 'Vendor',
      referenceId: vendorId,
      templateData,
    });
  }

  sendAdminNewVendorPending(adminUserId: string, vendorId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId: adminUserId,
      type: 'ADMIN_NEW_VENDOR_PENDING',
      referenceType: 'Vendor',
      referenceId: `${vendorId}:${adminUserId}`,
      templateData,
    });
  }

  sendVendorApproved(userId: string, vendorId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'VENDOR_APPROVED',
      referenceType: 'Vendor',
      referenceId: vendorId,
      templateData,
    });
  }

  sendVendorRejected(userId: string, vendorId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'VENDOR_REJECTED',
      referenceType: 'Vendor',
      referenceId: vendorId,
      templateData,
    });
  }

  /** To the address an erased customer had; the address is removed from the log as soon as the mail is sent. */
  sendAccountAnonymized(to: string, userId: string) {
    return this.enqueue({ to: { email: to }, type: 'USER_ANONYMIZED', referenceType: 'User', referenceId: userId, templateData: {} });
  }

  sendVendorSuspended(userId: string, vendorId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'VENDOR_SUSPENDED',
      referenceType: 'Vendor',
      referenceId: `${vendorId}:${todayBucket()}`,
      templateData,
    });
  }

  /** A listing can be reviewed again and again, so each decision is its own email. */
  sendProductApproved(userId: string, product: ReviewedProduct, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'PRODUCT_APPROVED',
      referenceType: 'Product',
      referenceId: decisionReference(product),
      templateData: {
        availability: product.status === 'PAUSED' ? 'It is still paused: resume it when you are ready to sell.' : 'It is now on sale.',
        ...templateData,
      },
    });
  }

  /** A draft the platform created for the vendor. */
  sendProductListedByPlatform(userId: string, productId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'PRODUCT_LISTED_BY_PLATFORM',
      referenceType: 'Product',
      referenceId: productId,
      templateData,
    });
  }

  /** The platform changed the vendor's listing. `changeId` makes each audited change its own email. */
  sendProductUpdatedByPlatform(userId: string, changeId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'PRODUCT_UPDATED_BY_PLATFORM',
      referenceType: 'Product',
      referenceId: `${changeId}:${userId}`,
      templateData,
    });
  }

  /** The platform submitted the vendor's listing for review, with the recorded consent. */
  sendProductSubmittedByPlatform(userId: string, productId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'PRODUCT_SUBMITTED_BY_PLATFORM',
      referenceType: 'Product',
      referenceId: productId,
      templateData,
    });
  }

  sendProductRejected(userId: string, product: ReviewedProduct, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'PRODUCT_REJECTED',
      referenceType: 'Product',
      referenceId: decisionReference(product),
      templateData,
    });
  }

  sendKycDocumentRejected(userId: string, documentId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'KYC_DOCUMENT_REJECTED',
      referenceType: 'VendorDocument',
      // Unique per rejection so a later reject of the same document still notifies.
      referenceId: `${documentId}-reject-${Date.now()}`,
      templateData,
    });
  }

  /** One digest per seller per day (see jobs/lowStockDigest). */
  sendLowStockAlert(userId: string, vendorId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'LOW_STOCK_ALERT',
      referenceType: 'Vendor',
      referenceId: `low-stock:${vendorId}:${todayBucket()}`,
      templateData,
    });
  }

  sendPayoutProcessed(userId: string, payoutId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'PAYOUT_PROCESSED',
      referenceType: 'Payout',
      referenceId: `${payoutId}:${userId}`,
      templateData,
    });
  }

  sendPayoutPaid(userId: string, payoutId: string, templateData: EmailTemplateData = {}, attachments?: EmailAttachmentSpec[]) {
    return this.enqueue({
      userId,
      type: 'PAYOUT_PAID',
      referenceType: 'Payout',
      referenceId: payoutId,
      templateData,
      attachments,
    });
  }

  sendDeliveryAttemptFailed(userId: string, shipmentId: string, templateData: EmailTemplateData = {}) {
    const attemptCount = String(templateData.failedAttemptCount ?? '1');
    return this.enqueue({
      userId,
      type: 'DELIVERY_ATTEMPT_FAILED',
      referenceType: 'Shipment',
      // Unique per attempt so a 2nd/3rd failure still notifies.
      referenceId: `${shipmentId}:attempt:${attemptCount}`,
      templateData,
    });
  }

  sendPayoutFailed(userId: string, payoutId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'PAYOUT_FAILED',
      referenceType: 'Payout',
      referenceId: `${payoutId}:${userId}`,
      templateData,
    });
  }

  sendAbandonedCart(userId: string, cartId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'ABANDONED_CART',
      referenceType: 'Cart',
      referenceId: `${cartId}:${todayBucket()}`,
      templateData,
      urgency: 'marketing',
    });
  }

  /** `referenceId` names the product and the price, so each price is announced once. */
  sendPriceDropAlert(userId: string, referenceId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'PRICE_DROP_ALERT',
      referenceType: 'Product',
      referenceId,
      templateData,
      urgency: 'marketing',
    });
  }

  sendBackInStock(userId: string, productId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'BACK_IN_STOCK',
      referenceType: 'Product',
      referenceId: `${productId}:${todayBucket()}`,
      templateData,
      urgency: 'marketing',
    });
  }

  sendCouponDecision(userId: string, type: 'COUPON_APPROVED' | 'COUPON_REJECTED', referenceId: string, templateData: EmailTemplateData = {}) { return this.enqueue({ userId, type, referenceType: 'Coupon', referenceId, templateData }); }

  sendCouponUsageLimit(userId: string, couponId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'COUPON_USAGE_LIMIT',
      referenceType: 'Coupon',
      referenceId: couponId,
      templateData,
    });
  }

  sendCouponExpiring(userId: string, couponId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'COUPON_EXPIRING',
      referenceType: 'Coupon',
      referenceId: couponId,
      templateData,
    });
  }

  sendCouponOfferExpiring(userId: string, couponId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'COUPON_OFFER_EXPIRING',
      referenceType: 'Coupon',
      referenceId: `${couponId}:${userId}`,
      templateData,
      urgency: 'marketing',
    });
  }

  sendTicketCreated(userId: string, ticketId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'TICKET_CREATED',
      referenceType: 'SupportTicket',
      referenceId: `${ticketId}:${userId}`,
      templateData: { ...templateData, ticketId },
    });
  }

  sendTicketReplied(userId: string, ticketId: string, templateData: EmailTemplateData = {}) {
    const messageId =
      typeof templateData.messageId === 'string' && templateData.messageId
        ? templateData.messageId
        : `${Date.now()}`;
    return this.enqueue({
      userId,
      type: 'TICKET_REPLIED',
      referenceType: 'SupportTicket',
      // Unique per message so same-day follow-up replies still notify.
      referenceId: `${ticketId}:reply:${messageId}:${userId}`,
      templateData: { ...templateData, ticketId },
    });
  }

  sendTicketResolved(userId: string, ticketId: string, templateData: EmailTemplateData = {}) {
    const resolvedAt =
      typeof templateData.resolvedAt === 'string' && templateData.resolvedAt
        ? templateData.resolvedAt
        : new Date().toISOString();
    return this.enqueue({
      userId,
      type: 'TICKET_RESOLVED',
      referenceType: 'SupportTicket',
      // Unique per resolve cycle so reopen → resolve notifies again.
      referenceId: `${ticketId}:resolved:${resolvedAt}:${userId}`,
      templateData: { ...templateData, ticketId },
    });
  }

  sendTicketReopened(userId: string, ticketId: string, templateData: EmailTemplateData = {}) {
    const reopenedAt =
      typeof templateData.reopenedAt === 'string' && templateData.reopenedAt
        ? templateData.reopenedAt
        : new Date().toISOString();
    return this.enqueue({
      userId,
      type: 'TICKET_REOPENED',
      referenceType: 'SupportTicket',
      // Unique per reopen event (not calendar-day bucket).
      referenceId: `${ticketId}:reopen:${reopenedAt}:${userId}`,
      templateData: { ...templateData, ticketId },
    });
  }

  sendBugReportTriaged(userId: string, bugReportId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'BUG_REPORT_TRIAGED',
      referenceType: 'BugReport',
      referenceId: bugReportId,
      templateData: { ...templateData, bugReportId },
    });
  }

  sendBugReportFixed(userId: string, bugReportId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'BUG_REPORT_FIXED',
      referenceType: 'BugReport',
      // Bucket so re-FIXED after IN_PROGRESS can notify again the same day.
      referenceId: `${bugReportId}:fixed:${todayBucket()}`,
      templateData: { ...templateData, bugReportId },
    });
  }

  sendBugReportWontFix(userId: string, bugReportId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'BUG_REPORT_WONT_FIX',
      referenceType: 'BugReport',
      referenceId: bugReportId,
      templateData: { ...templateData, bugReportId },
    });
  }

  sendBugReportDuplicate(userId: string, bugReportId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'BUG_REPORT_DUPLICATE',
      referenceType: 'BugReport',
      referenceId: bugReportId,
      templateData: { ...templateData, bugReportId },
    });
  }

  sendQuestionAnswered(userId: string, questionId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'QUESTION_ANSWERED',
      referenceType: 'ProductQuestion',
      referenceId: questionId,
      templateData: { ...templateData, questionId },
    });
  }

  sendReviewReplied(userId: string, reviewId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId,
      type: 'REVIEW_REPLIED',
      referenceType: 'Review',
      referenceId: reviewId,
      templateData: { ...templateData, reviewId },
    });
  }

  sendVendorOrderCancelled(vendorUserId: string, subOrderId: string, templateData: EmailTemplateData = {}) {
    return this.enqueue({
      userId: vendorUserId,
      type: 'VENDOR_ORDER_CANCELLED',
      referenceType: 'SubOrder',
      referenceId: subOrderId,
      templateData: { ...templateData, subOrderId },
    });
  }
}

export const notificationsService = new NotificationsService();
