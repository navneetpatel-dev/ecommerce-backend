import { ValidationError } from '@core/errors/ValidationError';

export type CsvRecord = { cells: string[]; line: number };

/** Strict record parsing with physical source positions, including multiline quoted fields. */
export function parseCsvRecords(text: string): CsvRecord[] {
  const source = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const records: CsvRecord[] = [];
  let cells: string[] = [],
    cell = '',
    quoted = false,
    closed = false,
    line = 1,
    start = 1;
  const invalid = (reason: string) => {
    throw new ValidationError(`Invalid CSV at line ${line}: ${reason}`);
  };
  const endCell = () => {
    cells.push(cell.trim());
    cell = '';
    closed = false;
  };
  const endRecord = () => {
    endCell();
    if (cells.some((value) => value !== '')) records.push({ cells, line: start });
    cells = [];
  };
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (quoted) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          quoted = false;
          closed = true;
        }
      } else cell += ch;
      if (ch === '\n') line++;
    } else if (ch === ',') endCell();
    else if (ch === '\n') {
      endRecord();
      line++;
      start = line;
    } else if (closed) {
      if (ch.trim()) invalid('unexpected text after a closing quote.');
    } else if (ch === '"' && cell.trim() === '') {
      quoted = true;
      cell = '';
    } else cell += ch;
  }
  if (quoted) invalid('a quoted field was not closed.');
  if (cell !== '' || cells.length || closed) endRecord();
  return records;
}

/** Existing callers retain the array-of-cells contract. */
export const parseCsv = (text: string): string[][] => parseCsvRecords(text).map((record) => record.cells);
