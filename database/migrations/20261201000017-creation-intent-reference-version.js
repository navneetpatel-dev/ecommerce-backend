'use strict';
module.exports = {
  async up(q) {
    const [existing] = await q.sequelize.query(
      `SELECT i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relname='notification_creation_intent_v2_unique' AND n.nspname=current_schema()`,
    );
    if (existing.length && !existing[0].indisvalid)
      await q.sequelize.query('DROP INDEX CONCURRENTLY notification_creation_intent_v2_unique');
    // Versions deduplicate mail intents; referenceId remains a real User/Vendor UUID.
    await q.sequelize.query(
      `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS notification_creation_intent_v2_unique ON notification_logs ("userId",type,"referenceType","referenceId",((payload->'creationIntent'->>'version'))) WHERE payload ? 'creationIntent'`,
    );
    const [valid] = await q.sequelize.query(
      `SELECT i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relname='notification_creation_intent_v2_unique' AND n.nspname=current_schema()`,
    );
    if (!valid[0]?.indisvalid) throw new Error('Versioned notification index is not valid; retaining the existing uniqueness guard');
    await q.sequelize.query('DROP INDEX CONCURRENTLY IF EXISTS notification_creation_intent_unique');
  },
  async down() {
    throw new Error('Retain the versioned intent index; use forward repair to preserve resend safety');
  },
};
