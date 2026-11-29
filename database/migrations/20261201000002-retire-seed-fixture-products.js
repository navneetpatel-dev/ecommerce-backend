'use strict';

/**
 * Shoppers no longer have products hidden for being named "Seed …" (seed drills and seed oil
 * are real listings). The rule only ever covered five test products an old, since-removed
 * seeder published; databases that ran it get those archived instead.
 * Safe to run again.
 */
const SLUGS = [
  'seed-steel-frying-pan',
  'seed-iron-frying-pan',
  'seed-nonstick-frying-pan',
  'seed-stock-pot-basic',
  'seed-archived-category-pan',
];

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query(
      `UPDATE products SET status = 'ARCHIVED', "updatedAt" = NOW()
       WHERE slug IN (:slugs) AND 'seed' = ANY(tags) AND status <> 'ARCHIVED' AND "deletedAt" IS NULL`,
      { replacements: { slugs: SLUGS } },
    );
  },

  // They were never meant to be sold, so they stay archived.
  async down() {},
};
