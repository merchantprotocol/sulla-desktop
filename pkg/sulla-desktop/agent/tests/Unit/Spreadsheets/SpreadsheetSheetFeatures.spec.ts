// SPDX-License-Identifier: GPL-2.0-or-later
/**
 * Stories from Feature Brief B (Jonathon, approved 2026-12-30): B1 new spreadsheet, B2 CSV rows and
 * columns, B5 sort, B6 formatting, B8 freeze panes. Codec level only: grid controls are not covered.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { CodecLocator } from '../../Support/Spreadsheets/CodecLocator';

import type { SpreadsheetDocument, SpreadsheetEdit } from '@pkg/shared/spreadsheet/SpreadsheetContracts';

// @ts-ignore -- import.meta.glob is provided by Vitest
const ooxml = new CodecLocator(import.meta.glob('../../../../shared/spreadsheet/ooxml/**/!(*.spec|*.d).ts', { eager: true }));
// @ts-ignore -- import.meta.glob is provided by Vitest
const csv = new CodecLocator(import.meta.glob('../../../../shared/spreadsheet/csv/**/!(*.spec|*.d).ts', { eager: true }));
const fixture = () => readFileSync(path.join(__dirname, 'fixtures', 'xlsx', 'edge-cases.generated.xlsx'));
const openCsv = (text: string) => csv.open('csv', Buffer.from(text, 'utf8'), 'data.csv');
const apply = (document: SpreadsheetDocument, edits: SpreadsheetEdit[]) => expect(document.apply(edits)).toEqual([]);
const set = (sheetId: string, row: number, col: number, input: string): SpreadsheetEdit => (
  { op: 'set-cell', sheetId, address: { row, col }, input });

// B1 · Catches: a new file that cannot be opened, typed into and reopened
describe.each(['xlsx', 'csv'] as const)('a new %s spreadsheet', (format) => {
  it('opens, takes a value and keeps it', () => {
    const codecs = format === 'csv' ? csv : ooxml;
    const bytes = codecs.codec(format).create(format);
    const document = codecs.open(format, bytes, `new.${ format }`);

    apply(document, [set(document.sheets[0].id, 0, 0, 'hello')]);
    const reopened = codecs.open(format, codecs.saved(document), `new.${ format }`);

    expect(codecs.text(reopened.readCell(reopened.sheets[0].id, { row: 0, col: 0 }))).toBe('hello');
  });
});

// B2 · Catches: added or removed rows and columns lost, or the delimiter and line endings changed
describe('CSV rows and columns', () => {
  const source = 'a;b\r\n1;2\r\n3;4\r\n';

  it('adds a row and removes a column, keeping delimiter and line endings', () => {
    const document = openCsv(source);
    const id = document.sheets[0].id;

    apply(document, [{ op: 'insert-rows', sheetId: id, index: 3, count: 1 }, set(id, 3, 0, '5'), set(id, 3, 1, '6')]);
    apply(document, [{ op: 'delete-cols', sheetId: id, index: 0, count: 1 }]);

    expect(csv.saved(document).toString('utf8')).toBe('b\r\n2\r\n4\r\n6\r\n');
  });

  it('removes a row and adds a column', () => {
    const document = openCsv(source);
    const id = document.sheets[0].id;

    apply(document, [{ op: 'delete-rows', sheetId: id, index: 1, count: 1 }]);
    apply(document, [{ op: 'insert-cols', sheetId: id, index: 2, count: 1 }, set(id, 0, 2, 'c'), set(id, 1, 2, '9')]);

    expect(csv.saved(document).toString('utf8')).toBe('a;b;c\r\n3;4;9\r\n');
  });

  // B5 · Catches: the header sorted into the data, or cells separated from their row
  it('sorts whole rows and leaves the header in place', () => {
    const document = openCsv('name,n\nb,2\nc,3\na,1\n');

    apply(document, [{
      op: 'sort-rows', sheetId: document.sheets[0].id, range: { start: { row: 1, col: 0 }, end: { row: 3, col: 1 } }, order: [3, 1, 2],
    }]);

    expect(csv.saved(document).toString('utf8')).toBe('name,n\na,1\nb,2\nc,3\n');
  });
});

// B6, B8 · Catches: formatting, column width or frozen panes missing after save and reopen
describe('Excel formatting and layout', () => {
  const open = (bytes: Uint8Array) => ooxml.open('xlsx', bytes, 'fixture.xlsx');
  const data = (document: SpreadsheetDocument) => document.sheets.find(sheet => sheet.name === 'Data')!;

  it('keeps bold, colours, number format, alignment, width and freeze after reopening', () => {
    const document = open(fixture());
    const sheetId = data(document).id;
    const style = {
      bold: true, italic: true, fontColor: '#FF0000', fillColor: '#00FF00', numberFormat: '0.00%', horizontalAlign: 'center' as const,
    };

    apply(document, [
      { op: 'set-style', sheetId, range: { start: { row: 1, col: 1 }, end: { row: 1, col: 1 } }, style },
      { op: 'set-col-width', sheetId, col: 1, width: 150 },
      { op: 'set-freeze', sheetId, rows: 1, cols: 2 },
    ]);
    const reopened = open(ooxml.saved(document));
    const cell = reopened.readCell(data(reopened).id, { row: 1, col: 1 });
    const width = reopened.getColumnWidths!(data(reopened).id).find(column => column.col === 1)?.width;

    expect(cell.style).toMatchObject(style);
    expect(ooxml.text(cell)).toBe('1');
    expect(Math.abs((width ?? 0) - 150)).toBeLessThanOrEqual(2);
    expect(data(reopened).frozen).toEqual({ rows: 1, cols: 2 });
  });
});
