/** The first free address: `base`, else `base-2`, `base-3` and so on. */
export async function uniqueSlug(base: string, isTaken: (slug: string) => Promise<boolean>): Promise<string> {
  if (!(await isTaken(base))) return base;
  for (let number = 2; ; number += 1) {
    const candidate = `${base}-${number}`;
    if (!(await isTaken(candidate))) return candidate;
  }
}
