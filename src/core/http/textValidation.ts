import { z } from 'zod';

interface TextFieldOptions {
  min?: number;
  max: number;
  requiredMessage?: string;
}

/** Trimmed required text field with uniform min/max character length messages. */
export function textField(label: string, { min = 1, max, requiredMessage }: TextFieldOptions) {
  let schema = z.string().trim();
  if (min === 1) {
    schema = schema.min(1, requiredMessage ?? `${label} is required`);
  } else if (min > 1) {
    schema = schema.min(min, `${label} must be at least ${min} characters`);
  }
  return schema.max(max, `${label} must be at most ${max} characters`);
}

/** Trimmed optional text field with a max character length message. */
export function optionalTextField(label: string, max: number) {
  return z.string().trim().max(max, `${label} must be at most ${max} characters`).optional();
}

/** Trimmed optional search query parameter with a max character length message. */
export function searchField(max = 120) {
  return z.string().trim().max(max, `Search query must be at most ${max} characters`).optional();
}

/** Trimmed URL field with max length and human-readable validation messages. */
export function urlField(label = 'URL', max = 2048) {
  return z
    .string()
    .trim()
    .max(max, `${label} must be at most ${max} characters`)
    .url(`Enter a valid ${label.toLowerCase()}`);
}

/** Trimmed email field with max 255 characters and human-readable messages. */
export function emailField(label = 'Email address') {
  return z
    .string()
    .trim()
    .max(255, `${label} must be at most 255 characters`)
    .email(`Enter a valid ${label.toLowerCase()}`);
}

/** UUID field with a human-readable validation message. */
export function uuidField(label = 'ID') {
  return z.string().uuid(`Enter a valid ${label}`);
}
