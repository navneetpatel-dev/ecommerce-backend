import { Model, DataTypes, Sequelize, InferAttributes, InferCreationAttributes, CreationOptional } from 'sequelize';
import type { ModelRegistry } from './index';

export type AdminEntityType = 'USER' | 'VENDOR';

/** An internal note an admin keeps on a user or vendor. Never shown to the person it is about. */
export class AdminNote extends Model<InferAttributes<AdminNote>, InferCreationAttributes<AdminNote>> {
  declare id: CreationOptional<string>;
  declare entityType: AdminEntityType;
  declare entityId: string;
  declare body: string;
  declare pinned: CreationOptional<boolean>;
  declare authorId: string;
  declare createdBy: string | null;
  declare updatedBy: string | null;
  declare deletedBy: string | null;
  declare readonly createdAt: CreationOptional<Date>;
  declare readonly updatedAt: CreationOptional<Date>;
  declare readonly deletedAt: CreationOptional<Date>;

  static associate(models: ModelRegistry) {
    AdminNote.belongsTo(models.User, { foreignKey: 'authorId', as: 'author', constraints: false });
  }
}

export const initAdminNoteModel = (sequelize: Sequelize) => {
  AdminNote.init(
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
      entityType: { type: DataTypes.STRING(16), allowNull: false },
      entityId: { type: DataTypes.UUID, allowNull: false },
      body: { type: DataTypes.TEXT, allowNull: false },
      pinned: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      authorId: { type: DataTypes.UUID, allowNull: false },
      createdBy: { type: DataTypes.UUID, allowNull: true },
      updatedBy: { type: DataTypes.UUID, allowNull: true },
      deletedBy: { type: DataTypes.UUID, allowNull: true },
      createdAt: DataTypes.DATE,
      updatedAt: DataTypes.DATE,
      deletedAt: DataTypes.DATE,
    },
    { sequelize, tableName: 'admin_notes', timestamps: true, paranoid: true },
  );
  return AdminNote;
};
