'use strict';

/** Lets the paged tabs of the admin's user and store pages read one owner's rows, newest first, without scanning. */

const indexes = [
  ['refresh_tokens_user_family_idx', 'ON refresh_tokens ("userId", family, "createdAt" DESC) WHERE "deletedAt" IS NULL'],
  ['refresh_tokens_family_idx', 'ON refresh_tokens (family)'],
  ['addresses_user_idx', 'ON addresses ("userId") WHERE "deletedAt" IS NULL'],
  ['orders_user_created_idx', 'ON orders ("userId", "createdAt" DESC) WHERE "deletedAt" IS NULL'],
  ['return_requests_user_created_idx', 'ON return_requests ("userId", "createdAt" DESC) WHERE "deletedAt" IS NULL'],
  ['reviews_user_created_idx', 'ON reviews ("userId", "createdAt" DESC) WHERE "deletedAt" IS NULL'],
  ['product_questions_user_created_idx', 'ON product_questions ("userId", "createdAt" DESC) WHERE "deletedAt" IS NULL'],
  ['support_tickets_customer_created_idx', 'ON support_tickets ("customerId", "createdAt" DESC) WHERE "deletedAt" IS NULL'],
  ['support_tickets_vendor_created_idx', 'ON support_tickets ("relatedVendorId", "createdAt" DESC, id DESC) WHERE "deletedAt" IS NULL'],
  ['payouts_vendor_created_idx', 'ON payouts ("vendorId", "createdAt" DESC) WHERE "deletedAt" IS NULL'],
  ['products_vendor_created_idx', 'ON products ("vendorId", "createdAt" DESC) WHERE "deletedAt" IS NULL'],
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
