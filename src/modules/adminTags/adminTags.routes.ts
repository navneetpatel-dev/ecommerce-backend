import { Router } from 'express';
import { authenticate } from '@middleware/auth.middleware';
import { authorize } from '@middleware/rbac.middleware';
import { validate } from '@middleware/validate.middleware';
import { PERMISSIONS } from '@core/permissions/permissionKeys';
import { EntityParamsSchema } from '@modules/adminNotes/adminEntity';
import { ReplaceTagsSchema, TagSuggestionsQuerySchema } from './adminTags.dto';
import * as controller from './adminTags.controller';

const router = Router();
// Anyone who manages users or vendors gets in; the service then requires the permission for the kind of record.
const guard = [authenticate, authorize(PERMISSIONS.USER_MANAGE, PERMISSIONS.VENDOR_MANAGE)];

router.get('/suggestions', ...guard, validate(TagSuggestionsQuerySchema, 'query'), controller.tagSuggestions);
router.get('/:entityType/:entityId', ...guard, validate(EntityParamsSchema, 'params'), controller.listTags);
router.put('/:entityType/:entityId', ...guard, validate(EntityParamsSchema, 'params'), validate(ReplaceTagsSchema), controller.replaceTags);

export default router;
