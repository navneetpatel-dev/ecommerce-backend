'use strict';

/**
 * return_requests.replacementReservedAt: when an exchange's replacement was taken out of stock to
 * hold it. Exchanges approved before this have none, and are still taken at pickup.
 * Safe to run again.
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    const columns = await queryInterface.describeTable('return_requests');
    if (!columns.replacementReservedAt) {
      await queryInterface.addColumn('return_requests', 'replacementReservedAt', { type: Sequelize.DATE, allowNull: true });
    }
  },

  async down(queryInterface) {
    await queryInterface.removeColumn('return_requests', 'replacementReservedAt');
  },
};
