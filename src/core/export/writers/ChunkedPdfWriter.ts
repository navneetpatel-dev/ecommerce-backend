import { createBrandedPdfDocument, pipePdfDocument } from '@core/pdf';
import { formatPdfCellValue, formatPdfMoney } from '@core/pdf/pdfFormatters';
import { PdfPageLayout } from '@core/pdf/pdfPageLayout';
import type { PdfColumnSpec } from '@core/pdf/pdfText';
import { measureWrappedColumns, WrappedPdfTable } from './WrappedPdfTable';
import type { ExportColumn, ExportArtifact, ExportWriter } from '../exportTypes';
import { yesNo } from '../yesNo';
import { contentTypeForExportFormat } from '../exportTypes';
import { exportDate, isExportDateOnly } from '../exportDate';

type PdfColumn = Pick<ExportColumn, 'key' | 'label' | 'format'>;

function isNumericColumn(values: string[]): boolean {
  if (values.length === 0) return false;
  return values.every((v) => /^(?:Rs )?-?\d[\d,]*(\.\d+)?(?: pts)?$/.test(v) || v === '--');
}

/** One table cell's text. */
export function pdfCellText(value: unknown, format?: string): string {
  if (value == null || (typeof value === 'string' && !value.trim())) return '--';
  if (format === 'date') {
    const date = exportDate(value);
    if (!date) return String(value);
    const iso = date.toISOString();
    return isExportDateOnly(value) ? iso.slice(0, 10) : `${iso.slice(0, 19).replace('T', ' ')} IST`;
  }
  if (format === 'currency' && Number.isFinite(Number(value))) return formatPdfMoney(value);
  if (format === 'points') {
    const points = Number(value);
    return Number.isFinite(points) ? `${points.toLocaleString('en-IN')} pts` : String(value);
  }
  if (typeof value === 'string' && format !== 'boolean' && format !== 'number' &&
      format !== 'currency' && format !== 'percent') return value.trim() || '--';
  if (value && typeof value === 'object' && !(value instanceof Date)) return JSON.stringify(value);
  return formatPdfCellValue(format === 'boolean' ? yesNo(value) : value);
}

/** Incremental PDF table writer — pipes PDFKit to the caller-supplied sink as pages are drawn. */
export class ChunkedPdfWriter implements ExportWriter {
  private doc: PDFKit.PDFDocument;
  private layout: PdfPageLayout;
  private table: WrappedPdfTable | null = null;
  private rowIndex = 0;
  private started = false;
  private finalized = false;
  private sampleBuffer: Record<string, string>[] = [];
  private readonly sampleTarget = 500;
  private pendingRows: Record<string, unknown>[] = [];

  constructor(
    private readonly sink: NodeJS.WritableStream,
    private readonly columns: ExportColumn[],
    private readonly title: string,
    private readonly chunkSize: number,
  ) {
    this.doc = createBrandedPdfDocument({
      title: this.title,
      landscape: columns.length >= 7,
      size: columns.length >= 14 ? 'A3' : 'A4',
    });
    this.doc.pipe(this.sink);
    this.layout = new PdfPageLayout(this.doc, this.title, this.title);
  }

  async writeHeader(): Promise<void> {
    if (this.started) return;
    this.layout.startPage(true);
    this.started = true;
  }

  async writeRows(rows: Record<string, unknown>[]): Promise<void> {
    if (!this.started) await this.writeHeader();
    if (rows.length === 0) return;

    const pdfColumns = this.columns.map((col) => ({
      key: col.key,
      label: col.label,
      format: col.format,
    }));

    if (!this.table) {
      this.pendingRows.push(...rows);
      for (const row of rows) {
        if (this.sampleBuffer.length >= this.sampleTarget) break;
        const out: Record<string, string> = {};
        for (const col of pdfColumns) {
          out[col.key] = pdfCellText(row[col.key], col.format);
        }
        this.sampleBuffer.push(out);
      }
      const lastChunk = rows.length < this.chunkSize;
      if (this.sampleBuffer.length < this.sampleTarget && !lastChunk) {
        return;
      }
      this.ensureColumns(pdfColumns);
      for (const pending of this.pendingRows) {
        this.drawRow(pdfColumns, pending);
      }
      this.pendingRows = [];
      return;
    }

    for (const row of rows) {
      this.drawRow(pdfColumns, row);
    }
  }

  private ensureColumns(pdfColumns: PdfColumn[]) {
    if (this.table) return;
    const sample = this.sampleBuffer.slice(0, this.sampleTarget);
    const specs: PdfColumnSpec[] = pdfColumns.map((col) => {
      const values = sample.map((row) => row[col.key] ?? '--');
      const numeric = isNumericColumn(values);
      return {
        key: col.key,
        label: col.label,
        values,
        minWidth: numeric ? 40 : 56,
        maxWidth: numeric ? 90 : 140,
        align: numeric ? ('right' as const) : ('left' as const),
      };
    });
    const cols = measureWrappedColumns(this.layout, specs);
    this.table = new WrappedPdfTable(this.layout, cols);
    this.table.paintHeader();
  }

  private drawRow(
    pdfColumns: PdfColumn[],
    row: Record<string, unknown>,
  ) {
    const values: Record<string, string> = {};
    for (const col of pdfColumns) {
      values[col.key] = pdfCellText(row[col.key], col.format);
    }
    this.table!.paintRow(values, this.rowIndex);
    this.rowIndex += 1;
  }

  async finalize(): Promise<ExportArtifact> {
    if (this.finalized) {
      const byteSize = (this.sink as unknown as { bytesWritten?: number }).bytesWritten ?? 0;
      return { contentType: contentTypeForExportFormat('pdf'), byteSize };
    }
    if (!this.started) await this.writeHeader();
    if (!this.table && this.pendingRows.length > 0) {
      const pdfColumns = this.columns.map((col) => ({
        key: col.key,
        label: col.label,
        format: col.format,
      }));
      this.ensureColumns(pdfColumns);
      for (const pending of this.pendingRows) this.drawRow(pdfColumns, pending);
      this.pendingRows = [];
    }
    if (this.rowIndex === 0) {
      this.layout.doc.font('Helvetica').fontSize(10).fillColor('#1B1917');
      this.layout.doc.text('No rows', this.layout.margin, this.layout.y);
    }
    await pipePdfDocument(this.doc, this.sink);
    this.finalized = true;
    const byteSize = (this.sink as unknown as { bytesWritten?: number }).bytesWritten ?? 0;
    return { contentType: contentTypeForExportFormat('pdf'), byteSize };
  }

  async dispose(): Promise<void> {
    if ('destroy' in this.sink) (this.sink as { destroy: () => void }).destroy();
  }
}
