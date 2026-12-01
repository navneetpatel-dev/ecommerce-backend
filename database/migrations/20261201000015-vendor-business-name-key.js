'use strict';
const { createHash } = require('node:crypto');
const key = (name) => createHash('sha256').update(name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()).digest('hex');
module.exports = {
  businessNameKey: key,
  async up(q, S) {
    await q.sequelize.transaction(async (transaction) => {
      await q.sequelize.query("SET LOCAL lock_timeout='10s'", { transaction });
      await q.addColumn('vendors', 'businessNameKey', { type: S.STRING(64), allowNull: true }, { transaction });
      await q.addIndex('vendors', ['businessNameKey'], { unique: true, name: 'vendors_business_name_key_unique', transaction });
      let cursor = null;
      const started = Date.now();
      while (true) {
        if (Date.now() - started > 15 * 60 * 1000)
          throw new Error('Vendor name backfill exceeded its maintenance window; transaction rolled back');
        const [rows] = await q.sequelize.query(
          `SELECT id,"businessName" FROM vendors ${cursor ? 'WHERE id > :cursor' : ''} ORDER BY id LIMIT 500`,
          { replacements: { cursor }, transaction },
        );
        if (!rows.length) break;
        const replacements = {};
        const values = rows.map((row, index) => {
          replacements['id' + index] = row.id;
          replacements['key' + index] = key(row.businessName);
          return `(:id${index}::uuid,:key${index})`;
        });
        try {
          await q.sequelize.query(
            `UPDATE vendors AS v SET "businessNameKey"=source.key FROM (VALUES ${values.join(',')}) AS source(id,key) WHERE v.id=source.id`,
            { replacements, transaction },
          );
        } catch (error) {
          if (error.original?.code === '23505')
            throw new Error('Duplicate normalized vendor names require reviewed repair before migration');
          throw error;
        }
        cursor = rows[rows.length - 1].id;
      }
      await q.changeColumn('vendors', 'businessNameKey', { type: S.STRING(64), allowNull: false }, { transaction });
    });
  },
  async down() {
    throw new Error('Business name reservation requires reviewed forward repair; existing URLs must be preserved');
  },
};
