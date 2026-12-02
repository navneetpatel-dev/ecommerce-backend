import { Model, DataTypes, Sequelize, InferAttributes, InferCreationAttributes, CreationOptional } from 'sequelize';
import { paiseBackedRupees } from '@modules/pricing/paiseBackedRupees';
import type { PlatformInvoiceSnapshot } from '@modules/pricing/platformFeeInvoice';
import {
  REFUND_METHOD_VALUES,
  REFUND_STATUS,
  REFUND_STATUS_VALUES,
  RETURN_REASON_VALUES,
  RETURN_STATUS,
  RETURN_STATUS_VALUES,
  RETURN_TYPE,
  RETURN_TYPE_VALUES,
  type RefundMethod,
  type RefundStatus,
  type ReturnReason,
  type ReturnStatus,
  type ReturnType,
} from '@core/constants/statuses';
import type { ModelRegistry } from './index';

export class ReturnRequest extends Model<InferAttributes<ReturnRequest>, InferCreationAttributes<ReturnRequest>> {
  declare id: CreationOptional<string>;
  declare subOrderId: string;
  declare orderItemId: string;
  declare userId: string;
  declare reason: string;
  declare reasonCode: ReturnReason;
  declare returnQuantity: CreationOptional<number | null>;
  declare status: ReturnStatus;
  declare photoUrls: CreationOptional<string[]>;
  declare refundMethod: CreationOptional<RefundMethod | null>;
  declare refundStatus: CreationOptional<RefundStatus>;
  declare refundAmount: number | null;
  /** Held back from the refund because the items kept no longer qualify for the offer. */
  declare offerAdjustmentPaise: CreationOptional<number | null>;
  declare refundTaxAmount: CreationOptional<number | null>;
  /** The supply value and GST the vendor's credit note reverses (null on older rows). */
  declare refundSupplyTaxablePaise: CreationOptional<number | null>;
  declare refundSupplyTaxPaise: CreationOptional<number | null>;
  /** Merchandise (pre-tax item) part of the refund, frozen from PricingEngine at approval. NULL until approved. */
  declare refundMerchandiseAmountPaise: CreationOptional<number | null>;
  /** Rupee view of `refundMerchandiseAmountPaise`. */
  declare refundMerchandiseAmount: CreationOptional<number | null>;
  declare refundCommissionAmount: CreationOptional<number | null>;
  declare refundTcsAmount: CreationOptional<number | null>;
  declare refundNetClawback: CreationOptional<number | null>;
  declare walletRefundAmount: CreationOptional<number>;
  declare codCashRefundPaise: CreationOptional<number | null>;
  declare razorpayRefundAmount: CreationOptional<number>;
  declare shippingRefundAmount: CreationOptional<number>;
  declare returnShippingFeeAmount: CreationOptional<number>;
  /** The platform's invoice for the return shipping fee kept from the refund. */
  declare returnFeeInvoiceSnapshot: CreationOptional<PlatformInvoiceSnapshot | null>;
  declare razorpayRefundId: CreationOptional<string | null>;
  declare refundAttemptCount: CreationOptional<number>;
  declare lastRefundAttemptAt: CreationOptional<Date | null>;
  declare refundFailureReason: CreationOptional<string | null>;
  declare receivedAt: CreationOptional<Date | null>;
  /** When a vendor/admin put the returned units back into stock (never automatic). */
  declare restockedAt: CreationOptional<Date | null>;
  declare restockedBy: CreationOptional<string | null>;
  declare rejectionReason: CreationOptional<string | null>;
  declare disputeReason: CreationOptional<string | null>;
  declare disputeDescription: CreationOptional<string | null>;
  declare disputeEvidenceUrls: CreationOptional<string[]>;
  declare disputedAt: CreationOptional<Date | null>;
  declare disputedBy: CreationOptional<string | null>;
  declare disputeStatus: CreationOptional<'PENDING' | 'UPHELD' | 'REJECTED' | null>;
  declare disputeResolvedAt: CreationOptional<Date | null>;
  declare disputeResolvedBy: CreationOptional<string | null>;
  declare disputeResolutionNotes: CreationOptional<string | null>;
  declare type: CreationOptional<ReturnType>;
  declare replacementReservedAt: CreationOptional<Date | null>;
  declare replacementDeliveredAt: CreationOptional<Date | null>;
  declare replacementTrackingNumber: CreationOptional<string | null>;
  declare replacementShippedAt: CreationOptional<Date | null>;
  declare pickupFailureCount: CreationOptional<number>;
  declare pickupFailureReason: CreationOptional<string | null>;
  declare resolvedById: string | null;
  declare resolvedAt: Date | null;
  declare createdBy: string | null;
  declare updatedBy: string | null;
  declare deletedBy: string | null;
  declare readonly createdAt: CreationOptional<Date>;
  declare readonly updatedAt: CreationOptional<Date>;
  declare readonly deletedAt: CreationOptional<Date>;

  static associate(models: ModelRegistry) {
    ReturnRequest.belongsTo(models.SubOrder, { foreignKey: 'subOrderId', as: 'subOrder' });
    ReturnRequest.belongsTo(models.OrderItem, { foreignKey: 'orderItemId', as: 'orderItem' });
    ReturnRequest.belongsTo(models.User, { foreignKey: 'userId', as: 'user' });
    ReturnRequest.hasOne(models.CreditNote, { foreignKey: 'returnRequestId', as: 'creditNote' });
    ReturnRequest.hasOne(models.DebitNote, { foreignKey: 'returnRequestId', as: 'debitNote' });
  }
}

