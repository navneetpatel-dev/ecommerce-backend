'use strict';
module.exports = {
  async up(q) {
    await q.sequelize.query(
      `CREATE UNIQUE INDEX CONCURRENTLY notification_creation_intent_unique ON notification_logs ("userId",type,"referenceType","referenceId") WHERE payload ? 'creationIntent'`,
    );
  },
  async down(q) {
    await q.sequelize.query('DROP INDEX IF EXISTS notification_creation_intent_unique');
  },
};
