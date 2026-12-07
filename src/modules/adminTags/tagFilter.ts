import { sequelize } from '@database/models';
import type { AdminEntityType } from '@database/models/adminNote.model';

/**
 * A where-clause part for "this user/vendor carries the tag". `alias` is the model's name in the query
 * ("User", "Vendor"). The tag has already been checked by the list's query schema; it is escaped again here.
 */
export function carriesTag(entityType: AdminEntityType, alias: 'User' | 'Vendor', tag: string) {
  return sequelize.literal(
    `EXISTS (SELECT 1 FROM admin_entity_tags AS t WHERE t."entityType" = ${sequelize.escape(entityType)} ` +
      `AND t."entityId" = "${alias}"."id" AND t.tag = ${sequelize.escape(tag)})`,
  );
}
