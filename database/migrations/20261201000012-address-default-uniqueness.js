'use strict';
module.exports = {
  async up(q) {
    const [rows] = await q.sequelize.query(
      'SELECT COUNT(*) AS count FROM (SELECT "userId" FROM addresses WHERE "deletedAt" IS NULL AND "isDefault" = true GROUP BY "userId" HAVING COUNT(*) > 1) duplicates',
    );
    if (Number(rows[0].count)) throw new Error('Multiple default addresses require reviewed repair before this migration');
    await q.sequelize.query(
      'CREATE UNIQUE INDEX CONCURRENTLY addresses_one_active_default ON addresses ("userId") WHERE "deletedAt" IS NULL AND "isDefault" = true',
    );
  },
  async down(q) {
    await q.sequelize.query('DROP INDEX IF EXISTS addresses_one_active_default');
  },
};
