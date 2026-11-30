'use strict';

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query('ALTER TABLE gift_cards ALTER COLUMN "expiresAt" DROP NOT NULL');
  },

  async down(queryInterface) {
    await queryInterface.sequelize.query('ALTER TABLE gift_cards ALTER COLUMN "expiresAt" SET NOT NULL');
  },
};
