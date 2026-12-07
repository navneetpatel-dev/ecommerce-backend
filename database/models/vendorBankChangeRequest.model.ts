import { Model, DataTypes, Sequelize, InferAttributes, InferCreationAttributes, CreationOptional } from 'sequelize';

export type BankChangeStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'SUPERSEDED';

/** A new payout account a store asked for, waiting for a Super Admin. */
export class VendorBankChangeRequest extends Model<InferAttributes<VendorBankChangeRequest>, InferCreationAttributes<VendorBankChangeRequest>> {
  declare id: CreationOptional<string>;
  declare vendorId: string;
  declare newBankDetails: Record<string, unknown>;
  declare status: CreationOptional<BankChangeStatus>;
  declare requestedBy: string | null;
  declare decidedBy: CreationOptional<string | null>;
  declare decidedAt: CreationOptional<Date | null>;
  declare decisionNote: CreationOptional<string | null>;
  declare readonly createdAt: CreationOptional<Date>;
  declare readonly updatedAt: CreationOptional<Date>;
}

export function initVendorBankChangeRequestModel(sequelize: Sequelize) {
  VendorBankChangeRequest.init(
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
      vendorId: { type: DataTypes.UUID, allowNull: false },
      newBankDetails: { type: DataTypes.JSONB, allowNull: false },
      status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'PENDING' },
      requestedBy: { type: DataTypes.UUID, allowNull: true },
      decidedBy: { type: DataTypes.UUID, allowNull: true },
      decidedAt: { type: DataTypes.DATE, allowNull: true },
      decisionNote: { type: DataTypes.TEXT, allowNull: true },
      createdAt: DataTypes.DATE,
      updatedAt: DataTypes.DATE,
    },
    { sequelize, tableName: 'vendor_bank_change_requests', timestamps: true },
  );
  return VendorBankChangeRequest;
}
