import { Router } from 'express';
import { validate } from '@middleware/validate.middleware';
import { AutocompleteQuerySchema } from './search.dto';
import * as searchController from './search.controller';

const router = Router();

// The controller validates: a validating middleware would drop the category filters in the query.
router.get('/', searchController.searchProducts);
router.get(
  '/autocomplete',
  validate(AutocompleteQuerySchema, 'query'),
  searchController.autocomplete,
);

export default router;
