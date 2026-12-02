'use strict';

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn('return_requests', 'codCashRefundPaise', { type: Sequelize.BIGINT });
  },

  async down(queryInterface) {
    await queryInterface.removeColumn('return_requests', 'codCashRefundPaise');
  },
};
