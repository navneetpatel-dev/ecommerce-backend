'use strict';

/**
 * One SENT email per recipient, not per reference. The old index was unique on
 * (type, referenceId), but restock, price-drop and reviewer alerts give every recipient the
 * same reference: only the first row could be marked SENT, and the recovery sweep mailed
 * everyone else again.
 *
 * Rows already stuck that way are closed as SENT: a send started (sendingAt), no outcome could
 * be recorded, and another recipient's row holds the (type, referenceId) slot. Left alone they
 * would be mailed once more, or shown as "never delivered" although they were.
 * Safe to run again.
 */
const OLD_INDEX = 'notification_logs_type_reference_id';
const USER_INDEX = 'notification_logs_sent_per_user';
const ADDRESS_INDEX = 'notification_logs_sent_per_address';

module.exports = {
  async up(queryInterface) {
    await queryInterface.sequelize.transaction(async (transaction) => {
      const q = (sql) => queryInterface.sequelize.query(sql, { transaction });

      await q(`DROP INDEX IF EXISTS ${OLD_INDEX}`);

      await q(`
        UPDATE notification_logs stuck
        SET status = 'SENT', "sentAt" = stuck."sendingAt", "sendingAt" = NULL, error = NULL, "errorCategory" = NULL, "updatedAt" = NOW()
        WHERE stuck."deletedAt" IS NULL
          AND stuck."sendingAt" IS NOT NULL
          AND (stuck.status = 'PENDING' OR (stuck.status = 'FAILED' AND stuck.error = 'Expired before it could be delivered'))
          AND EXISTS (
            SELECT 1 FROM notification_logs other
            WHERE other.status = 'SENT' AND other.type = stuck.type AND other."referenceId" = stuck."referenceId" AND other.id <> stuck.id
          )
          AND NOT EXISTS (
            SELECT 1 FROM notification_logs mine
            WHERE mine.status = 'SENT' AND mine."deletedAt" IS NULL AND mine.type = stuck.type
              AND mine."referenceType" = stuck."referenceType" AND mine."referenceId" = stuck."referenceId"
              AND mine."userId" IS NOT DISTINCT FROM stuck."userId" AND mine."recipientEmail" IS NOT DISTINCT FROM stuck."recipientEmail"
          )
          AND NOT EXISTS (
            SELECT 1 FROM notification_logs newer
            WHERE newer.id <> stuck.id AND newer."deletedAt" IS NULL AND newer."sendingAt" IS NOT NULL
              AND (newer.status = 'PENDING' OR (newer.status = 'FAILED' AND newer.error = 'Expired before it could be delivered'))
              AND newer.type = stuck.type AND newer."referenceType" = stuck."referenceType" AND newer."referenceId" = stuck."referenceId"
              AND newer."userId" IS NOT DISTINCT FROM stuck."userId" AND newer."recipientEmail" IS NOT DISTINCT FROM stuck."recipientEmail"
              AND (newer."createdAt", newer.id) > (stuck."createdAt", stuck.id)
          )`);

      await q(`
        CREATE UNIQUE INDEX IF NOT EXISTS ${USER_INDEX}
        ON notification_logs ("userId", type, "referenceType", "referenceId")
        WHERE status = 'SENT' AND "userId" IS NOT NULL AND "deletedAt" IS NULL`);
      await q(`
        CREATE UNIQUE INDEX IF NOT EXISTS ${ADDRESS_INDEX}
        ON notification_logs ("recipientEmail", type, "referenceType", "referenceId")
        WHERE status = 'SENT' AND "userId" IS NULL AND "deletedAt" IS NULL`);
    });
  },

  // The old index is not restored: rows written since would break it, and it was the fault.
  async down(queryInterface) {
    await queryInterface.sequelize.query(`DROP INDEX IF EXISTS ${USER_INDEX}`);
    await queryInterface.sequelize.query(`DROP INDEX IF EXISTS ${ADDRESS_INDEX}`);
  },
};
