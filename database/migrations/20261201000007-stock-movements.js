'use strict';

/**
 * stock_movements: every change of a variant's stock, with the figures before and after, why,
 * and who. History starts here; earlier changes were never recorded.
 * Safe to run again.
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    const [existing] = await queryInterface.sequelize.query(`SELECT to_regclass('stock_movements') AS name`);
    if (existing[0].name) return;
    await queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.createTable('stock_movements', {
        id: { type: Sequelize.UUID, defaultValue: Sequelize.UUIDV4, primaryKey: true },
        variantId: { type: Sequelize.UUID, allowNull: false, references: { model: 'product_variants', key: 'id' }, onDelete: 'CASCADE' },
        productId: { type: Sequelize.UUID, allowNull: false },
        vendorId: { type: Sequelize.UUID, allowNull: true },
        quantityBefore: { type: Sequelize.INTEGER, allowNull: false },
        quantityAfter: { type: Sequelize.INTEGER, allowNull: false },
        reason: { type: Sequelize.STRING(32), allowNull: false },
        referenceType: { type: Sequelize.STRING(32), allowNull: true },
        referenceId: { type: Sequelize.UUID, allowNull: true },
        actorId: { type: Sequelize.UUID, allowNull: true },
        createdAt: { type: Sequelize.DATE, allowNull: false },
      }, { transaction });
      await queryInterface.addIndex('stock_movements', ['variantId', 'createdAt'], { name: 'stock_movements_variant_idx', transaction });
      await queryInterface.addIndex('stock_movements', ['vendorId', 'createdAt'], { name: 'stock_movements_vendor_idx', transaction });
    });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('stock_movements');
  },
};
