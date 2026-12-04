/** One CSV record and the line it starts on (the header is line 1). */
export interface CsvRecord {
  line: number;
  cells: string[];
}

export class CsvFormatError extends Error {
  constructor(
    readonly line: number,
    message: string,
  ) {
    super(message);
    this.name = 'CsvFormatError';
  }
}

const BOM = '\uFEFF';

/** UTF-8 only, with or without a byte order mark. Throws on any byte sequence that is not UTF-8. */
export function decodeUtf8(bytes: Uint8Array): string {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  return text.startsWith(BOM) ? text.slice(BOM.length) : text;
}

/**
 * RFC 4180: commas between cells, CRLF or LF between records, and double quotes around a cell that holds a
 * comma, quote, or line break, with "" for a quote inside. Blank lines are skipped.
 */
export function parseCsv(text: string): CsvRecord[] {
  const records: CsvRecord[] = [];
  let cells: string[] = [];
  let cell = '';
  let quoted = false;
  let inQuotes = false;
  let line = 1;
  let recordLine = 1;

  const endRecord = () => {
    cells.push(cell);
    const blank = cells.length === 1 && cells[0] === '' && !quoted;
    if (!blank) {
      records.push({ line: recordLine, cells });
    }
    cells = [];
    cell = '';
    quoted = false;
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
        const next = text[i + 1];
        if (next !== undefined && next !== ',' && next !== '\n' && next !== '\r') {
          throw new CsvFormatError(line, 'Put a comma or a line break right after a closing quote.');
        }
      } else {
        if (ch === '\n') {
          line++;
        }
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      if (cell.length > 0) {
        throw new CsvFormatError(line, 'Quote the whole cell, or none of it.');
      }
      inQuotes = true;
      quoted = true;
    } else if (ch === ',') {
      cells.push(cell);
      cell = '';
      quoted = false;
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') {
        i++;
      }
      endRecord();
      line++;
      recordLine = line;
    } else {
      cell += ch;
    }
  }
  if (inQuotes) {
    throw new CsvFormatError(recordLine, 'Close the quote that opens on this line.');
  }
  if (cell.length > 0 || cells.length > 0 || quoted) {
    endRecord();
  }
  return records;
}

/**
 * A cell a spreadsheet would run as a formula (=, +, -, @, or a tab or carriage return first) gets a leading
 * apostrophe, so opening a downloaded file runs nothing (OWASP CSV injection).
 */
export function neutralizeCell(value: string): string {
  return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}

function quoteCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** A UTF-8 CSV with a byte order mark (so spreadsheets read Hindi correctly) and CRLF line ends. */
export function toCsv(rows: readonly (readonly string[])[]): string {
  return BOM + rows.map((row) => row.map((value) => quoteCell(neutralizeCell(value))).join(',')).join('\r\n') + '\r\n';
}
