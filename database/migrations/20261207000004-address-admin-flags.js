'use strict';

/** Super Admin address checks: an address can be marked verified, or blacklisted so it can no longer be delivered to. */

const COLUMNS = (types) => ({
  verifiedAt: { type: types.DATE, allowNull: true },
  verifiedBy: { type: types.UUID, allowNull: true },
  blacklistedAt: { type: types.DATE, allowNull: true },
  blacklistedReason: { type: types.TEXT, allowNull: true },
  blacklistedBy: { type: types.UUID, allowNull: true },
});

module.exports = {
  async up(queryInterface, Sequelize) {
    const existing = await queryInterface.describeTable('addresses');
    for (const [name, definition] of Object.entries(COLUMNS(Sequelize))) {
      if (!existing[name]) await queryInterface.addColumn('addresses', name, definition);
    }
  },

  async down(queryInterface, Sequelize) {
    const existing = await queryInterface.describeTable('addresses');
    for (const name of Object.keys(COLUMNS(Sequelize))) {
      if (existing[name]) await queryInterface.removeColumn('addresses', name);
    }
  },
};
