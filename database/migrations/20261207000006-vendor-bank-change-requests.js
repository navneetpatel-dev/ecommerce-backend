'use strict';

/**
 * A store's new payout account waits here until a Super Admin approves it. Until then, payouts keep going to
 * the account already on file.
 */

module.exports = {
  async up(queryInterface, Sequelize) {
    const [rows] = await queryInterface.sequelize.query(`SELECT to_regclass('vendor_bank_change_requests') AS found`);
    if (rows[0] && rows[0].found) return;
    await queryInterface.createTable('vendor_bank_change_requests', {
      id: { type: Sequelize.UUID, defaultValue: Sequelize.UUIDV4, primaryKey: true },
      vendorId: { type: Sequelize.UUID, allowNull: false },
      newBankDetails: { type: Sequelize.JSONB, allowNull: false },
      status: { type: Sequelize.STRING(16), allowNull: false, defaultValue: 'PENDING' },
      requestedBy: { type: Sequelize.UUID, allowNull: true },
      decidedBy: { type: Sequelize.UUID, allowNull: true },
      decidedAt: { type: Sequelize.DATE, allowNull: true },
      decisionNote: { type: Sequelize.TEXT, allowNull: true },
      createdAt: { type: Sequelize.DATE, allowNull: false },
      updatedAt: { type: Sequelize.DATE, allowNull: false },
    });
    await queryInterface.sequelize.query(`CREATE INDEX vendor_bank_change_vendor_idx ON vendor_bank_change_requests ("vendorId", "createdAt" DESC)`);
    // At most one request waits per store.
    await queryInterface.sequelize.query(`CREATE UNIQUE INDEX vendor_bank_change_one_pending_idx ON vendor_bank_change_requests ("vendorId") WHERE status = 'PENDING'`);
  },

  async down(queryInterface) {
    await queryInterface.sequelize.query('DROP TABLE IF EXISTS vendor_bank_change_requests');
  },
};
