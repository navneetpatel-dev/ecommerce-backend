import { isReservedFilterName } from './attributeFilterKey';

/** Each repeated query value is one choice, including any commas in its label. */
export function readAttributeFilters(query: Record<string, unknown>): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(query).flatMap(([key, raw]) => {
      if (isReservedFilterName(key)) return [];
      const values = (Array.isArray(raw) ? raw : [raw])
        .filter((value): value is string => typeof value === 'string')
        .map((value) => value.trim())
        .filter(Boolean);
      return values.length ? [[key, [...new Set(values)]]] : [];
    }),
  );
}
