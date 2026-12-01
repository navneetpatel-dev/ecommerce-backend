'use strict';
module.exports = {
  async up(q, S) {
    await q.createTable('admin_creation_operations', {
      key: { type: S.UUID, allowNull: false, primaryKey: true },
      actorId: { type: S.UUID, allowNull: false, primaryKey: true, references: { model: 'users', key: 'id' } },
      kind: { type: S.STRING(16), allowNull: false, primaryKey: true },
      requestHash: { type: S.STRING(64), allowNull: false },
      resourceId: { type: S.UUID, allowNull: true },
      outcome: { type: S.STRING(16), allowNull: true },
      createdAt: { type: S.DATE, allowNull: false, defaultValue: S.fn('NOW') },
      expiresAt: { type: S.DATE, allowNull: false },
    });
  },
  async down() {
    throw new Error('Creation receipts are required for recovery; use a reviewed retention/forward repair procedure');
  },
};
