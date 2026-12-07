import { z } from 'zod';
import { pageLimitQuerySchema } from '@core/http/pagination';

export const NOTE_MAX_LENGTH = 2000;

const noteBody = z
  .string()
  .trim()
  .min(1, 'Write a note')
  .max(NOTE_MAX_LENGTH, `Note cannot exceed ${NOTE_MAX_LENGTH} characters`);

export const CreateNoteSchema = z.object({ body: noteBody, pinned: z.boolean().optional() }).strict();

export const UpdateNoteSchema = z
  .object({ body: noteBody.optional(), pinned: z.boolean().optional() })
  .strict()
  .refine((value) => value.body !== undefined || value.pinned !== undefined, 'Nothing to change');

export const NoteIdParamsSchema = z.object({ id: z.string().uuid() }).strict();

export const ListNotesQuerySchema = pageLimitQuerySchema.strict();

export type CreateNoteRequest = z.infer<typeof CreateNoteSchema>;
export type UpdateNoteRequest = z.infer<typeof UpdateNoteSchema>;
