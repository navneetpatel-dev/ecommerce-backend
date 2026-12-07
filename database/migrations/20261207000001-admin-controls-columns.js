'use strict';

/**
 * Super Admin controls on users and vendors: why and until when an account is blocked or suspended,
 * restrict mode (can sign in and look, cannot start anything new), the erasure marker, last sign-in.
 */

const RESTRICT = (types) => ({
  restrictedAt: { type: types.DATE, allowNull: true },
  restrictedReason: { type: types.TEXT, allowNull: true },
  restrictedBy: { type: types.UUID, allowNull: true },
});

const USER_COLUMNS = (types) => ({
  blockedReason: { type: types.TEXT, allowNull: true },
  blockedAt: { type: types.DATE, allowNull: true },
  blockedUntil: { type: types.DATE, allowNull: true },
  blockedBy: { type: types.UUID, allowNull: true },
  lastLoginAt: { type: types.DATE, allowNull: true },
  anonymizedAt: { type: types.DATE, allowNull: true },
  ...RESTRICT(types),
});

const VENDOR_COLUMNS = (types) => ({
  suspendedUntil: { type: types.DATE, allowNull: true },
  anonymizedAt: { type: types.DATE, allowNull: true },
  ...RESTRICT(types),
});

async function addMissing(queryInterface, table, columns) {
  const existing = await queryInterface.describeTable(table);
  for (const [name, definition] of Object.entries(columns)) {
    if (!existing[name]) await queryInterface.addColumn(table, name, definition);
  }
}

async function dropExisting(queryInterface, table, names) {
  const existing = await queryInterface.describeTable(table);
  for (const name of names) {
    if (existing[name]) await queryInterface.removeColumn(table, name);
  }
}

module.exports = {
  async up(queryInterface, Sequelize) {
    await addMissing(queryInterface, 'users', USER_COLUMNS(Sequelize));
    await addMissing(queryInterface, 'vendors', VENDOR_COLUMNS(Sequelize));
    // The expiry jobs look up only the rows that can expire.
    await queryInterface.sequelize.query(
      `CREATE INDEX IF NOT EXISTS users_timed_block_idx ON users ("blockedUntil") WHERE "blockedUntil" IS NOT NULL AND "deletedAt" IS NULL`,
    );
    await queryInterface.sequelize.query(
      `CREATE INDEX IF NOT EXISTS vendors_timed_suspension_idx ON vendors ("suspendedUntil") WHERE "suspendedUntil" IS NOT NULL AND "deletedAt" IS NULL`,
    );
  },

  async down(queryInterface, Sequelize) {
    await queryInterface.sequelize.query('DROP INDEX IF EXISTS vendors_timed_suspension_idx');
    await queryInterface.sequelize.query('DROP INDEX IF EXISTS users_timed_block_idx');
    await dropExisting(queryInterface, 'vendors', Object.keys(VENDOR_COLUMNS(Sequelize)));
    await dropExisting(queryInterface, 'users', Object.keys(USER_COLUMNS(Sequelize)));
  },
};
