import { AdminNote, type AdminEntityType } from '@database/models/adminNote.model';
import { User } from '@database/models/user.model';
import { ForbiddenError, NotFoundError } from '@core/errors';
import { ROLES } from '@core/constants/statuses';
import { buildPaginationMeta, paginationOffset } from '@core/http/pagination';
import { logAudit } from '@modules/audit/audit.service';
import { assertCanManageEntity, assertEntityExists,
  assertEntityWritable, auditTarget } from './adminEntity';
import type { CreateNoteRequest, UpdateNoteRequest } from './adminNotes.dto';

type Caller = { id: string; roleId?: string; role: { name: string } };

export type NoteView = {
  id: string;
  entityType: AdminEntityType;
  entityId: string;
  body: string;
  pinned: boolean;
  authorId: string;
  authorName: string | null;
  createdAt: Date;
  updatedAt: Date;
};

function serialize(row: AdminNote): NoteView {
  const note = row as AdminNote & { author?: { name?: string | null } | null };
  return {
    id: note.id,
    entityType: note.entityType,
    entityId: note.entityId,
    body: note.body,
    pinned: note.pinned,
    authorId: note.authorId,
    authorName: note.author?.name ?? null,
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
  };
}

/** Only the writer, or a Super Admin, changes a note. Anyone with the permission can read all of them. */
function assertMayChange(note: AdminNote, caller: Caller) {
  if (note.authorId !== caller.id && caller.role.name !== ROLES.SUPER_ADMIN) {
    throw new ForbiddenError('Only the author can change this note');
  }
}

async function loadNote(id: string): Promise<AdminNote> {
  const note = await AdminNote.findByPk(id);
  if (!note) throw new NotFoundError('Note');
  return note;
}

export const adminNotesService = {
  async list(caller: Caller, type: AdminEntityType, entityId: string, query: { page: number; limit: number }) {
    await assertCanManageEntity(caller, type);
    await assertEntityExists(type, entityId);
    const { rows, count } = await AdminNote.findAndCountAll({
      where: { entityType: type, entityId },
      include: [{ model: User, as: 'author', attributes: ['id', 'name'] }],
      order: [
        ['pinned', 'DESC'],
        ['createdAt', 'DESC'],
        ['id', 'DESC'],
      ],
      limit: query.limit,
      offset: paginationOffset(query.page, query.limit),
    });
    return { notes: rows.map((row) => serialize(row)), pagination: buildPaginationMeta(count, query.page, query.limit) };
  },

  async create(caller: Caller, type: AdminEntityType, entityId: string, input: CreateNoteRequest) {
    await assertCanManageEntity(caller, type);
    await assertEntityExists(type, entityId);
    await assertEntityWritable(type, entityId);
    const note = await AdminNote.create({
      entityType: type,
      entityId,
      body: input.body,
      pinned: input.pinned ?? false,
      authorId: caller.id,
      createdBy: caller.id,
    });
    const target = auditTarget(type, entityId);
    // The note text stays out of the audit log: the log is read more widely than the notes are.
    await logAudit({ actorId: caller.id, action: 'ADMIN_NOTE_ADDED', ...target, metadata: { ...target.metadata, noteId: note.id } });
    return serialize(note);
  },

  async update(caller: Caller, id: string, input: UpdateNoteRequest) {
    const note = await loadNote(id);
    await assertCanManageEntity(caller, note.entityType);
    await assertEntityWritable(note.entityType, note.entityId);
    assertMayChange(note, caller);
    await note.update({ ...input, updatedBy: caller.id });
    const target = auditTarget(note.entityType, note.entityId);
    await logAudit({
      actorId: caller.id,
      action: 'ADMIN_NOTE_UPDATED',
      ...target,
      metadata: { ...target.metadata, noteId: note.id, edited: input.body !== undefined, pinned: input.pinned ?? null },
    });
    return serialize(note);
  },

  async remove(caller: Caller, id: string) {
    const note = await loadNote(id);
    await assertCanManageEntity(caller, note.entityType);
    await assertEntityWritable(note.entityType, note.entityId);
    assertMayChange(note, caller);
    await note.update({ deletedBy: caller.id });
    await note.destroy();
    const target = auditTarget(note.entityType, note.entityId);
    await logAudit({ actorId: caller.id, action: 'ADMIN_NOTE_DELETED', ...target, metadata: { ...target.metadata, noteId: note.id } });
  },
};