export const initReturnRequestModel = (sequelize: Sequelize) => {
  ReturnRequest.init(
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
      subOrderId: { type: DataTypes.UUID, allowNull: false },
      orderItemId: { type: DataTypes.UUID, allowNull: false },
      userId: { type: DataTypes.UUID, allowNull: false },
      reason: { type: DataTypes.TEXT, allowNull: false },
      reasonCode: {
        type: DataTypes.ENUM(...RETURN_REASON_VALUES),
        allowNull: false,
      },
      returnQuantity: { type: DataTypes.INTEGER, allowNull: true },
      status: {
        type: DataTypes.ENUM(...RETURN_STATUS_VALUES),
        defaultValue: RETURN_STATUS.REQUESTED,
      },
      photoUrls: {
        type: DataTypes.JSONB,
        allowNull: false,
        defaultValue: [],
      },
      refundMethod: { type: DataTypes.ENUM(...REFUND_METHOD_VALUES), allowNull: true },
      refundStatus: {
        type: DataTypes.ENUM(...REFUND_STATUS_VALUES),
        allowNull: false,
        defaultValue: REFUND_STATUS.NONE,
      },
      refundAmount: { type: DataTypes.DECIMAL(10, 2), allowNull: true },
      offerAdjustmentPaise: { type: DataTypes.BIGINT, allowNull: true },
      refundTaxAmount: { type: DataTypes.DECIMAL(10, 2), allowNull: true },
      refundSupplyTaxablePaise: { type: DataTypes.BIGINT, allowNull: true },
      refundSupplyTaxPaise: { type: DataTypes.BIGINT, allowNull: true },
      refundCommissionAmount: { type: DataTypes.DECIMAL(10, 2), allowNull: true },
      refundTcsAmount: { type: DataTypes.DECIMAL(10, 2), allowNull: true },
      refundNetClawback: { type: DataTypes.DECIMAL(10, 2), allowNull: true },
      walletRefundAmount: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
      codCashRefundPaise: { type: DataTypes.BIGINT, allowNull: true },
      razorpayRefundAmount: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
      shippingRefundAmount: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
      returnShippingFeeAmount: { type: DataTypes.DECIMAL(10, 2), allowNull: false, defaultValue: 0 },
      returnFeeInvoiceSnapshot: { type: DataTypes.JSONB, allowNull: true },
      refundMerchandiseAmountPaise: { type: DataTypes.BIGINT, allowNull: true },
      refundMerchandiseAmount: paiseBackedRupees('refundMerchandiseAmountPaise'),
      razorpayRefundId: { type: DataTypes.STRING, allowNull: true },
      refundAttemptCount: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      lastRefundAttemptAt: { type: DataTypes.DATE, allowNull: true },
      refundFailureReason: { type: DataTypes.STRING(255), allowNull: true },
      receivedAt: { type: DataTypes.DATE, allowNull: true },
      restockedAt: { type: DataTypes.DATE, allowNull: true },
      restockedBy: { type: DataTypes.UUID, allowNull: true },
      rejectionReason: { type: DataTypes.TEXT, allowNull: true },
      disputeReason: { type: DataTypes.STRING(255), allowNull: true },
      disputeDescription: { type: DataTypes.TEXT, allowNull: true },
      disputeEvidenceUrls: { type: DataTypes.JSONB, allowNull: false, defaultValue: [] },
      disputedAt: { type: DataTypes.DATE, allowNull: true },
      disputedBy: { type: DataTypes.UUID, allowNull: true },
      disputeStatus: {
        type: DataTypes.ENUM('PENDING', 'UPHELD', 'REJECTED'),
        allowNull: true,
      },
      disputeResolvedAt: { type: DataTypes.DATE, allowNull: true },
      disputeResolvedBy: { type: DataTypes.UUID, allowNull: true },
      disputeResolutionNotes: { type: DataTypes.TEXT, allowNull: true },
      type: { type: DataTypes.ENUM(...RETURN_TYPE_VALUES), allowNull: false, defaultValue: RETURN_TYPE.REFUND },
      replacementReservedAt: { type: DataTypes.DATE, allowNull: true },
      replacementDeliveredAt: { type: DataTypes.DATE, allowNull: true },
      replacementTrackingNumber: { type: DataTypes.STRING(120), allowNull: true },
      replacementShippedAt: { type: DataTypes.DATE, allowNull: true },
      pickupFailureCount: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      pickupFailureReason: { type: DataTypes.TEXT, allowNull: true },
      resolvedById: { type: DataTypes.UUID, allowNull: true },
      resolvedAt: { type: DataTypes.DATE, allowNull: true },
      createdBy: { type: DataTypes.UUID, allowNull: true },
      updatedBy: { type: DataTypes.UUID, allowNull: true },
      deletedBy: { type: DataTypes.UUID, allowNull: true },
      createdAt: DataTypes.DATE,
      updatedAt: DataTypes.DATE,
      deletedAt: DataTypes.DATE,
    },
    { sequelize, tableName: 'return_requests', timestamps: true, paranoid: true },
  );
  return ReturnRequest;
};
