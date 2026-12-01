'use strict';
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      for (const column of ['credentialVersion', 'sessionVersion', 'emailVerificationVersion']) {
        await queryInterface.addColumn('users', column, { type: Sequelize.INTEGER, allowNull: false, defaultValue: 0 }, { transaction });
      }
    });
  },
  async down() {
    throw new Error('Credential version enforcement requires forward repair; removing it would revive revoked credentials.');
  },
};
