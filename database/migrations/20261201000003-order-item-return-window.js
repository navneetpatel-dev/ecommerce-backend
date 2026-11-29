'use strict';

/**
 * order_items.returnWindowDays: the return window the item was sold with (0: no returns), so
 * moving the product or editing a category never changes a sold item.
 *
 * Older lines are filled once from today's rules: the line's category (checkout had not been
 * recording it, so missing ones take the product's), walking up to the first parent with a
 * window of its own, else the platform default.
 * Safe to run again.
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    const columns = await queryInterface.describeTable('order_items');
    await queryInterface.sequelize.transaction(async (transaction) => {
      if (!columns.returnWindowDays) {
        await queryInterface.addColumn('order_items', 'returnWindowDays', { type: Sequelize.INTEGER, allowNull: true }, { transaction });
      }
      const q = (sql) => queryInterface.sequelize.query(sql, { transaction });
      await q(`
        UPDATE order_items oi SET "categoryId" = p."categoryId"
        FROM product_variants pv INNER JOIN products p ON p.id = pv."productId"
        WHERE pv.id = oi."variantId" AND oi."categoryId" IS NULL`);
      await q(`
        WITH RECURSIVE lineage AS (
          SELECT id AS origin, "parentId", "returnWindowDays" AS days, 0 AS depth FROM categories
          UNION ALL
          SELECT l.origin, parent."parentId", parent."returnWindowDays", l.depth + 1
          FROM lineage l INNER JOIN categories parent ON parent.id = l."parentId"
          WHERE l.days IS NULL AND l.depth < 20
        ),
        own AS (
          SELECT DISTINCT ON (origin) origin, days FROM lineage WHERE days IS NOT NULL ORDER BY origin, depth
        ),
        platform AS (
          SELECT COALESCE(
            (SELECT (value->>'defaultReturnWindow')::int FROM platform_settings WHERE key = 'platform' AND "deletedAt" IS NULL),
            7) AS days
        )
        UPDATE order_items oi
        SET "returnWindowDays" = GREATEST(0, COALESCE((SELECT own.days FROM own WHERE own.origin = oi."categoryId"), platform.days))
        FROM platform
        WHERE oi."returnWindowDays" IS NULL`);
    });
  },

  async down(queryInterface) {
    await queryInterface.removeColumn('order_items', 'returnWindowDays');
  },
};
