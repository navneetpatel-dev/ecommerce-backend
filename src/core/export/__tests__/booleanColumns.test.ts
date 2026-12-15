import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import ExcelJS from 'exceljs';
import { createExportWriter } from '../writers';
import { pdfCellText } from '../writers/ChunkedPdfWriter';
import type { ExportColumn, ExportFileFormat } from '../exportTypes';

const columns: ExportColumn[] = [
  { key: 'sku', label: 'SKU' },
  { key: 'isLowStock', label: 'Low Stock', format: 'boolean' },
];
const rows = [{ sku: 'A', isLowStock: true }, { sku: 'B', isLowStock: false }];

async function exported(
  format: ExportFileFormat,
  exportRows: Record<string, unknown>[] = rows,
  exportColumns = columns,
): Promise<Buffer> {
  const sink = new PassThrough();
  const chunks: Buffer[] = [];
  sink.on('data', (chunk: Buffer) => chunks.push(chunk));
  const ended = new Promise((resolve) => sink.on('end', resolve));
  const writer = createExportWriter(format, exportColumns, 'stock', sink);
  await writer.writeHeader();
  await writer.writeRows(exportRows);
  await writer.finalize();
  await ended;
  return Buffer.concat(chunks);
}

describe('a yes/no column in an export', () => {
  it('says Yes or No in CSV', async () => {
    assert.equal((await exported('csv')).toString('utf8'), 'SKU,Low Stock\nA,Yes\nB,No\n');
  });

  it('says Yes or No in Excel', async () => {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(await exported('xlsx') as unknown as Parameters<typeof workbook.xlsx.load>[0]);
    const sheet = workbook.worksheets[0]!;
    assert.deepEqual([sheet.getRow(2).getCell(2).value, sheet.getRow(3).getCell(2).value], ['Yes', 'No']);
  });

  it('leaves room for text beyond the header and wraps longer Excel cell values', async () => {
    const sku = 'A-LONG-PRODUCT-CODE-THAT-EXCEEDS-THE-WIDTH-OF-THE-COLUMN';
    const workbook = new ExcelJS.Workbook();
    const buffer = await exported('xlsx', [{ sku, isLowStock: true }]);
    await workbook.xlsx.load(buffer as unknown as Parameters<typeof workbook.xlsx.load>[0]);
    const sheet = workbook.worksheets[0]!;
    assert.ok(sheet.getColumn('A').width! > 24);
    assert.equal(sheet.getCell('A1').alignment.wrapText, true);
    assert.equal(sheet.getCell('A2').alignment.wrapText, true);
    assert.equal(sheet.getCell('A2').value, sku);
  });

  it('says Yes or No in PDF', () => {
    assert.deepEqual([pdfCellText(true, 'boolean'), pdfCellText(false, 'boolean'), pdfCellText(null, 'boolean')], ['Yes', 'No', '--']);
  });
});

describe('report export values', () => {
  const closedAt = new Date('2026-12-14T20:50:59.123Z');

  it('keeps the timestamp, calendar date and units in PDF', () => {
    assert.equal(pdfCellText(closedAt, 'date'), '2026-12-15 02:20:59 IST');
    assert.equal(pdfCellText('2026-12-14', 'date'), '2026-12-14');
    assert.equal(pdfCellText(1250.5, 'currency'), 'Rs 1,250.50');
    assert.equal(pdfCellText(1250.5, 'points'), '1,250.5 pts');
    assert.equal(pdfCellText('  ', 'currency'), '--');
    assert.equal(pdfCellText('00125'), '00125');
  });

  it('keeps native Excel dates and points, and does not turn missing values into zero', async () => {
    const buffer = await exported('xlsx', [{ closedAt, day: '2026-12-14', points: '1250.5', amount: ' ' }], [
      { key: 'closedAt', label: 'Closed At', format: 'date' },
      { key: 'day', label: 'Day', format: 'date' },
      { key: 'points', label: 'Points', format: 'points' },
      { key: 'amount', label: 'Amount', format: 'currency' },
    ]);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer as unknown as Parameters<typeof workbook.xlsx.load>[0]);
    const sheet = workbook.worksheets[0]!;
    assert.deepEqual(sheet.getCell('A2').value, new Date('2026-12-15T02:20:59.123Z'));
    assert.equal(sheet.getCell('A2').numFmt, 'yyyy-mm-dd hh:mm:ss" IST"');
    assert.equal(sheet.getCell('B2').numFmt, 'yyyy-mm-dd');
    assert.equal(sheet.getCell('C2').value, 1250.5);
    assert.equal(sheet.getCell('C2').numFmt, '#,##0.###" pts"');
    assert.equal(sheet.getCell('D2').value, null);
  });
});
