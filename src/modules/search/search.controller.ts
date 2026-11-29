import { Request, Response } from 'express';
import { asyncHandler } from '@core/http/asyncHandler';
import { ok } from '@core/http/ApiResponse';
import { paginationMetaBag } from '@core/http/pagination';
import { AutocompleteQuerySchema, SearchProductsQuerySchema } from './search.dto';
import { searchService } from './search.service';
import { isReservedFilterName } from '@modules/categories/attributeFilterKey';

export const searchProducts = asyncHandler(async (req: Request, res: Response) => {
  const query = SearchProductsQuerySchema.parse(req.query);
  // Anything beyond the search's own parameters is a category filter, e.g. `colour=Red,Blue`.
  const filters = Object.fromEntries(
    Object.entries(req.query).flatMap(([key, value]) =>
      !isReservedFilterName(key) && typeof value === 'string' && value ? [[key, value.split(',').map((part) => part.trim()).filter(Boolean)]] : []),
  );
  const result = await searchService.searchProducts(query, filters);
  res.json(ok(result.items, paginationMetaBag(result.pagination)));
});

export const autocomplete = asyncHandler(async (req: Request, res: Response) => {
  const { q } = AutocompleteQuerySchema.parse(req.query);
  const results = await searchService.autocomplete(q);
  res.json(ok(results));
});
