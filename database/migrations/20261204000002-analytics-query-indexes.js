'use strict';

const indexes = [
  ['orders_analytics_date_live_idx', 'ON orders ("createdAt", id) WHERE "deletedAt" IS NULL'],
  ['sub_orders_analytics_vendor_order_live_idx', 'ON sub_orders ("vendorId", "orderId") WHERE "deletedAt" IS NULL'],
  ['order_items_analytics_part_category_live_idx', 'ON order_items ("subOrderId", "categoryId") WHERE "deletedAt" IS NULL'],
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
