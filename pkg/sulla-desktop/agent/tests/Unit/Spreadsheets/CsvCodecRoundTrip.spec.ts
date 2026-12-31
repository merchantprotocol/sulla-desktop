// SPDX-License-Identifier: GPL-2.0-or-later
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { CSV_FIXTURES } from './fixtures/manifest';
import { CodecLocator } from '../../Support/Spreadsheets/CodecLocator';
import { CsvDialectAssertions } from '../../Support/Spreadsheets/CsvDialectAssertions';
import { SeededCsvGenerator } from '../../Support/Spreadsheets/SeededCsvGenerator';

// @ts-ignore -- import.meta.glob is provided by Vitest
const codecs = new CodecLocator(import.meta.glob('../../../../shared/spreadsheet/csv/**/!(*.spec|*.d).ts', { eager: true }));
const csv = new CsvDialectAssertions();
const read = (file: string) => readFileSync(path.join(__dirname, 'fixtures', 'csv', file));
const open = (bytes: Uint8Array) => codecs.open('csv', bytes, 'fixture.csv');
const at = (row: number, col: number) => ({ row, col });
const set = (row: number, col: number, input: string) => ({ op: 'set-cell' as const, sheetId: 'csv', address: at(row, col), input });
const edited = (bytes: Uint8Array, ...edits: ReturnType<typeof set>[]) => {
  const document = open(bytes);

  expect(document.apply(edits)).toEqual([]);

  return codecs.saved(document);
};

describe.skipIf(!codecs.built)('CSV codec', () => {
  // Story: Jonathon can open a CSV and save it with no edits so that the file does not change at all
  // Asked: 2026-12-30 · Source: Feature Brief B (B2, B10)
  // Catches: a no-op save that re-quotes, re-encodes or changes line endings
  it.each(CSV_FIXTURES)('saves $file byte for byte when nothing was edited', ({ file }) => {
    const before = read(file);
    const result = open(before).save();

    expect(result).toMatchObject({ ok: true, unchanged: true });
    if (result.ok) csv.assertByteIdentical(before, Buffer.from(result.bytes));
  });

  // Story: Jonathon can edit a CSV cell so that delimiter, quoting, encoding and line endings stay as they were
  // Asked: 2026-12-30 · Source: Feature Brief B (B2, break-it charter)
  // Catches: an edit that rewrites neighbouring fields or the file's dialect
  it.each(CSV_FIXTURES.filter(f => f.rows > 0))('changes only the edited cell of $file', ({ file, delimiter, rows, columns }) => {
    const before = read(file);
    const row = rows - 1;
    const col = columns - 1;
    const after = edited(before, set(row, col, 'edited'));

    csv.assertOnlyCellsChanged(before, after, delimiter, [{ row, column: col }]);
    expect(codecs.text(open(after).readCell('csv', at(row, col)))).toBe('edited');
  });

  // Story: Jonathon keeps leading zeros and 16-digit numbers so that ids, zips and card numbers are not corrupted
  // Asked: 2026-12-30 · Source: Feature Brief B (break-it charter)
  // Catches: numeric coercion on read or save (007 -> 7, 9007199254740993 -> ...992, 1E5 -> 100000)
  it('keeps numbers exactly as written', () => {
    const before = read('leading-zeros-long-numbers.csv');
    const document = open(before);

    expect([0, 1, 2, 3].map(col => codecs.text(document.readCell('csv', at(1, col))))).toEqual(['00501', '4111111111111111', '9007199254740993', '1E5']);
    expect(codecs.text(document.readCell('csv', at(2, 0)))).toBe('007');
    const after = edited(before, set(1, 4, '00042'));

    csv.assertOnlyCellsChanged(before, after, ',', [{ row: 1, column: 4 }]);
    expect(codecs.text(open(after).readCell('csv', at(1, 4)))).toBe('00042');
  });

  // Story: Jonathon can type delimiters, quotes and newlines into a cell so that the text comes back intact
  // Asked: 2026-12-30 · Source: Feature Brief B (B2, break-it charter)
  // Catches: unescaped input that splits a cell or a row
  it.each([['comma-crlf.csv', 'a,"b"\nc'], ['semicolon-lf.csv', 'x;"y"\nz'], ['tab-lf.csv', 'p\t"q"\nr']])('round-trips awkward text in %s', (file, input) => {
    const fixture = CSV_FIXTURES.find(f => f.file === file)!;
    const document = open(edited(read(file), set(1, 1, input)));

    expect(codecs.text(document.readCell('csv', at(1, 1))).replace(/\r\n/g, '\n')).toBe(input);
    expect(document.sheets[0].rowCount).toBe(fixture.rows);
    expect(document.sheets[0].colCount).toBe(fixture.columns);
  });

  // Story: Jonathon can edit a Windows-1252 or BOM file so that accented text is not mangled
  // Asked: 2026-12-30 · Source: Feature Brief B (B2, break-it charter)
  // Catches: saving a legacy-encoded file as UTF-8, or dropping the BOM
  it('writes accented text in the encoding the file already uses', () => {
    const latin = edited(read('windows-1252.csv'), set(1, 0, 'Zoë'));
    const bom = edited(read('utf8-bom.csv'), set(1, 0, 'Zoë'));

    expect(latin.includes(Buffer.from('Zoë', 'latin1'))).toBe(true);
    expect(latin.includes(Buffer.from('Zoë', 'utf8'))).toBe(false);
    expect(bom.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
  });

  // Story: Jonathon can fill an empty CSV so that a new file is usable
  // Asked: 2026-12-30 · Source: Feature Brief B (B1, break-it charter)
  // Catches: an empty or freshly created file that cannot take its first cell
  it('accepts the first cell of an empty or newly created file', () => {
    for (const bytes of [read('empty.csv'), codecs.codec('csv').create('csv')]) {
      expect(codecs.text(open(edited(bytes, set(0, 0, 'hello'))).readCell('csv', at(0, 0)))).toBe('hello');
    }
  });

  // Story: Jonathon can insert and delete rows so that the rest of the file is untouched
  // Asked: 2026-12-30 · Source: Feature Brief B (B2, B3)
  // Catches: a structural edit that loses a row or rewrites the dialect
  it('inserts and deletes rows without rewriting the others', () => {
    const before = read('quoted-fields.csv');
    const records = csv.records(before, ',');
    const structural = (op: 'insert-rows' | 'delete-rows') => {
      const document = open(before);

      expect(document.apply([{ op, sheetId: 'csv', index: 1, count: 1 }])).toEqual([]);
      const after = codecs.saved(document);

      csv.assertSameDialect(before, after);

      return csv.records(after, ',');
    };
    const removed = structural('delete-rows');
    const inserted = structural('insert-rows');

    expect(removed).toEqual([records[0], ...records.slice(2)]);
    expect(inserted).toHaveLength(records.length + 1);
    expect([inserted[0], ...inserted.slice(2)]).toEqual(records);
  });

  // Story: Jonathon can work in a 50,000-row file so that large exports are usable
  // Asked: 2026-12-30 · Source: Feature Brief B (B12)
  // Catches: truncation of a large file on read or save
  it('keeps all 50,000 rows through an edit', () => {
    const before = new SeededCsvGenerator().generate();
    const after = edited(before, set(49_999, 3, 'last'));

    expect(open(after).sheets[0].rowCount).toBe(50_000);
    csv.assertOnlyCellsChanged(before, after, ',', [{ row: 49_999, column: 3 }]);
  });
});
