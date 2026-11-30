'use strict';

/** Tracks whether a gift card was purchased via Razorpay or issued complimentary by an admin. */
module.exports = {
  async up(queryInterface, Sequelize) {
    const table = await queryInterface.describeTable('gift_cards');

    if (!table.issuanceSource) {
      await queryInterface.addColumn('gift_cards', 'issuanceSource', {
        type: Sequelize.ENUM('PURCHASED', 'ADMIN_ISSUED'),
        allowNull: false,
        defaultValue: 'PURCHASED',
      });
    }
    if (!table.issueReason) {
      await queryInterface.addColumn('gift_cards', 'issueReason', {
        type: Sequelize.STRING(500),
        allowNull: true,
      });
    }
  },

  async down(queryInterface) {
    const table = await queryInterface.describeTable('gift_cards');
    if (table.issueReason) await queryInterface.removeColumn('gift_cards', 'issueReason');
    if (table.issuanceSource) {
      await queryInterface.removeColumn('gift_cards', 'issuanceSource');
      await queryInterface.sequelize.query('DROP TYPE IF EXISTS "enum_gift_cards_issuanceSource";');
    }
  },
};
