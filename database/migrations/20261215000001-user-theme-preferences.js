'use strict';

module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.createTable('user_theme_preferences', {
      userId: {
        type: Sequelize.UUID,
        primaryKey: true,
        references: { model: 'users', key: 'id' },
        onDelete: 'CASCADE',
      },
      colorMode: { type: Sequelize.STRING(6), allowNull: false },
      accent: { type: Sequelize.STRING(7), allowNull: false },
    });
  },

  async down(queryInterface) {
    await queryInterface.dropTable('user_theme_preferences');
  },
};
