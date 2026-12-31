// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, it } from 'vitest';

import { SpreadsheetSortFilterController } from '../../../../pages/files/spreadsheet/SpreadsheetSortFilterController';
import { CsvSpreadsheetCodec } from '../../../../shared/spreadsheet/csv/CsvSpreadsheetCodec';

function open(text:string) {
  const result = new CsvSpreadsheetCodec().open(Buffer.from(text), 'sort.csv');
  if (!result.ok) throw new Error(result.refusal.message);
  return result.document;
}

// Story: Jonathon can sort numeric and text columns without moving headers or losing blank rows
// Asked: 2026-12-30 · Source: Feature Brief B (B5, B14)
// Catches: lexical numeric sorting, blanks first, detached row values, or irreversible sorting
it.each([
  ['ascending', '10,b\r\n2,a\r\n,c\r\n', ['2', '10', '']],
  ['descending', '2,a\r\n10,b\r\n,c\r\n', ['10', '2', '']],
  ['ascending', 'z,b\r\na,a\r\n,c\r\n', ['a', 'z', '']],
  ['descending', 'a,a\r\nz,b\r\n,c\r\n', ['z', 'a', '']],
] as const)('sorts %s and restores exact CSV bytes', (direction, rows, expected) => {
  const original = Buffer.from('Key,Label\r\n' + rows);
  const document = open(original.toString());
  const controller = new SpreadsheetSortFilterController();
  const edit = controller.createSortEdit(document, 'csv', 0, direction)!;
  expect(edit).not.toBeNull();
  expect(document.apply([edit])).toEqual([]);
  const values = Array.from({ length:4 }, (_, row) => document.readCell('csv', { row, col:0 }).value);
  expect(values.map(value => value.kind === 'number' ? String(value.value) : value.kind === 'text' ? value.text : '')).toEqual(['Key', ...expected]);
  expect(document.apply([controller.inverseEdit(edit)])).toEqual([]);
  const saved = document.save();
  expect(saved.ok).toBe(true);
  if (saved.ok) expect(Buffer.from(saved.bytes)).toEqual(original);
});

// Story: Jonathon can filter rows without changing the saved spreadsheet
// Asked: 2026-12-30 · Source: Feature Brief B (B5)
// Catches: filtering hides the header, fails combined filters, or changes persisted bytes
it('filters only data rows and leaves the document byte-identical', () => {
  const original = Buffer.from('Key,Label\n1,a\n2,b\n3,a\n');
  const document = open(original.toString());
  const controller = new SpreadsheetSortFilterController();
  controller.setEnabled('csv', true);
  controller.setSelectedValues('csv', 1, ['a'], controller.uniqueValues(['a', 'b', 'a']));
  expect(controller.hiddenRows('csv', new Map([[1, ['a', 'b', 'a']]]), 3)).toEqual([2]);
  const saved = document.save();
  expect(saved.ok).toBe(true);
  if (saved.ok) expect(Buffer.from(saved.bytes)).toEqual(original);
  controller.clearSheet('csv');
  expect(controller.hiddenRows('csv', new Map([[1, ['a', 'b', 'a']]]), 3)).toEqual([]);
});

// Story: Jonathon can open a 50,000-row CSV within three seconds
// Asked: 2026-12-30 · Source: Feature Brief B (B12)
// Catches: parsing plus document-to-grid conversion exceeding the open budget; no browser is needed
it('parses and builds a 50,000-row grid within the document budget', async() => {
  const { SpreadsheetDocumentUniverAdapter } = await import('../../../../pages/files/spreadsheet/SpreadsheetDocumentUniverAdapter');
  const bytes = 'Key,Value\n' + Array.from({ length:49_999 }, (_, index) => index + ',value').join('\n');
  const start = performance.now();
  const document = open(bytes);
  const data = new SpreadsheetDocumentUniverAdapter(document).workbookData('large.csv');
  expect(data.sheets?.csv.rowCount).toBe(50_000);
  expect(data.sheets?.csv.cellData?.[49_999]?.[0]).toBeDefined();
  expect(performance.now() - start).toBeLessThan(3_000);
});
