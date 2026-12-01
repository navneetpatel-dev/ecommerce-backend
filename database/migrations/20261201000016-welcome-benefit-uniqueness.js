'use strict';
module.exports = {
  async up(q) {
    const [rows] = await q.sequelize.query(
      `SELECT COUNT(*) AS count FROM (SELECT config->>'welcomeForUserId' FROM coupons WHERE "deletedAt" IS NULL AND config ? 'welcomeForUserId' GROUP BY config->>'welcomeForUserId' HAVING COUNT(*)>1) duplicates`,
    );
    if (Number(rows[0].count)) throw new Error('Duplicate welcome benefits require reviewed repair before migration');
    await q.sequelize.query(
      `CREATE UNIQUE INDEX CONCURRENTLY coupons_one_welcome_per_user ON coupons ((config->>'welcomeForUserId')) WHERE "deletedAt" IS NULL AND config ? 'welcomeForUserId'`,
    );
  },
  async down(q) {
    await q.sequelize.query('DROP INDEX IF EXISTS coupons_one_welcome_per_user');
  },
};
