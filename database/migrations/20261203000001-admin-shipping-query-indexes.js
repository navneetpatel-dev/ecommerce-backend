'use strict';

const indexes = [
  [
    'shipments_admin_rto_queue_idx',
    `ON shipments ("lastFailedAttemptAt" DESC NULLS LAST, id ASC)
      WHERE "deletedAt" IS NULL AND status IN ('RTO_INITIATED', 'RTO_DELIVERED')`,
  ],
  [
    'shipments_admin_redelivery_queue_idx',
    `ON shipments ("updatedAt" ASC, id ASC)
      WHERE "deletedAt" IS NULL AND status IN ('FAILED', 'IN_TRANSIT')
        AND "preferredRedeliverySlot" IS NOT NULL AND "redeliveryConfirmedAt" IS NULL`,
  ],
  [
    'shipping_rates_admin_zone_method_idx',
    `ON shipping_rates ("zoneId", method, "createdAt" DESC, id ASC)
      WHERE "deletedAt" IS NULL`,
  ],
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
