import type { PdfPageLayout } from '@core/pdf/pdfPageLayout';
import { PDF_COLOR, PDF_FONT } from '@core/pdf/pdfTheme';
import { assertColumnsFit, measureColWidth, type PdfColumn, type PdfColumnSpec } from '@core/pdf/pdfText';

const FONT_SIZE = 8;
const LINE_HEIGHT = 10;
const PADDING = 4;

export function measureWrappedColumns({ doc, contentWidth }: PdfPageLayout, specs: PdfColumnSpec[]): PdfColumn[] {
  const widths = specs.map(({ label, values, minWidth, maxWidth }) =>
    measureColWidth(doc, label, values, minWidth, maxWidth, FONT_SIZE, FONT_SIZE),
  );
  const total = widths.reduce((sum, width) => sum + width, 0);
  const scale = total < contentWidth ? contentWidth / total : 1;
  const columns = specs.map(({ key, label, align }, index) => ({
    key, label, align, width: widths[index]! * scale,
  }));
  assertColumnsFit(contentWidth, columns);
  return columns;
}

function wrapText(doc: PDFKit.PDFDocument, text: string, width: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split(/\r?\n/)) {
    let line = '';
    for (const word of paragraph.trim().split(/\s+/)) {
      const next = line ? `${line} ${word}` : word;
      if (doc.widthOfString(next) <= width) {
        line = next;
        continue;
      }
      if (line) lines.push(line);
      line = '';
      for (const character of word) {
        if (line && doc.widthOfString(line + character) > width) {
          lines.push(line);
          line = '';
        }
        line += character;
      }
    }
    lines.push(line);
  }
  return lines;
}

export class WrappedPdfTable {
  private readonly header: string[][];
  private firstBodyY = 0;

  constructor(private readonly layout: PdfPageLayout, private readonly columns: PdfColumn[]) {
    layout.doc.font(PDF_FONT.bold).fontSize(FONT_SIZE);
    this.header = columns.map((col) => wrapText(layout.doc, col.label, col.width - PADDING * 2));
  }

  paintHeader() {
    this.paintLines(this.header, 0, this.lineCount(this.header), 'header');
    this.firstBodyY = this.layout.y;
  }

  paintRow(values: Record<string, string>, stripeIndex: number) {
    const { doc } = this.layout;
    doc.font(PDF_FONT.regular).fontSize(FONT_SIZE);
    const cells = this.columns.map((col) => wrapText(doc, values[col.key] ?? '', col.width - PADDING * 2));
    const total = this.lineCount(cells);
    const stripe = stripeIndex % 2 === 0 ? 'light' : 'dark';
    // Start ordinary rows on a fresh page rather than splitting them at a page break.
    if (total > this.availableLines() && this.layout.y > this.firstBodyY) this.nextPage();
    for (let start = 0; start < total;) {
      if (this.availableLines() < 1) this.nextPage();
      const count = Math.min(total - start, this.availableLines());
      this.paintLines(cells, start, count, stripe);
      start += count;
    }
  }

  private nextPage() {
    this.layout.addPage();
    this.paintHeader();
  }

  private availableLines() {
    return Math.floor((this.layout.pageBottomY - this.layout.y - PADDING * 2) / LINE_HEIGHT);
  }

  private lineCount(cells: string[][]) {
    return Math.max(1, ...cells.map((cell) => cell.length));
  }

  private paintLines(cells: string[][], start: number, count: number, kind: 'header' | 'light' | 'dark') {
    const { doc, y, margin, contentWidth } = this.layout;
    const height = count * LINE_HEIGHT + PADDING * 2;
    const header = kind === 'header';
    const fill = header ? PDF_COLOR.brand : kind === 'light' ? PDF_COLOR.surface : PDF_COLOR.brandSubtle;
    doc.rect(margin, y, contentWidth, height).fill(fill);
    doc.font(header ? PDF_FONT.bold : PDF_FONT.regular).fontSize(FONT_SIZE)
      .fillColor(header ? PDF_COLOR.white : PDF_COLOR.ink);
    let x = margin;
    for (const [index, col] of this.columns.entries()) {
      const lines = cells[index]!.slice(start, start + count);
      lines.forEach((line, lineIndex) => {
        doc.text(line, x + PADDING, y + PADDING + lineIndex * LINE_HEIGHT, {
          width: col.width - PADDING * 2,
          align: col.align,
          lineBreak: false,
        });
      });
      x += col.width;
    }
    this.layout.y += height;
  }
}
