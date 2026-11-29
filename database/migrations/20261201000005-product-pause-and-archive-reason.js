'use strict';

/**
 * - products.status gains PAUSED: approved, taken off sale by the vendor, who can resume it.
 * - products.pausedAt: kept while a paused listing is back in review, so approval leaves it paused.
 * - products.archiveReason: why the platform archived a listing, shown to its vendor.
 * Safe to run again.
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    // Outside a transaction: a new enum value cannot be used by the one that adds it.
    await queryInterface.sequelize.query(`ALTER TYPE enum_products_status ADD VALUE IF NOT EXISTS 'PAUSED' AFTER 'LIVE'`);
    const columns = await queryInterface.describeTable('products');
    if (!columns.pausedAt) await queryInterface.addColumn('products', 'pausedAt', { type: Sequelize.DATE, allowNull: true });
    if (!columns.archiveReason) await queryInterface.addColumn('products', 'archiveReason', { type: Sequelize.TEXT, allowNull: true });
  },

  // Postgres cannot drop an enum value: it stays, unused. Paused listings become drafts.
  async down(queryInterface) {
    await queryInterface.sequelize.query(`UPDATE products SET status = 'DRAFT' WHERE status = 'PAUSED'`);
    await queryInterface.removeColumn('products', 'archiveReason');
    await queryInterface.removeColumn('products', 'pausedAt');
  },
};
