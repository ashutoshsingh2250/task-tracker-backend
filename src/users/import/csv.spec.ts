import { describe, expect, it } from 'vitest';
import { CsvFormatError, decodeUtf8, neutralizeCell, parseCsv, toCsv } from './csv.js';

describe('decodeUtf8', () => {
  it('strips a byte order mark', () => {
    expect(decodeUtf8(Buffer.from('\uFEFFemail,name\n', 'utf8'))).toBe('email,name\n');
  });

  it('keeps Hindi text', () => {
    expect(decodeUtf8(Buffer.from('नाम', 'utf8'))).toBe('नाम');
  });

  it('rejects bytes that are not UTF-8', () => {
    expect(() => decodeUtf8(Buffer.from([0x65, 0xff, 0xfe, 0x41]))).toThrow();
  });
});

describe('parseCsv', () => {
  it('splits records on LF and CRLF and cells on commas', () => {
    expect(parseCsv('a,b\r\nc,d\ne,f')).toEqual([
      { line: 1, cells: ['a', 'b'] },
      { line: 2, cells: ['c', 'd'] },
      { line: 3, cells: ['e', 'f'] },
    ]);
  });

  it('reads quoted cells with commas, quotes, and line breaks', () => {
    expect(parseCsv('"a,b","say ""hi""","two\nlines"\nnext,,')).toEqual([
      { line: 1, cells: ['a,b', 'say "hi"', 'two\nlines'] },
      { line: 3, cells: ['next', '', ''] },
    ]);
  });

  it('skips blank lines but keeps their line numbers', () => {
    expect(parseCsv('h\n\nx\n\n')).toEqual([
      { line: 1, cells: ['h'] },
      { line: 3, cells: ['x'] },
    ]);
  });

  it('keeps a record that is one quoted empty cell', () => {
    expect(parseCsv('h\n""\n')).toEqual([
      { line: 1, cells: ['h'] },
      { line: 2, cells: [''] },
    ]);
  });

  it('rejects an unclosed quote and text after a closing quote', () => {
    expect(() => parseCsv('a\n"open,b\n')).toThrow(new CsvFormatError(2, 'Close the quote that opens on this line.'));
    expect(() => parseCsv('"a"b,c')).toThrow(CsvFormatError);
    expect(() => parseCsv('a"b",c')).toThrow(CsvFormatError);
  });
});

describe('CSV output', () => {
  it('neutralizes cells that start like a formula', () => {
    expect(['=1+2', '+91', '-5', '@SUM(A1)', '\tx', 'ok', ''].map(neutralizeCell)).toEqual([
      "'=1+2",
      "'+91",
      "'-5",
      "'@SUM(A1)",
      "'\tx",
      'ok',
      '',
    ]);
  });

  it('quotes cells that need it and starts with a byte order mark', () => {
    expect(toCsv([['a,b', 'say "hi"'], ['=cmd', 'x']])).toBe('\uFEFF"a,b","say ""hi"""\r\n\'=cmd,x\r\n');
  });

  it('reads back what it writes', () => {
    const rows = [['email', 'name'], ['a@example.test', 'Line\nbreak, "quoted"']];
    expect(parseCsv(decodeUtf8(Buffer.from(toCsv(rows), 'utf8'))).map((r) => r.cells)).toEqual(rows);
  });
});
