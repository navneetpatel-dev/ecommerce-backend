import { Request, Response } from 'express';
import { asyncHandler } from '@core/http/asyncHandler';
import { ok } from '@core/http/ApiResponse';
import type { AdminEntityType } from '@database/models/adminNote.model';
import { adminTagsService } from './adminTags.service';

const target = (req: Request) => req.params as unknown as { entityType: AdminEntityType; entityId: string };

export const listTags = asyncHandler(async (req: Request, res: Response) => {
  const { entityType, entityId } = target(req);
  res.json(ok(await adminTagsService.list(req.user!, entityType, entityId)));
});

export const replaceTags = asyncHandler(async (req: Request, res: Response) => {
  const { entityType, entityId } = target(req);
  res.json(ok(await adminTagsService.replace(req.user!, entityType, entityId, req.body.tags)));
});

export const tagSuggestions = asyncHandler(async (req: Request, res: Response) => {
  const { entityType, q } = req.query as unknown as { entityType: AdminEntityType; q?: string };
  res.json(ok(await adminTagsService.suggestions(req.user!, entityType, q)));
});
