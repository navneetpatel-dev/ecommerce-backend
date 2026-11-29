'use strict';

/**
 * A SKU is a seller's own code: it is unique within a seller, not across the marketplace (where
 * refusing one told a seller what others use). product_variants.vendorId copies the product's
 * seller so the database can enforce that.
 * Safe to run again.
 */
const NO_SELLER = `'00000000-0000-0000-0000-000000000000'::uuid`;

module.exports = {
  async up(queryInterface, Sequelize) {
    const columns = await queryInterface.describeTable('product_variants');
    await queryInterface.sequelize.transaction(async (transaction) => {
      const q = (sql) => queryInterface.sequelize.query(sql, { transaction });
      if (!columns.vendorId) {
        await queryInterface.addColumn('product_variants', 'vendorId', { type: Sequelize.UUID, allowNull: true }, { transaction });
      }
      await q(`
        UPDATE product_variants pv SET "vendorId" = p."vendorId"
        FROM products p WHERE p.id = pv."productId" AND pv."vendorId" IS DISTINCT FROM p."vendorId"`);
      await q('DROP INDEX IF EXISTS product_variants_sku_live');
      await q(`
        CREATE UNIQUE INDEX IF NOT EXISTS product_variants_seller_sku_live
        ON product_variants (COALESCE("vendorId", ${NO_SELLER}), sku) WHERE "deletedAt" IS NULL`);
    });
  },

  // The marketplace-wide rule returns only if no two sellers have used the same SKU since.
  async down(queryInterface) {
    await queryInterface.sequelize.query('DROP INDEX IF EXISTS product_variants_seller_sku_live');
    await queryInterface.sequelize.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM product_variants WHERE "deletedAt" IS NULL GROUP BY sku HAVING count(*) > 1) THEN
          CREATE UNIQUE INDEX product_variants_sku_live ON product_variants (sku) WHERE "deletedAt" IS NULL;
        END IF;
      END $$`);
    await queryInterface.removeColumn('product_variants', 'vendorId');
  },
};
