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

async function exported(format: ExportFileFormat): Promise<Buffer> {
  const sink = new PassThrough();
  const chunks: Buffer[] = [];
  sink.on('data', (chunk: Buffer) => chunks.push(chunk));
  const ended = new Promise((resolve) => sink.on('end', resolve));
  const writer = createExportWriter(format, columns, 'stock', sink);
  await writer.writeHeader();
  await writer.writeRows(rows);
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

  it('says Yes or No in PDF, and leaves other cells as they were', () => {
    assert.deepEqual([pdfCellText(true, 'boolean'), pdfCellText(false, 'boolean'), pdfCellText(null, 'boolean')], ['Yes', 'No', '--']);
    assert.equal(pdfCellText(1250.5, 'currency'), '1,250.50');
  });
});
