import { Model, DataTypes, Sequelize, InferAttributes, InferCreationAttributes, CreationOptional } from 'sequelize';
import type { AdminEntityType } from './adminNote.model';

/** A short lowercase label an admin puts on a user or vendor, to find them again. */
export class AdminEntityTag extends Model<InferAttributes<AdminEntityTag>, InferCreationAttributes<AdminEntityTag>> {
  declare id: CreationOptional<string>;
  declare entityType: AdminEntityType;
  declare entityId: string;
  declare tag: string;
  declare createdBy: string | null;
  declare readonly createdAt: CreationOptional<Date>;
  declare readonly updatedAt: CreationOptional<Date>;
}

export const initAdminEntityTagModel = (sequelize: Sequelize) => {
  AdminEntityTag.init(
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
      entityType: { type: DataTypes.STRING(16), allowNull: false },
      entityId: { type: DataTypes.UUID, allowNull: false },
      tag: { type: DataTypes.STRING(30), allowNull: false },
      createdBy: { type: DataTypes.UUID, allowNull: true },
      createdAt: DataTypes.DATE,
      updatedAt: DataTypes.DATE,
    },
    { sequelize, tableName: 'admin_entity_tags', timestamps: true },
  );
  return AdminEntityTag;
};
