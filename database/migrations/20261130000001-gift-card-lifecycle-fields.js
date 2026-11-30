'use strict';

/** Lifecycle fields for gift card cancellation refunds and auditability. */
module.exports = {
  async up(queryInterface, Sequelize) {
    const table = await queryInterface.describeTable('gift_cards');

    if (!table.refundStatus) {
      await queryInterface.addColumn('gift_cards', 'refundStatus', {
        type: Sequelize.ENUM('NONE', 'INITIATED', 'SUCCEEDED', 'FAILED'),
        allowNull: false,
        defaultValue: 'NONE',
      });
    }
    if (!table.razorpayRefundId) {
      await queryInterface.addColumn('gift_cards', 'razorpayRefundId', {
        type: Sequelize.STRING(64),
        allowNull: true,
      });
    }
    if (!table.cancelledAt) {
      await queryInterface.addColumn('gift_cards', 'cancelledAt', {
        type: Sequelize.DATE,
        allowNull: true,
      });
    }
    if (!table.cancelReason) {
      await queryInterface.addColumn('gift_cards', 'cancelReason', {
        type: Sequelize.STRING(500),
        allowNull: true,
      });
    }
  },

  async down(queryInterface) {
    const table = await queryInterface.describeTable('gift_cards');
    if (table.cancelReason) await queryInterface.removeColumn('gift_cards', 'cancelReason');
    if (table.cancelledAt) await queryInterface.removeColumn('gift_cards', 'cancelledAt');
    if (table.razorpayRefundId) await queryInterface.removeColumn('gift_cards', 'razorpayRefundId');
    if (table.refundStatus) {
      await queryInterface.removeColumn('gift_cards', 'refundStatus');
      await queryInterface.sequelize.query('DROP TYPE IF EXISTS "enum_gift_cards_refundStatus";');
    }
  },
};
