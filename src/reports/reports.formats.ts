import PDFDocument from 'pdfkit';
import writeXlsxFile from 'write-excel-file/node';
import type { ReportType } from './reports.catalog.js';

/** One built report: the binary file and the object storage content type. */
export interface BuiltReport {
  bytes: Buffer;
  contentType: string;
  extension: 'csv' | 'xlsx' | 'pdf';
}

export interface ReportData {
  type: ReportType;
  title: string;
  headers: string[];
  /** Rows of cell values; numbers stay numbers so XLSX keeps them as numbers. */
  rows: (string | number | null)[][];
  taskIds?: (string | null)[];
  /** A one-line context under the title (the window, a user), shown on the PDF only. */
  context: string | null;
}

/** Builds a report in a single format. CSV is hand-rolled, XLSX is write-excel-file, PDF is pdfkit. */
export async function buildReport(data: ReportData, format: BuiltReport['extension']): Promise<BuiltReport> {
  switch (format) {
    case 'csv':
      return { bytes: toCsv(data), contentType: 'text/csv; charset=utf-8', extension: 'csv' };
    case 'xlsx':
      return toXlsx(data);
    case 'pdf':
      return toPdf(data);
  }
}

function toCsv(data: ReportData): Buffer {
  const lines = [data.headers, ...data.rows].map((row) => row.map(csvCell).join(','));
  return Buffer.from(lines.join('\r\n') + '\r\n', 'utf8');
}

/** RFC 4180: quote when the cell holds a comma, quote, or newline; double the inner quotes. */
function csvCell(value: string | number | null): string {
  if (value === null) {
    return '';
  }
  const text = String(value);
  if (/[",\n\r]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

async function toXlsx(data: ReportData): Promise<BuiltReport> {
  const headerRow = data.headers.map((header) => ({ value: header, type: String, fontWeight: 'bold', backgroundColor: 'DDEBF7', align: 'left' } as const));
  const rows = [headerRow, ...data.rows];
  const file = writeXlsxFile(rows as never, { sheet: data.type.replace(/-/g, '_').slice(0, 30), orientation: 'landscape' });
  const bytes = await file.toBuffer();
  return { bytes, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', extension: 'xlsx' };
}

function toPdf(data: ReportData): Promise<BuiltReport> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 40 });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve({ bytes: Buffer.concat(chunks), contentType: 'application/pdf', extension: 'pdf' }));
    doc.on('error', reject);
    renderPdfTable(doc, data);
    doc.end();
  });
}

/**
 * A plain table: a bold title, the context line, then the headers and rows. Column widths are the
 * available width split evenly except the last column, which takes the remainder so a long text cell
 * (a task title, a name) never overflows the page. A row that would run off the bottom starts a new page.
 */
function renderPdfTable(doc: InstanceType<typeof PDFDocument>, data: ReportData): void {
  const left = doc.page.margins.left;
  const right = doc.page.width - doc.page.margins.right;
  const available = right - left;
  const bottom = doc.page.height - doc.page.margins.bottom;

  doc.font('Helvetica-Bold').fontSize(14);
  doc.text(data.title, left, doc.page.margins.top, { width: available });
  if (data.context) {
    doc.font('Helvetica').fontSize(9).fillColor('#333333');
    doc.text(data.context, left, doc.y + 2, { width: available });
    doc.fillColor('#000000');
  }
  doc.y += 6;

  const n = Math.max(data.headers.length, 1);
  const lastWeight = 2;
  const totalWeights = n - 1 + lastWeight;
  const widths = Array.from({ length: n }, (_ignored, i) => ((i === n - 1 ? lastWeight : 1) * available) / totalWeights);

  const drawRow = (row: (string | number | null)[], bold: boolean) => {
    let x = left;
    let rowBottom = doc.y;
    for (let i = 0; i < data.headers.length; i += 1) {
      const cell = row[i] === null || row[i] === undefined ? '' : String(row[i]);
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(8).fillColor('#000000');
      const height = doc.heightOfString(cell, { width: widths[i] });
      if (doc.y + height + 4 > bottom) {
        doc.addPage();
        rowBottom = doc.page.margins.top;
      }
      doc.text(cell, x, doc.y, { width: widths[i], lineBreak: true });
      rowBottom = Math.max(rowBottom, doc.y + height);
      x += widths[i];
    }
    doc.moveTo(left, rowBottom + 3).lineTo(right, rowBottom + 3).stroke('#cccccc').lineWidth(0.2);
    doc.y = rowBottom + 5;
  };

  drawRow(data.headers, true);
  for (const row of data.rows) {
    drawRow(row, false);
  }
}
