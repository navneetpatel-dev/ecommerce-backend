'use strict';

/**
 * products.submittedAt and reviewedAt: when the listing was last sent for approval and when it
 * was last decided. The turnaround report read createdAt and updatedAt instead, which are
 * neither.
 *
 * Older rows take what the audit log recorded. Vendor submissions were never logged, so their
 * submission time stays empty rather than being guessed.
 * Safe to run again.
 */
const DECISIONS = ['PRODUCT_APPROVED', 'PRODUCT_APPROVED_OWN_WORK', 'PRODUCT_REJECTED', 'PRODUCT_AUTO_APPROVED'];

module.exports = {
  async up(queryInterface, Sequelize) {
    const columns = await queryInterface.describeTable('products');
    await queryInterface.sequelize.transaction(async (transaction) => {
      for (const name of ['submittedAt', 'reviewedAt']) {
        if (!columns[name]) await queryInterface.addColumn('products', name, { type: Sequelize.DATE, allowNull: true }, { transaction });
      }
      const q = (sql, replacements) => queryInterface.sequelize.query(sql, { transaction, replacements });
      const latest = (actions) => `
        SELECT "entityId" AS id, MAX("createdAt") AS at FROM audit_logs
        WHERE "entityType" = 'Product' AND "deletedAt" IS NULL AND action IN (${actions}) GROUP BY "entityId"`;

      await q(
        `UPDATE products p SET "submittedAt" = log.at FROM (${latest("'PRODUCT_SUBMITTED_ON_BEHALF', 'PRODUCT_AUTO_APPROVED'")}) log
         WHERE log.id = p.id AND p."submittedAt" IS NULL`,
      );
      // A decision on a listing that is waiting again belongs to an earlier round.
      await q(
        `UPDATE products p SET "reviewedAt" = log.at FROM (${latest(':decisions')}) log
         WHERE log.id = p.id AND p."reviewedAt" IS NULL AND p.status <> 'PENDING_APPROVAL'`,
        { decisions: DECISIONS },
      );
    });
  },

  async down(queryInterface) {
    await queryInterface.removeColumn('products', 'reviewedAt');
    await queryInterface.removeColumn('products', 'submittedAt');
  },
};
