import ExcelJS from 'exceljs';
import { buildReportEngineExportFilename } from '@core/export/exportFilenames';
import { resolveReportColumnLabel } from '../reports.constants';
import type { ReportColumn } from './types';
import { yesNo } from '@core/export/yesNo';
import { istDateString } from '@modules/pricing/istCalendar';

function formatCell(value: unknown, format?: string): string | number | Date {
  if (value == null) return '';
  if (format === 'boolean') return yesNo(value);
  if (format === 'date') {
    const d = value instanceof Date ? value : new Date(String(value));
    return Number.isNaN(d.getTime()) ? String(value) : d;
  }
  if (format === 'currency' || format === 'number' || format === 'percent') {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }
  if (format === 'points') {
    const n = Number(value);
    return Number.isFinite(n) ? `${n} pts` : '0 pts';
  }
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

export function buildReportFilename(reportType: string, from: Date, to: Date, extension = 'xlsx'): string {
  return buildReportEngineExportFilename(reportType, istDateString(from), istDateString(to), extension);
}

export async function buildExcelBuffer(
  columns: ReportColumn[],
  rows: Record<string, unknown>[],
  sheetName = 'Report',
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'ecommerce-reports';
  const sheet = workbook.addWorksheet(sheetName.slice(0, 31));

  sheet.columns = columns.map((col) => {
    const header = resolveReportColumnLabel(col.labelKey);
    return {
      header,
      key: col.key,
      width: Math.min(40, Math.max(12, header.length + 4)),
    };
  });

  const header = sheet.getRow(1);
  header.font = { bold: true };
  header.alignment = { vertical: 'middle' };
  sheet.views = [{ state: 'frozen', ySplit: 1 }];

  for (const row of rows) {
    const values: Record<string, unknown> = {};
    for (const col of columns) {
      values[col.key] = formatCell(row[col.key], col.format);
    }
    const excelRow = sheet.addRow(values);
    columns.forEach((col, idx) => {
      const cell = excelRow.getCell(idx + 1);
      if (col.format === 'currency') {
        cell.numFmt = '₹#,##0.00';
      } else if (col.format === 'percent') {
        cell.numFmt = '0.00';
      } else if (col.format === 'date' && cell.value instanceof Date) {
        cell.numFmt = 'yyyy-mm-dd hh:mm';
      }
    });
  }

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}
