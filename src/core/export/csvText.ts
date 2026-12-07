import { escapeCsvField, neutralizeCsvFormula } from './csvCell';

export type CsvCell = string | number | boolean | Date | null | undefined;

/** Lets Excel read accented and Indian-language text correctly. */
export const CSV_BOM = String.fromCharCode(0xfeff);

const text = (value: CsvCell): string => (value === null || value === undefined ? '' : value instanceof Date ? value.toISOString() : String(value));

/** One CSV line (without its line break), every cell made safe to open in a spreadsheet. */
export function csvLine(cells: CsvCell[]): string {
  return cells.map((cell) => escapeCsvField(neutralizeCsvFormula(text(cell)))).join(',');
}

/** A whole CSV document in memory: for small, bounded files. Big lists use `streamCsv`. */
export function toCsv(headers: string[], rows: CsvCell[][]): string {
  return `${CSV_BOM}${[csvLine(headers), ...rows.map(csvLine)].join('\r\n')}\r\n`;
}
