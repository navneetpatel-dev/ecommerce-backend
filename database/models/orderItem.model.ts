import { Model, DataTypes, Sequelize, InferAttributes, InferCreationAttributes, CreationOptional } from 'sequelize';
import { paiseBackedRupees } from '@modules/pricing/paiseBackedRupees';
import type { ModelRegistry } from './index';

export type OrderCatalogSnapshot = {
  attributes: Record<string, string>;
  imageUrl: string | null;
  sku: string;
};

export class OrderItem extends Model<InferAttributes<OrderItem>, InferCreationAttributes<OrderItem>> {
  declare id: CreationOptional<string>;
  declare subOrderId: string;
  declare variantId: string;
  /** The product's category when sold; null on rows written before it was kept. */
  declare categoryId: CreationOptional<string | null>;
  /** The return window it was sold with, in days (0: no returns); never changes afterwards. */
  declare returnWindowDays: CreationOptional<number | null>;
  declare productName: string;
  declare catalogSnapshot: CreationOptional<OrderCatalogSnapshot | null>;
  declare quantity: number;
  declare unitPrice: CreationOptional<number>;
  /** Pre-discount extended price frozen at checkout. */
  declare lineSubtotal: CreationOptional<number>;
  /** Customer line total after discount, including tax. */
  declare lineTotal: CreationOptional<number>;
  declare discountAmount: CreationOptional<number>;
  declare taxableAmount: CreationOptional<number>;
  declare taxAmount: CreationOptional<number>;
  declare taxBreakdown: CreationOptional<Record<string, unknown> | null>;
  declare commissionAmount: CreationOptional<number>;
  declare tcsAmount: CreationOptional<number>;
  declare netPayoutAmount: CreationOptional<number>;
  /** Frozen paise snapshots: the only stored money value. The rupee names above read from these. */
  declare unitPricePaise: number;
  declare discountAmountPaise: CreationOptional<number>;
  declare taxableAmountPaise: CreationOptional<number>;
  declare taxAmountPaise: CreationOptional<number>;
  /** The vendor's GST value of supply (before the platform's coupon share); null on older rows. */
  declare supplyTaxablePaise: CreationOptional<number | null>;
  declare supplyTaxPaise: CreationOptional<number | null>;
  declare commissionAmountPaise: CreationOptional<number>;
  declare tcsAmountPaise: CreationOptional<number>;
  declare netPayoutAmountPaise: CreationOptional<number>;
  declare createdBy: string | null;
  declare updatedBy: string | null;
  declare deletedBy: string | null;
  declare readonly createdAt: CreationOptional<Date>;
  declare readonly updatedAt: CreationOptional<Date>;
  declare readonly deletedAt: CreationOptional<Date>;

  static associate(models: ModelRegistry) {
    OrderItem.belongsTo(models.SubOrder, { foreignKey: 'subOrderId', as: 'subOrder' });
    OrderItem.belongsTo(models.ProductVariant, { foreignKey: 'variantId', as: 'variant' });
  }
}

export const initOrderItemModel = (sequelize: Sequelize) => {
  OrderItem.init(
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
      subOrderId: { type: DataTypes.UUID, allowNull: false },
      variantId: { type: DataTypes.UUID, allowNull: false },
      categoryId: { type: DataTypes.UUID, allowNull: true },
      returnWindowDays: { type: DataTypes.INTEGER, allowNull: true },
      productName: { type: DataTypes.STRING, allowNull: false },
      catalogSnapshot: { type: DataTypes.JSONB, allowNull: true },
      quantity: { type: DataTypes.INTEGER, allowNull: false },
      unitPrice: paiseBackedRupees('unitPricePaise'),
      lineSubtotal: { type: DataTypes.DECIMAL(10, 2), allowNull: true },
      lineTotal: { type: DataTypes.DECIMAL(10, 2), allowNull: true },
      discountAmount: paiseBackedRupees('discountAmountPaise'),
      taxableAmount: paiseBackedRupees('taxableAmountPaise'),
      taxAmount: paiseBackedRupees('taxAmountPaise'),
      taxBreakdown: { type: DataTypes.JSONB, allowNull: true },
      commissionAmount: paiseBackedRupees('commissionAmountPaise'),
      tcsAmount: paiseBackedRupees('tcsAmountPaise'),
      netPayoutAmount: paiseBackedRupees('netPayoutAmountPaise'),
      unitPricePaise: { type: DataTypes.BIGINT, allowNull: false },
      discountAmountPaise: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
      taxableAmountPaise: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
      taxAmountPaise: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
      supplyTaxablePaise: { type: DataTypes.BIGINT, allowNull: true },
      supplyTaxPaise: { type: DataTypes.BIGINT, allowNull: true },
      commissionAmountPaise: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
      tcsAmountPaise: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
      netPayoutAmountPaise: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 },
      createdBy: { type: DataTypes.UUID, allowNull: true },
      updatedBy: { type: DataTypes.UUID, allowNull: true },
      deletedBy: { type: DataTypes.UUID, allowNull: true },
      createdAt: DataTypes.DATE,
      updatedAt: DataTypes.DATE,
      deletedAt: DataTypes.DATE,
    },
    { sequelize, tableName: 'order_items', timestamps: true, paranoid: true },
  );
  return OrderItem;
};
