import { Model, DataTypes, Op, Sequelize, InferAttributes, InferCreationAttributes, CreationOptional, NonAttribute } from 'sequelize';
import type { ProductVariant } from './productVariant.model';
import type { ProductImage } from './productImage.model';
import { PRODUCT_STATUS, VENDOR_STATUS, type ProductStatus } from '@core/constants/statuses';
import type { ModelRegistry } from './index';

export class Product extends Model<InferAttributes<Product>, InferCreationAttributes<Product>> {
  declare id: CreationOptional<string>;
  declare vendorId: string | null;
  declare categoryId: string;
  declare name: string;
  declare slug: string;
  declare description: string;
  declare basePrice: number;
  /** basePrice with GST at the category's rate (price band included): what customers see. */
  declare displayPrice: CreationOptional<number | null>;
  /** Every price it sells at is above the MRP once GST is added: hidden from the shop. */
  declare aboveMrp: CreationOptional<boolean>;
  declare compareAtPrice: number | null;
  declare brand: string | null;
  declare specs: CreationOptional<Record<string, string>>;
  declare highlights: CreationOptional<string[]>;
  declare deliveryNote: string | null;
  declare returnNote: string | null;
  declare warrantyMonths: number | null;
  declare warrantyType: string | null;
  declare hsnCode: string | null;
  declare seoTitle: string | null;
  declare seoDescription: string | null;
  declare videoUrl: string | null;
  declare sizeChartUrl: string | null;
  declare codEnabled: boolean | null;
  declare status: ProductStatus;
  declare approvedById: string | null;
  declare rejectionNote: string | null;
  /** When it was last sent for approval, and when that was decided (null while waiting). */
  declare submittedAt: CreationOptional<Date | null>;
  declare reviewedAt: CreationOptional<Date | null>;
  /** Set while the vendor has it paused, including while a change to it is back in review. */
  declare pausedAt: CreationOptional<Date | null>;
  /** Why the platform archived it. */
  declare archiveReason: CreationOptional<string | null>;
  /** Created by the platform on the vendor's behalf (assisted listing). */
  declare listedByPlatform: CreationOptional<boolean>;
  /** How the vendor agreed to a platform submission (recorded when an admin submits on their behalf). */
  declare vendorConsentNote: string | null;
  declare tags: CreationOptional<string[]>;
  declare avgRating: CreationOptional<number>;
  declare createdBy: string | null;
  declare updatedBy: string | null;
  declare deletedBy: string | null;
  declare readonly createdAt: CreationOptional<Date>;
  declare readonly updatedAt: CreationOptional<Date>;
  declare readonly deletedAt: CreationOptional<Date>;

  declare variants?: NonAttribute<ProductVariant[]>;
  declare images?: NonAttribute<ProductImage[]>;

  static associate(models: ModelRegistry) {
    Product.belongsTo(models.Vendor, { as: 'vendor', foreignKey: 'vendorId' });
    Product.belongsTo(models.Category, { foreignKey: 'categoryId' });
    Product.hasMany(models.ProductVariant, { foreignKey: 'productId', as: 'variants' });
    Product.hasMany(models.ProductImage, { foreignKey: 'productId', as: 'images' });
    Product.belongsToMany(models.Category, {
      through: models.ProductCategory,
      as: 'secondaryCategories',
      foreignKey: 'productId',
      otherKey: 'categoryId',
    });

    // Customer-facing catalog rule — define once; every shopper query uses this scope.
    Product.addScope('customerVisible', {
      where: {
        status: PRODUCT_STATUS.LIVE,
        // False while at least one price it sells at is within the MRP.
        aboveMrp: false,
        // A column condition, not raw SQL on "Product": Sequelize qualifies it with
        // whatever alias the query uses (reviews include products as "product").
        categoryId: {
          [Op.in]: Sequelize.literal(`(SELECT id FROM categories WHERE status = 'ACTIVE' AND "deletedAt" IS NULL)`),
        },
      },
      include: [
        {
          model: models.Vendor,
          as: 'vendor',
          required: true,
          // Sellable vendors only: APPROVED with every KYC document verified.
          where: { status: VENDOR_STATUS.APPROVED, kycVerified: true },
          attributes: ['id', 'businessName', 'slug', 'logoUrl', 'performanceScore', 'returnShippingFee', 'codEnabled', 'status', 'kycVerified'],
        },
      ],
    });
  }
}

export const initProductModel = (sequelize: Sequelize) => {
  Product.init(
    {
      id: { type: DataTypes.UUID, defaultValue: DataTypes.UUIDV4, primaryKey: true },
      vendorId: { type: DataTypes.UUID, allowNull: true },
      categoryId: { type: DataTypes.UUID, allowNull: false },
      name: { type: DataTypes.STRING, allowNull: false },
      slug: { type: DataTypes.STRING, unique: true, allowNull: false },
      description: { type: DataTypes.TEXT, allowNull: false },
      basePrice: { type: DataTypes.DECIMAL(10, 2), allowNull: false },
      displayPrice: { type: DataTypes.DECIMAL(10, 2), allowNull: true },
      aboveMrp: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      compareAtPrice: { type: DataTypes.DECIMAL(10, 2), allowNull: true },
      brand: { type: DataTypes.STRING, allowNull: true },
      specs: { type: DataTypes.JSONB, allowNull: false, defaultValue: {} },
      highlights: { type: DataTypes.ARRAY(DataTypes.TEXT), allowNull: false, defaultValue: [] },
      deliveryNote: { type: DataTypes.TEXT, allowNull: true },
      returnNote: { type: DataTypes.TEXT, allowNull: true },
      warrantyMonths: { type: DataTypes.INTEGER, allowNull: true },
      warrantyType: { type: DataTypes.STRING, allowNull: true },
      hsnCode: { type: DataTypes.STRING, allowNull: true },
      seoTitle: { type: DataTypes.STRING, allowNull: true },
      seoDescription: { type: DataTypes.TEXT, allowNull: true },
      videoUrl: { type: DataTypes.TEXT, allowNull: true },
      sizeChartUrl: { type: DataTypes.TEXT, allowNull: true },
      codEnabled: { type: DataTypes.BOOLEAN, allowNull: true },
      status: {
        type: DataTypes.ENUM(...(Object.values(PRODUCT_STATUS) as [string, ...string[]])),
        defaultValue: PRODUCT_STATUS.DRAFT,
      },
      approvedById: { type: DataTypes.UUID, allowNull: true },
      rejectionNote: { type: DataTypes.TEXT, allowNull: true },
      submittedAt: { type: DataTypes.DATE, allowNull: true },
      reviewedAt: { type: DataTypes.DATE, allowNull: true },
      pausedAt: { type: DataTypes.DATE, allowNull: true },
      archiveReason: { type: DataTypes.TEXT, allowNull: true },
      listedByPlatform: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
      vendorConsentNote: { type: DataTypes.TEXT, allowNull: true },
      tags: { type: DataTypes.ARRAY(DataTypes.STRING), defaultValue: [] },
      avgRating: { type: DataTypes.DECIMAL(3, 2), defaultValue: 0 },
      createdBy: { type: DataTypes.UUID, allowNull: true },
      updatedBy: { type: DataTypes.UUID, allowNull: true },
      deletedBy: { type: DataTypes.UUID, allowNull: true },
      createdAt: DataTypes.DATE,
      updatedAt: DataTypes.DATE,
      deletedAt: DataTypes.DATE,
    },
    { sequelize, tableName: 'products', timestamps: true, paranoid: true },
  );
  return Product;
};
