'use strict';

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable('admin_bulk_message_deliveries', {
      actorId: { type: Sequelize.UUID, allowNull: false, primaryKey: true },
      operationId: { type: Sequelize.UUID, allowNull: false, primaryKey: true },
      entityType: { type: Sequelize.STRING(10), allowNull: false, primaryKey: true },
      entityId: { type: Sequelize.UUID, allowNull: false, primaryKey: true },
      requestHash: { type: Sequelize.STRING(64), allowNull: false },
    });
  },
  async down(queryInterface) {
    await queryInterface.dropTable('admin_bulk_message_deliveries');
  },
};
