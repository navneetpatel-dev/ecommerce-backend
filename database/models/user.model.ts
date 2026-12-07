import { Model, DataTypes, Sequelize, InferAttributes, InferCreationAttributes, CreationOptional, NonAttribute } from 'sequelize';
import type { Role } from './role.model';
import type { Vendor } from './vendor.model';
import type { ModelRegistry } from './index';

export class User extends Model<InferAttributes<User>, InferCreationAttributes<User>> {
  declare id: CreationOptional<string>;
  declare email: string;
  declare passwordHash: string | null;
  declare googleId: string | null;
  declare name: string;
  declare phone: string | null;
  declare status: 'ACTIVE' | 'BLOCKED';
  declare roleId: string;
  declare vendorId: string | null;
  declare credentialVersion: CreationOptional<number>;
  declare sessionVersion: CreationOptional<number>;
  declare emailVerificationVersion: CreationOptional<number>;
  declare emailVerified: CreationOptional<boolean>;
  declare mustChangePassword: CreationOptional<boolean>;
  /** Why an admin blocked the account, and until when (null means until an admin unblocks it). */
  declare blockedReason: CreationOptional<string | null>;
  declare blockedAt: CreationOptional<Date | null>;
  declare blockedUntil: CreationOptional<Date | null>;
  declare blockedBy: CreationOptional<string | null>;
  declare lastLoginAt: CreationOptional<Date | null>;
  /** Restrict mode: the person can sign in and look, but cannot start anything new. */
  declare restrictedAt: CreationOptional<Date | null>;
  declare restrictedReason: CreationOptional<string | null>;
  declare restrictedBy: CreationOptional<string | null>;
  /** Set when an admin erased this person's details; the account keeps its orders but no personal data. */
  declare anonymizedAt: CreationOptional<Date | null>;
  declare inviteRevokedAt: CreationOptional<Date | null>;
  declare emailMarketingConsent: CreationOptional<boolean>;
  declare emailSuppressed: CreationOptional<boolean>;
  declare avatarUrl: string | null;
  declare razorpayCustomerId: string | null;
  declare createdBy: string | null;
  declare updatedBy: string | null;
  declare deletedBy: string | null;
  declare readonly createdAt: CreationOptional<Date>;
  declare readonly updatedAt: CreationOptional<Date>;
  declare readonly deletedAt: CreationOptional<Date>;

  declare role?: NonAttribute<Role>;
  declare vendor?: NonAttribute<Vendor>;

  static associate(models: ModelRegistry) {
    User.belongsTo(models.Role, { foreignKey: 'roleId', as: 'role' });
    User.belongsTo(models.Vendor, { foreignKey: 'vendorId', as: 'vendor' });
    User.hasMany(models.Address, { foreignKey: 'userId' });
    User.hasMany(models.SavedPaymentMethod, { foreignKey: 'userId', as: 'savedPaymentMethods' });
  }
}

export const initUserModel = (sequelize: Sequelize) => {
  User.init(
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
      email: { type: DataTypes.STRING, allowNull: false },
      passwordHash: { type: DataTypes.STRING, allowNull: true },
      googleId: { type: DataTypes.STRING, allowNull: true },
      name: { type: DataTypes.STRING, allowNull: false },
      phone: { type: DataTypes.STRING, allowNull: true },
      status: { type: DataTypes.ENUM('ACTIVE', 'BLOCKED'), defaultValue: 'ACTIVE' },
      roleId: { type: DataTypes.UUID, allowNull: false },
      vendorId: { type: DataTypes.UUID, allowNull: true },
      credentialVersion: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      sessionVersion: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      emailVerificationVersion: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      emailVerified: { type: DataTypes.BOOLEAN, defaultValue: false },
      mustChangePassword: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      blockedReason: { type: DataTypes.TEXT, allowNull: true },
      blockedAt: { type: DataTypes.DATE, allowNull: true },
      blockedUntil: { type: DataTypes.DATE, allowNull: true },
      blockedBy: { type: DataTypes.UUID, allowNull: true },
      lastLoginAt: { type: DataTypes.DATE, allowNull: true },
      restrictedAt: { type: DataTypes.DATE, allowNull: true },
      restrictedReason: { type: DataTypes.TEXT, allowNull: true },
      restrictedBy: { type: DataTypes.UUID, allowNull: true },
      anonymizedAt: { type: DataTypes.DATE, allowNull: true },
      inviteRevokedAt: { type: DataTypes.DATE, allowNull: true },
      emailMarketingConsent: { type: DataTypes.BOOLEAN, defaultValue: false },
      emailSuppressed: { type: DataTypes.BOOLEAN, defaultValue: false },
      avatarUrl: { type: DataTypes.STRING, allowNull: true },
      razorpayCustomerId: { type: DataTypes.STRING, allowNull: true },
      createdBy: { type: DataTypes.UUID, allowNull: true },
      updatedBy: { type: DataTypes.UUID, allowNull: true },
      deletedBy: { type: DataTypes.UUID, allowNull: true },
      createdAt: DataTypes.DATE,
      updatedAt: DataTypes.DATE,
      deletedAt: DataTypes.DATE,
    },
    {
      sequelize,
      tableName: 'users',
      timestamps: true,
      paranoid: true,
      hooks: {
        // Emails are stored lowercase everywhere — this is the last line of
        // defense for any write path that reaches the model directly instead
        // of through a normalized DTO (see auth.dto.ts's `emailSchema`).
        beforeValidate: (user) => {
          if (typeof user.email === 'string') {
            user.email = user.email.trim().toLowerCase();
          }
        },
      },
      indexes: [
        {
          unique: true,
          fields: ['email'],
          name: 'users_email_unique',
          where: { deletedAt: null },
        },
      ],
    },
  );
  return User;
};
