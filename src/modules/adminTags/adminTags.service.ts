import { Op } from 'sequelize';
import { AdminEntityTag } from '@database/models/adminEntityTag.model';
import type { AdminEntityType } from '@database/models/adminNote.model';
import { sequelize } from '@database/models';
import { logAudit } from '@modules/audit/audit.service';
import { assertCanManageEntity, assertEntityExists, assertEntityWritable, auditTarget } from '@modules/adminNotes/adminEntity';

type Caller = { id: string; roleId?: string; role: { name: string } };

export const adminTagsService = {
  async list(caller: Caller, type: AdminEntityType, entityId: string): Promise<string[]> {
    await assertCanManageEntity(caller, type);
    await assertEntityExists(type, entityId);
    const rows = await AdminEntityTag.findAll({ where: { entityType: type, entityId }, order: [['tag', 'ASC']] });
    return rows.map((row) => row.tag);
  },

  /** Replaces the whole set, so two admins editing at once cannot leave a half-merged list. */
  async replace(caller: Caller, type: AdminEntityType, entityId: string, tags: string[]) {
    await assertCanManageEntity(caller, type);
    await assertEntityExists(type, entityId);
    await assertEntityWritable(type, entityId);
    const { added, removed } = await sequelize.transaction(async (transaction) => {
      const current = await AdminEntityTag.findAll({ where: { entityType: type, entityId }, transaction, lock: transaction.LOCK.UPDATE });
      const have = new Set(current.map((row) => row.tag));
      const want = new Set(tags);
      const gone = [...have].filter((value) => !want.has(value));
      const fresh = [...want].filter((value) => !have.has(value));
      if (gone.length) await AdminEntityTag.destroy({ where: { entityType: type, entityId, tag: { [Op.in]: gone } }, transaction });
      if (fresh.length) {
        await AdminEntityTag.bulkCreate(
          fresh.map((value) => ({ entityType: type, entityId, tag: value, createdBy: caller.id })),
          { transaction },
        );
      }
      return { added: fresh, removed: gone };
    });
    if (added.length || removed.length) {
      const target = auditTarget(type, entityId);
      await logAudit({ actorId: caller.id, action: 'ADMIN_TAGS_UPDATED', ...target, metadata: { ...target.metadata, added, removed } });
    }
    return [...tags].sort();
  },

  /** The tags already in use on this kind of record, for the tag box's suggestions. */
  async suggestions(caller: Caller, type: AdminEntityType, q?: string): Promise<string[]> {
    await assertCanManageEntity(caller, type);
    const rows = await AdminEntityTag.findAll({
      attributes: ['tag', [sequelize.fn('COUNT', sequelize.col('id')), 'uses']],
      where: { entityType: type, ...(q ? { tag: { [Op.like]: `${q.toLowerCase().replace(/[\\%_]/g, '\\$&')}%` } } : {}) },
      group: ['tag'],
      order: [[sequelize.literal('uses'), 'DESC'], ['tag', 'ASC']],
      limit: 20,
      raw: true,
    });
    return rows.map((row) => row.tag);
  },
};
