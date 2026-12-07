import { Request, Response } from 'express';
import { asyncHandler } from '@core/http/asyncHandler';
import { ok } from '@core/http/ApiResponse';
import type { AdminEntityType } from '@database/models/adminNote.model';
import { adminNotesService } from './adminNotes.service';

const caller = (req: Request) => req.user!;
const target = (req: Request) => req.params as unknown as { entityType: AdminEntityType; entityId: string };

export const listNotes = asyncHandler(async (req: Request, res: Response) => {
  const { page, limit } = req.query as unknown as { page: number; limit: number };
  const { entityType, entityId } = target(req);
  const result = await adminNotesService.list(caller(req), entityType, entityId, { page, limit });
  res.json(ok(result.notes, { pagination: result.pagination }));
});

export const createNote = asyncHandler(async (req: Request, res: Response) => {
  const { entityType, entityId } = target(req);
  res.status(201).json(ok(await adminNotesService.create(caller(req), entityType, entityId, req.body)));
});

export const updateNote = asyncHandler(async (req: Request, res: Response) => {
  res.json(ok(await adminNotesService.update(caller(req), req.params.id!, req.body)));
});

export const deleteNote = asyncHandler(async (req: Request, res: Response) => {
  await adminNotesService.remove(caller(req), req.params.id!);
  res.json(ok({ deleted: true }));
});
