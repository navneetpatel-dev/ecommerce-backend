import { Router } from 'express';
import { authenticate } from '@middleware/auth.middleware';
import { authorize } from '@middleware/rbac.middleware';
import { validate } from '@middleware/validate.middleware';
import { PERMISSIONS } from '@core/permissions/permissionKeys';
import { EntityParamsSchema } from './adminEntity';
import { CreateNoteSchema, ListNotesQuerySchema, NoteIdParamsSchema, UpdateNoteSchema } from './adminNotes.dto';
import * as controller from './adminNotes.controller';

const router = Router();
// The route lets in anyone who manages users or vendors; the service then requires the permission for the kind of record.
const guard = [authenticate, authorize(PERMISSIONS.USER_MANAGE, PERMISSIONS.VENDOR_MANAGE)];

// `/note/:id` is a different shape from `/:entityType/:entityId`, so it cannot be mistaken for a record.
router.patch('/note/:id', ...guard, validate(NoteIdParamsSchema, 'params'), validate(UpdateNoteSchema), controller.updateNote);
router.delete('/note/:id', ...guard, validate(NoteIdParamsSchema, 'params'), controller.deleteNote);
router.get('/:entityType/:entityId', ...guard, validate(EntityParamsSchema, 'params'), validate(ListNotesQuerySchema, 'query'), controller.listNotes);
router.post('/:entityType/:entityId', ...guard, validate(EntityParamsSchema, 'params'), validate(CreateNoteSchema), controller.createNote);

export default router;
