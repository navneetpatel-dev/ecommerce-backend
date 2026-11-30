/** How a `boolean` column reads in an export: people read these, so words rather than true/false. */
export function yesNo(value: unknown): string {
  return value ? 'Yes' : 'No';
}
