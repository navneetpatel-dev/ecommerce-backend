'use strict';

const table = 'return_requests';
const previousIndex = 'return_requests_order_item_live_unique';
const activeIndex = 'return_requests_order_item_blocking_unique';

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.addColumn(table, 'replacementTrackingNumber', { type: Sequelize.STRING(120) }, { transaction });
      await queryInterface.addColumn(table, 'replacementShippedAt', { type: Sequelize.DATE }, { transaction });
      await queryInterface.addColumn(table, 'pickupFailureCount', {
        type: Sequelize.INTEGER, allowNull: false, defaultValue: 0,
      }, { transaction });
      await queryInterface.addColumn(table, 'pickupFailureReason', { type: Sequelize.TEXT }, { transaction });
      await queryInterface.sequelize.query(
        `CREATE UNIQUE INDEX "${activeIndex}" ON return_requests ("orderItemId")
         WHERE "deletedAt" IS NULL AND NOT ("type" = 'REFUND' AND
           "status" IN ('REFUNDED', 'CLOSED') AND "refundStatus" = 'COMPLETED' AND "receivedAt" IS NOT NULL)`,
        { transaction },
      );
      await queryInterface.removeIndex(table, previousIndex, { transaction });
    });
  },

  async down(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      await queryInterface.sequelize.query(
        `CREATE UNIQUE INDEX "${previousIndex}" ON return_requests ("orderItemId") WHERE "deletedAt" IS NULL`,
        { transaction },
      );
      await queryInterface.removeIndex(table, activeIndex, { transaction });
      for (const column of ['replacementTrackingNumber', 'replacementShippedAt', 'pickupFailureCount', 'pickupFailureReason']) {
        await queryInterface.removeColumn(table, column, { transaction });
      }
    });
  },
};
