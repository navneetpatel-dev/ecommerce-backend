/**
 * What an admin action changed, as `{ before, after }` holding only the fields that differ, so the
 * activity log can show "status: ACTIVE → BLOCKED" without storing whole records.
 */
export function changesOf(before: Record<string, unknown>, after: Record<string, unknown>, keys: readonly string[]): { before: Record<string, unknown>; after: Record<string, unknown> } {
  const from: Record<string, unknown> = {};
  const to: Record<string, unknown> = {};
  for (const key of keys) {
    const was = before[key] ?? null;
    const now = after[key] ?? null;
    const same = was instanceof Date && now instanceof Date ? was.getTime() === now.getTime() : JSON.stringify(was) === JSON.stringify(now);
    if (same) continue;
    from[key] = was;
    to[key] = now;
  }
  return { before: from, after: to };
}
