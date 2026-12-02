'use strict';
module.exports = {
  async up(q, S) {
    await q.createTable('product_import_sessions', {
      id: { type: S.UUID, primaryKey: true, allowNull: false },
      actorId: { type: S.UUID, allowNull: false, references: { model: 'users', key: 'id' } },
      vendorId: { type: S.UUID, allowNull: false, references: { model: 'vendors', key: 'id' } },
      status: { type: S.STRING(24), allowNull: false },
      data: { type: S.JSONB, allowNull: false },
      createdAt: { type: S.DATE, allowNull: false },
      updatedAt: { type: S.DATE, allowNull: false },
    });
    await q.addIndex('product_import_sessions', ['actorId', 'createdAt']);
    await q.addIndex('product_import_sessions', ['status', 'updatedAt']);
  },
  async down(q) {
    await q.dropTable('product_import_sessions');
  },
};
