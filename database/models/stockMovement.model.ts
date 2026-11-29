import { Model, DataTypes, Sequelize, InferAttributes, InferCreationAttributes, CreationOptional } from 'sequelize';
import type { StockMovementReason } from '@core/constants/stock';
import type { ModelRegistry } from './index';

/** One change of a variant's stock. Written once, never edited. */
export class StockMovement extends Model<InferAttributes<StockMovement>, InferCreationAttributes<StockMovement>> {
  declare id: CreationOptional<string>;
  declare variantId: string;
  declare productId: string;
  declare vendorId: string | null;
  declare quantityBefore: number;
  declare quantityAfter: number;
  declare reason: StockMovementReason;
  declare referenceType: string | null;
  declare referenceId: string | null;
  /** Null when the system made the change (an unpaid order expiring, a returned parcel). */
  declare actorId: string | null;
  declare readonly createdAt: CreationOptional<Date>;

  static associate(models: ModelRegistry) {
    StockMovement.belongsTo(models.User, { foreignKey: 'actorId', as: 'actor', constraints: false });
  }
}

export const initStockMovementModel = (sequelize: Sequelize) => {
  StockMovement.init(
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
      variantId: { type: DataTypes.UUID, allowNull: false },
      productId: { type: DataTypes.UUID, allowNull: false },
      vendorId: { type: DataTypes.UUID, allowNull: true },
      quantityBefore: { type: DataTypes.INTEGER, allowNull: false },
      quantityAfter: { type: DataTypes.INTEGER, allowNull: false },
      reason: { type: DataTypes.STRING(32), allowNull: false },
      referenceType: { type: DataTypes.STRING(32), allowNull: true },
      referenceId: { type: DataTypes.UUID, allowNull: true },
      actorId: { type: DataTypes.UUID, allowNull: true },
      createdAt: DataTypes.DATE,
    },
    { sequelize, tableName: 'stock_movements', timestamps: true, updatedAt: false },
  );
  return StockMovement;
};
