'use strict';

/** Lets the per-vendor and per-user activity timelines read the audit log without scanning it. */

const indexes = [
  ['audit_logs_entity_time_idx', 'ON audit_logs ("entityType", "entityId", "createdAt" DESC) WHERE "deletedAt" IS NULL'],
  ['audit_logs_meta_vendor_idx', `ON audit_logs ((metadata->>'vendorId'), "createdAt" DESC) WHERE "deletedAt" IS NULL`],
  ['audit_logs_meta_user_idx', `ON audit_logs ((metadata->>'userId'), "createdAt" DESC) WHERE "deletedAt" IS NULL`],
];

module.exports = {
  async up(queryInterface) {
    for (const [name, definition] of indexes) {
      await queryInterface.sequelize.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name} ${definition}`);
    }
  },
  async down(queryInterface) {
    for (const [name] of indexes) {
      await queryInterface.sequelize.query(`DROP INDEX CONCURRENTLY IF EXISTS ${name}`);
    }
  },
};
