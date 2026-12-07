'use strict';

/** Internal admin notes and tags on users and vendors. Never shown to the person they are about. */

async function tableExists(queryInterface, name) {
  const [rows] = await queryInterface.sequelize.query('SELECT to_regclass(:name) AS found', { replacements: { name } });
  return Boolean(rows[0] && rows[0].found);
}

module.exports = {
  async up(queryInterface, Sequelize) {
    const types = Sequelize;
    await queryInterface.sequelize.transaction(async (transaction) => {
      if (!(await tableExists(queryInterface, 'admin_notes'))) {
        await queryInterface.createTable(
          'admin_notes',
          {
            id: { type: types.UUID, defaultValue: types.UUIDV4, primaryKey: true },
            entityType: { type: types.STRING(16), allowNull: false },
            entityId: { type: types.UUID, allowNull: false },
            body: { type: types.TEXT, allowNull: false },
            pinned: { type: types.BOOLEAN, allowNull: false, defaultValue: false },
            authorId: { type: types.UUID, allowNull: false },
            createdBy: { type: types.UUID, allowNull: true },
            updatedBy: { type: types.UUID, allowNull: true },
            deletedBy: { type: types.UUID, allowNull: true },
            createdAt: { type: types.DATE, allowNull: false },
            updatedAt: { type: types.DATE, allowNull: false },
            deletedAt: { type: types.DATE, allowNull: true },
          },
          { transaction },
        );
        await queryInterface.sequelize.query(
          `CREATE INDEX admin_notes_entity_idx ON admin_notes ("entityType", "entityId", "createdAt") WHERE "deletedAt" IS NULL`,
          { transaction },
        );
      }
      if (!(await tableExists(queryInterface, 'admin_entity_tags'))) {
        await queryInterface.createTable(
          'admin_entity_tags',
          {
            id: { type: types.UUID, defaultValue: types.UUIDV4, primaryKey: true },
            entityType: { type: types.STRING(16), allowNull: false },
            entityId: { type: types.UUID, allowNull: false },
            tag: { type: types.STRING(30), allowNull: false },
            createdBy: { type: types.UUID, allowNull: true },
            createdAt: { type: types.DATE, allowNull: false },
            updatedAt: { type: types.DATE, allowNull: false },
          },
          { transaction },
        );
        await queryInterface.sequelize.query(
          `CREATE UNIQUE INDEX admin_entity_tags_unique_idx ON admin_entity_tags ("entityType", "entityId", tag)`,
          { transaction },
        );
        await queryInterface.sequelize.query(
          `CREATE INDEX admin_entity_tags_lookup_idx ON admin_entity_tags (tag, "entityType")`,
          { transaction },
        );
      }
    });
  },

  async down(queryInterface) {
    await queryInterface.sequelize.query('DROP TABLE IF EXISTS admin_entity_tags');
    await queryInterface.sequelize.query('DROP TABLE IF EXISTS admin_notes');
  },
};
