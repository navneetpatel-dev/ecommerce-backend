import type { ZodError } from 'zod';
/** Add nested paths without changing the flat field map consumed by older clients. */
export function zodValidationDetails(error: ZodError) {
  const pathErrors: Record<string, string[]> = {};
  for (const issue of error.issues) {
    if (!issue.path.length) continue;
    const path = issue.path.map(String).join('.');
    (pathErrors[path] ??= []).push(issue.message);
  }
  return { ...error.flatten(), pathErrors };
}
