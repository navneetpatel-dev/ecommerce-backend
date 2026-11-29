/** The GST slabs in use (percent). Keep in sync with web `shared/constants/tax/gstSlabs.ts`. */
export const GST_SLABS = [0, 0.25, 3, 5, 12, 18, 28] as const;

/** An HSN code, on a tax rule or a product: 4, 6 or 8 digits (the lengths GST invoices use). */
export const HSN_CODE_PATTERN = /^(\d{4}|\d{6}|\d{8})$/;

/** The value as an HSN code, or null when it is not one (text saved before codes were checked). */
export function asHsnCode(value: string | null | undefined): string | null {
  const code = value?.trim() ?? '';
  return HSN_CODE_PATTERN.test(code) ? code : null;
}
