'use strict';
module.exports = {
  async up(q) {
    const [duplicates] = await q.sequelize.query(
      `SELECT COUNT(*) AS count FROM (SELECT config->>'welcomeForUserId' FROM coupons WHERE config ? 'welcomeForUserId' GROUP BY config->>'welcomeForUserId' HAVING COUNT(*)>1) rows`,
    );
    if (Number(duplicates[0].count))
      throw new Error('Historical duplicate welcome benefits require reviewed repair before lifetime uniqueness can be enabled');
    const [existing] = await q.sequelize.query(
      `SELECT i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relname='coupons_one_lifetime_welcome_per_user' AND n.nspname=current_schema()`,
    );
    if (existing.length && !existing[0].indisvalid)
      await q.sequelize.query('DROP INDEX CONCURRENTLY coupons_one_lifetime_welcome_per_user');
    await q.sequelize.query(
      `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS coupons_one_lifetime_welcome_per_user ON coupons ((config->>'welcomeForUserId')) WHERE config ? 'welcomeForUserId'`,
    );
    const [valid] = await q.sequelize.query(
      `SELECT i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid WHERE c.relname='coupons_one_lifetime_welcome_per_user'`,
    );
    if (!valid[0]?.indisvalid) throw new Error('Lifetime welcome index is invalid; retaining the existing guard');
    await q.sequelize.query('DROP INDEX CONCURRENTLY IF EXISTS coupons_one_welcome_per_user');
  },
  async down() {
    throw new Error('Retain lifetime welcome history and uniqueness; use reviewed forward repair');
  },
};
