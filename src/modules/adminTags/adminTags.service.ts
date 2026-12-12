import { Op } from 'sequelize';
import { AppError, NotFoundError } from '@core/errors';
import { Vendor } from '@database/models/vendor.model';
import { MAX_TAGS_PER_ENTITY } from './adminTags.dto';
import { AdminEntityTag } from '@database/models/adminEntityTag.model';
import type { AdminEntityType } from '@database/models/adminNote.model';
import { sequelize } from '@database/models';
import { logAudit } from '@modules/audit/audit.service';
import { assertCanManageEntity, assertEntityExists, auditTarget } from '@modules/adminNotes/adminEntity';
import { findWritableUser } from '@modules/userControls/adminTarget';

type Caller = { id: string; roleId?: string; role: { name: string } };

/** Serialize writes on the parent row, including when the entity has no tags yet. */
async function writeTags(
  caller: Caller,
  type: AdminEntityType,
  entityId: string,
  nextTags: (current: string[]) => string[],
): Promise<string[]> {
  await assertCanManageEntity(caller, type);
  return sequelize.transaction(async (transaction) => {
    // One read locks the record and, for a user, refuses a Super Admin.
    const found =
      type === 'USER'
        ? await findWritableUser(entityId, { transaction, lock: true })
        : Boolean(await Vendor.findByPk(entityId, { attributes: ['id'], transaction, lock: transaction.LOCK.UPDATE }));
    if (!found) throw new NotFoundError(type === 'USER' ? 'User' : 'Vendor');
    const current = await AdminEntityTag.findAll({ where: { entityType: type, entityId }, transaction });
    const have = new Set(current.map((row) => row.tag));
    const want = new Set(nextTags([...have]));
    if (want.size > MAX_TAGS_PER_ENTITY) {
      throw new AppError(`At most ${MAX_TAGS_PER_ENTITY} tags`, 422, 'VALIDATION_ERROR');
    }
    const removed = [...have].filter((value) => !want.has(value));
    const added = [...want].filter((value) => !have.has(value));
    if (removed.length) {
      await AdminEntityTag.destroy({ where: { entityType: type, entityId, tag: { [Op.in]: removed } }, transaction });
    }
    if (added.length) {
      await AdminEntityTag.bulkCreate(added.map((tag) => ({ entityType: type, entityId, tag, createdBy: caller.id })), { transaction });
    }
    if (added.length || removed.length) {
      const target = auditTarget(type, entityId);
      await logAudit({
        actorId: caller.id, action: 'ADMIN_TAGS_UPDATED', ...target,
        metadata: { ...target.metadata, added, removed }, transaction,
      });
    }
    return [...want].sort();
  });
}

export const adminTagsService = {
  async list(caller: Caller, type: AdminEntityType, entityId: string): Promise<string[]> {
    await assertCanManageEntity(caller, type);
    await assertEntityExists(type, entityId);
    const rows = await AdminEntityTag.findAll({ where: { entityType: type, entityId }, order: [['tag', 'ASC']] });
    return rows.map((row) => row.tag);
  },

  replace(caller: Caller, type: AdminEntityType, entityId: string, tags: string[]) {
    return writeTags(caller, type, entityId, () => tags);
  },

  change(caller: Caller, type: AdminEntityType, entityId: string, tag: string, add: boolean) {
    return writeTags(caller, type, entityId, (current) =>
      add ? [...current, tag] : current.filter((existing) => existing !== tag),
    );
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
