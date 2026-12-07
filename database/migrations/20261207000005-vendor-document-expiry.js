'use strict';

/** KYC documents that lapse (licences, certificates): when each expires, and how far the reminders have got. */

module.exports = {
  async up(queryInterface, Sequelize) {
    const existing = await queryInterface.describeTable('vendor_documents');
    if (!existing.expiresAt) await queryInterface.addColumn('vendor_documents', 'expiresAt', { type: Sequelize.DATEONLY, allowNull: true });
    if (!existing.expiryAlertStage) {
      await queryInterface.addColumn('vendor_documents', 'expiryAlertStage', { type: Sequelize.INTEGER, allowNull: false, defaultValue: 0 });
    }
    // The nightly check looks only at documents that have a date.
    await queryInterface.sequelize.query(
      `CREATE INDEX IF NOT EXISTS vendor_documents_expiry_idx ON vendor_documents ("expiresAt") WHERE "expiresAt" IS NOT NULL AND "deletedAt" IS NULL`,
    );
  },

  async down(queryInterface) {
    await queryInterface.sequelize.query('DROP INDEX IF EXISTS vendor_documents_expiry_idx');
    const existing = await queryInterface.describeTable('vendor_documents');
    if (existing.expiryAlertStage) await queryInterface.removeColumn('vendor_documents', 'expiryAlertStage');
    if (existing.expiresAt) await queryInterface.removeColumn('vendor_documents', 'expiresAt');
  },
};
