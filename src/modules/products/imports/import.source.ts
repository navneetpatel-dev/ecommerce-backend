import ExcelJS from 'exceljs';
import { parseCsvRecords } from '@core/csv/parseCsv';
import { ValidationError } from '@core/errors/ValidationError';
import { BULK_IMPORT_LIMITS } from '@core/constants/product';
import type { ImportSource, SourceRow } from './import.types';

/** Bound the expanded workbook before allowing the XML parser to allocate it. */
function assertWorkbookSize(buffer: Buffer) {
  let total = 0,
    entries = 0;
  for (let i = 0; i + 46 <= buffer.length; i++) {
    if (buffer.readUInt32LE(i) !== 0x02014b50) continue;
    const size = buffer.readUInt32LE(i + 24);
    const flags = buffer.readUInt16LE(i + 8);
    if (flags & 1 || size === 0xffffffff) throw new ValidationError('Encrypted and ZIP64 workbooks are not supported.');
    total += size;
    entries++;
    i += 45 + buffer.readUInt16LE(i + 28) + buffer.readUInt16LE(i + 30) + buffer.readUInt16LE(i + 32);
  }
  if (!entries || entries > 200 || total > 20 * 1024 * 1024) throw new ValidationError('Workbook expands beyond the 20MB limit.');
}
export async function readImportSource(file: Express.Multer.File): Promise<ImportSource> {
  if (!file.size || file.size > BULK_IMPORT_LIMITS.MAX_FILE_BYTES) throw new ValidationError('Choose a CSV or XLSX file up to 2MB.');
  let records: SourceRow[],
    sheet = 'CSV';
  if (/\.csv$/i.test(file.originalname)) {
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(file.buffer);
    } catch {
      throw new ValidationError('Save the CSV using UTF-8 encoding, or use XLSX.');
    }
    records = parseCsvRecords(text).map(({ cells, line }) => ({ cells, line }));
  } else if (/\.xlsx$/i.test(file.originalname)) {
    assertWorkbookSize(file.buffer);
    const workbook = new ExcelJS.Workbook();
    try {
      await workbook.xlsx.load(file.buffer as unknown as Parameters<typeof workbook.xlsx.load>[0]);
    } catch {
      throw new ValidationError('This workbook cannot be read. Save it as a standard XLSX workbook.');
    }
    const sheets = workbook.worksheets.filter((ws) => ws.actualRowCount > 0 && ws.name !== 'Instructions');
    if (sheets.length !== 1) throw new ValidationError('Use one data sheet; place help on a sheet named Instructions.');
    const ws = sheets[0]!;
    sheet = ws.name;
    records = [];
    if (ws.rowCount > 2000 || ws.columnCount > 80) throw new ValidationError('Workbook has too many rows or columns.');
    ws.eachRow((row, line) => {
      const cells = Array.from({ length: ws.columnCount }, (_, index) => {
        const cell = row.getCell(index + 1);
        if (cell.type === ExcelJS.ValueType.Formula || cell.type === ExcelJS.ValueType.Error)
          throw new ValidationError(`Sheet ${sheet}, row ${line}: replace formulas/errors with values.`);
        return cell.text.trim();
      });
      if (cells.some(Boolean)) records.push({ line, cells });
    });
  } else throw new ValidationError('Only CSV and XLSX files are supported.');
  const first = records.shift();
  if (!first || !records.length) throw new ValidationError('Include a header and at least one variant row.');
  const headers = first.cells.map((cell) => cell.trim());
  while (headers.at(-1) === '') headers.pop();
  if (
    !headers.length ||
    headers.length > 80 ||
    headers.some((h) => !h || h.length > 100) ||
    new Set(headers.map((h) => h.toLowerCase())).size !== headers.length
  )
    throw new ValidationError('Column headers must be unique, nonempty names (up to 80 columns).');
  if (records.length > BULK_IMPORT_LIMITS.MAX_ROWS) throw new ValidationError('At most 500 variant rows per import.');
  for (const row of records) {
    if ((sheet === 'CSV' && row.cells.length !== headers.length) || row.cells.slice(headers.length).some(Boolean))
      throw new ValidationError(`Row ${row.line}: column count does not match the header.`);
    row.cells = headers.map((_, i) => row.cells[i] ?? '');
    if (row.cells.some((cell) => cell.length > 20000)) throw new ValidationError(`Row ${row.line}: a cell exceeds 20,000 characters.`);
  }
  return { filename: file.originalname.slice(0, 255), sheet, headers, rows: records };
}
