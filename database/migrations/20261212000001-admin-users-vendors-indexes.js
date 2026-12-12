'use strict';

/**
 * Lets the Super Admin's Users and Vendors pages read what they need without scanning whole tables:
 * the customer list newest first and its search, a store's owner and KYC documents, the Pending review queue,
 * and the "last invite" line on a user's page (notification_logs only had indexes for sent mail).
 */

const indexes = [
  // Users list and its CSV export: newest first (the export reads by position after the last row sent).
  ['users_live_created_idx', 'ON users ("createdAt" DESC, id DESC) WHERE "deletedAt" IS NULL'],
  // Users search is a contains-match on name, email or phone: trigram indexes answer it, joined by a bitmap OR.
  ['users_name_trgm_idx', 'ON users USING gin (name gin_trgm_ops)'],
  ['users_email_trgm_idx', 'ON users USING gin (email gin_trgm_ops)'],
  ['users_phone_trgm_idx', 'ON users USING gin (phone gin_trgm_ops)'],
  // A store's people (owner on the store page, sign-outs, delete, anonymize).
  ['users_vendor_idx', 'ON users ("vendorId") WHERE "vendorId" IS NOT NULL'],
  // Vendors list and export newest first, and the Pending review queue (status filter).
  ['vendors_live_created_idx', 'ON vendors ("createdAt" DESC, id DESC) WHERE "deletedAt" IS NULL'],
  ['vendors_status_created_idx', 'ON vendors (status, "createdAt" DESC) WHERE "deletedAt" IS NULL'],
  // KYC checklist, the list's "KYC complete", and delete/anonymize.
  ['vendor_documents_vendor_idx', 'ON vendor_documents ("vendorId") WHERE "deletedAt" IS NULL'],
  // The newest invite or verification email to one user.
  ['notification_logs_user_created_idx', 'ON notification_logs ("userId", "createdAt" DESC) WHERE "userId" IS NOT NULL'],
];

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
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
