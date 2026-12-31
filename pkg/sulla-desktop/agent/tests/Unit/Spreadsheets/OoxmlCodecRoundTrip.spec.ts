// SPDX-License-Identifier: GPL-2.0-or-later
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { REFUSE_FIXTURES, XLSX_FIXTURES } from './fixtures/manifest';
import { CodecLocator } from '../../Support/Spreadsheets/CodecLocator';
import { OoxmlPackageComparator } from '../../Support/Spreadsheets/OoxmlPackageComparator';
import { ZipPackageReader } from '../../Support/Spreadsheets/ZipPackageReader';

import type { SpreadsheetDocument, SpreadsheetEdit, SpreadsheetOpenRefusal } from '../../../../shared/spreadsheet/SpreadsheetContracts';

// @ts-ignore -- import.meta.glob is provided by Vitest
const codecs = new CodecLocator(import.meta.glob('../../../../shared/spreadsheet/ooxml/**/!(*.spec|*.d).ts', { eager: true }));
const comparator = new OoxmlPackageComparator();
const zip = new ZipPackageReader();
const read = (file: string, folder = 'xlsx') => readFileSync(path.join(__dirname, 'fixtures', folder, file));
const format = (file: string) => file.endsWith('.xlsm') ? 'xlsm' as const : 'xlsx' as const;
const open = (bytes: Uint8Array, file = 'fixture.xlsx') => codecs.open(format(file), bytes, file);
const edgeCases = () => read('edge-cases.generated.xlsx');
const sheet = (document: SpreadsheetDocument, name: string) => {
  const found = document.sheets.find(s => s.name === name);

  if (!found) throw new Error(`No sheet ${ name } in ${ document.sheets.map(s => s.name).join(', ') }`);

  return found;
};
const setCell = (document: SpreadsheetDocument, name: string, row: number, col: number, input: string): SpreadsheetEdit => (
  { op: 'set-cell', sheetId: sheet(document, name).id, address: { row, col }, input });
const names = (bytes: Uint8Array) => open(bytes).sheets.map(s => s.name);

/** Worksheet part name for a sheet, read from the package itself. */
function sheetPart(bytes: Buffer, name: string): string {
  const parts = comparator.parts(bytes);
  const workbook = parts.get('xl/workbook.xml')!.toString('utf8');
  const element = [...workbook.matchAll(/<(?:\w+:)?sheet\b[^>]*>/g)].map(m => m[0])
    .find(tag => tag.includes(`name="${ name.replace(/&/g, '&amp;') }"`))!;
  const id = /\br:id="([^"]+)"/.exec(element)![1];
  const rels = parts.get('xl/_rels/workbook.xml.rels')!.toString('utf8');
  const relation = [...rels.matchAll(/<(?:\w+:)?Relationship\b[^>]*>/g)].map(m => m[0]).find(tag => tag.includes(`Id="${ id }"`))!;
  const target = /Target="([^"]+)"/.exec(relation)![1];

  return target.startsWith('/') ? target.slice(1) : path.posix.join('xl', target);
}

describe.skipIf(!codecs.built)('OOXML codec', () => {
  // Story: Jonathon can sort a workbook without losing unsupported Excel features
  // Asked: 2026-12-30 · Source: Feature Brief B (B5, B9, B10, B14)
  // Catches: sort rewriting untouched ZIP parts or undo failing to restore workbook bytes
  it.each(XLSX_FIXTURES)('preserves untouched parts after sorting $file', ({ file }) => {
    const before = read(file);
    const document = open(before, file);
    const target = document.sheets.find(s => !s.readOnly && !s.hidden && s.rowCount > 2)!;
    if (!target) {
      expect(codecs.saved(document)).toEqual(before);
      return;
    }
    const edit:Extract<SpreadsheetEdit, { op:'sort-rows' }> = {
      op:'sort-rows', sheetId:target.id,
      range:{ start:{ row:1, col:0 }, end:{ row:2, col:target.colCount - 1 } },
      order:[2, 1],
    };
    const blocked = document.apply([edit]);
    if (blocked.length) {
      // Unsafe formulas must refuse atomically, never partially sort.
      expect(codecs.saved(document)).toEqual(before);
      return;
    }
    const after = codecs.saved(document);
    const originalParts = comparator.parts(before);
    const afterParts = comparator.parts(after);
    const stored = zip.rawEntries(before);
    const written = zip.rawEntries(after);
    expect([...afterParts.keys()].sort()).toEqual([...originalParts.keys()].filter(name => name !== 'xl/calcChain.xml' || afterParts.has(name)).sort());
    for (const [name, content] of originalParts) {
      if (name === 'xl/calcChain.xml' && !afterParts.has(name)) continue;
      if (content.equals(afterParts.get(name)!)) expect(written.get(name), name).toEqual(stored.get(name));
      else expect(name).toMatch(/^(xl\/worksheets\/[^/]+\.xml|xl\/workbook\.xml|xl\/_rels\/workbook\.xml.rels|\[Content_Types\]\.xml)$/);
    }
    expect(comparator.integrityProblems(after)).toEqual(comparator.integrityProblems(before));
    expect(document.apply([edit])).toEqual([]);
    expect(codecs.saved(document)).toEqual(before);
  });

  // Story: Jonathon can open a workbook and save it with no edits so that the file does not change at all
  // Asked: 2026-12-30 · Source: Feature Brief B (B10)
  // Catches: a no-op save that re-packs or re-serialises the workbook
  it.each(XLSX_FIXTURES)('saves $file byte for byte when nothing was edited', ({ file }) => {
    const before = read(file);
    const result = open(before, file).save();

    expect(result).toMatchObject({ ok: true, unchanged: true });
    if (result.ok) expect(Buffer.from(result.bytes).equals(before)).toBe(true);
  });

  // Story: Jonathon can edit a cell so that macros, pivots, formats, validation, comments, charts and names survive
  // Asked: 2026-12-30 · Source: Feature Brief B (B4, B9)
  // Catches: a save that drops or rewrites any part or cell other than the one edited
  it.each(XLSX_FIXTURES)('changes only one cell of $file', ({ file }) => {
    const before = read(file);
    const document = open(before, file);
    const target = document.sheets.find(s => !s.readOnly && !s.hidden)!;
    const address = { row: target.rowCount + 2, col: 0 };

    expect(document.apply([{ op: 'set-cell', sheetId: target.id, address, input: '42' }])).toEqual([]);
    const after = codecs.saved(document);
    const part = sheetPart(before, target.name);

    comparator.compare(before, after).assertOnlyAllowed({
      mayChange: [part, 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', '[Content_Types].xml'],
      mayRemove: ['xl/calcChain.xml'],
    });
    if (comparator.parts(before).get('xl/workbook.xml')!.equals(comparator.parts(after).get('xl/workbook.xml')!) === false) {
      expect(comparator.changedElements(before, after, 'xl/workbook.xml').filter(name => name !== 'calcPr')).toEqual([]);
    }
    expect(comparator.changedElements(before, after, part).filter(name => name !== 'sheetData' && name !== 'dimension')).toEqual([]);
    expect(comparator.changedCells(before, after, part)).toEqual([`A${ address.row + 1 }`]);
    expect(comparator.integrityProblems(after)).toEqual(comparator.integrityProblems(before));
    expect(codecs.text(open(after, file).readCell(target.id, address))).toBe('42');

    // Untouched zip entries are copied, not re-compressed or given new headers.
    const stored = zip.rawEntries(before);
    const written = zip.rawEntries(after);
    const contents = comparator.parts(after);
    const rewritten = [...comparator.parts(before)]
      .filter(([name, content]) => contents.get(name)?.equals(content))
      .map(([name]) => name)
      .filter(name => !written.get(name)!.equals(stored.get(name)!));

    expect(rewritten).toEqual([]);
  });

  // Story: Jonathon can change an input value so that formulas recalculate instead of being flattened
  // Asked: 2026-12-30 · Source: Feature Brief B (B4, B9)
  // Catches: formulas replaced by their values on the edited or a dependent sheet
  it('keeps every formula when an input cell changes', () => {
    const before = edgeCases();
    const document = open(before);

    expect(document.apply([setCell(document, 'Data', 1, 1, '99')])).toEqual([]);
    const after = codecs.saved(document);
    const calc = sheetPart(before, 'Calc Sheet');

    expect(comparator.changedCells(before, after, sheetPart(before, 'Data'))).toEqual(['B2']);
    expect([...comparator.cells(after, calc)].map(([ref, c]) => [ref, c.formula])).toEqual([...comparator.cells(before, calc)].map(([ref, c]) => [ref, c.formula]));
  });

  // Story: Jonathon can type a formula so that it is stored as a formula
  // Asked: 2026-12-30 · Source: Feature Brief B (B4)
  // Catches: a typed formula saved as literal text or as its result
  it('stores a typed formula as a formula', () => {
    const document = open(edgeCases());

    expect(document.apply([setCell(document, 'Data', 14, 0, '=SUM(B2:B11)')])).toEqual([]);
    const reopened = open(codecs.saved(document));

    expect(reopened.readCell(sheet(reopened, 'Data').id, { row: 14, col: 0 }).formula).toBe('SUM(B2:B11)');
  });

  // Story: Jonathon can open a workbook and save it with no edits so that the file does not change at all
  // Asked: 2026-12-30 · Source: Feature Brief B (B10)
  // Catches: the grid engine's recalculated results (equal to the cached ones) dirtying an unedited file
  it.each(['edge-cases.generated.xlsx', 'xlookup.xlsx', 'FormulaEvalTestData_Copy.xlsx'])('stays unchanged when the engine reports the cached results of %s', file => {
    const before = read(file);
    const document = open(before);
    const results: SpreadsheetEdit[] = document.sheets.filter(s => !s.readOnly).flatMap(s =>
      [...comparator.cells(before, sheetPart(before, s.name))].filter(([, cell]) => cell.formula !== null).map(([ref]) => {
        const [, letters, digits] = /^([A-Z]+)(\d+)$/.exec(ref)!;
        const col = [...letters].reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0) - 1;
        const address = { row: Number(digits) - 1, col };

        return { op: 'set-cell-result' as const, sheetId: s.id, address, value: document.readCell(s.id, address).value };
      }));

    expect(results.length).toBeGreaterThan(0);
    expect(document.apply(results)).toEqual([]);
    const result = document.save();

    expect(result).toMatchObject({ ok: true, unchanged: true });
    if (result.ok) expect(Buffer.from(result.bytes).equals(before)).toBe(true);
  });

  // Story: Jonathon can type a modern formula such as XLOOKUP so that Excel still evaluates it
  // Asked: 2026-12-30 · Source: Feature Brief B (B4)
  // Catches: XLOOKUP written without the _xlfn. prefix, which Excel opens as #NAME?
  it('stores a typed XLOOKUP with the prefix Excel requires', () => {
    const document = open(edgeCases());

    expect(document.apply([setCell(document, 'Data', 14, 0, '=XLOOKUP(2,B2:B11,B2:B11)')])).toEqual([]);
    const after = codecs.saved(document);

    expect(comparator.cells(after, sheetPart(after, 'Data')).get('A15')?.formula).toContain('_xlfn.XLOOKUP(2,B2:B11,B2:B11)');
  });

  // Story: Jonathon keeps leading zeros and 16-digit numbers so that ids and card numbers are not corrupted
  // Asked: 2026-12-30 · Source: Feature Brief B (break-it charter)
  // Catches: typed ids coerced to lossy numbers on save
  it.each(['00123', '4111111111111111', '9007199254740993'])('reads %s back exactly after save', input => {
    const document = open(edgeCases());

    expect(document.apply([setCell(document, 'Data', 14, 0, input)])).toEqual([]);
    const reopened = open(codecs.saved(document));

    expect(codecs.text(reopened.readCell(sheet(reopened, 'Data').id, { row: 14, col: 0 }))).toBe(input);
  });

  // Story: Jonathon can add, rename and reorder sheets so that he can organise a workbook
  // Asked: 2026-12-30 · Source: Feature Brief B (B3)
  // Catches: a sheet operation that is refused, lost on save, or leaves a broken package
  it('adds, renames and reorders sheets', () => {
    const before = edgeCases();
    const document = open(before);

    expect(document.apply([{ op: 'add-sheet', name: 'Extra', index: 3 }])).toEqual([]);
    expect(document.apply([
      { op: 'rename-sheet', sheetId: sheet(document, 'Extra').id, name: 'Rates' },
      { op: 'move-sheet', sheetId: sheet(document, 'Calc Sheet').id, index: 0 },
    ])).toEqual([]);
    const after = codecs.saved(document);

    expect(names(after)).toEqual(['Calc Sheet', 'Data', 'Hidden', 'Rates']);
    expect(comparator.integrityProblems(after)).toEqual(comparator.integrityProblems(before));
  });

  // Story: Jonathon can organise sheets without silently breaking formulas or defined names
  // Asked: 2026-12-30 · Source: Feature Brief B (B3, B4, B9); Epic B manager safety decision 2026-12-31
  // Catches: renaming a referenced sheet corrupting references or changing a refused workbook
  it('refuses renaming Hidden because it is referenced and leaves the workbook unchanged', () => {
    const before = edgeCases();
    const document = open(before);

    expect(document.apply([{ op: 'rename-sheet', sheetId: sheet(document, 'Hidden').id, name: 'Rates' }])).toMatchObject([
      { reason: 'This sheet is referenced by a formula or named range and cannot be renamed safely.' },
    ]);
    const result = document.save();

    expect(result).toMatchObject({ ok: true, unchanged: true });
    if (result.ok) expect(Buffer.from(result.bytes).equals(before)).toBe(true);
    expect(document.sheets.map(s => s.name)).toEqual(['Data', 'Calc Sheet', 'Hidden']);
  });

  // Story: Jonathon cannot create duplicate or empty sheet names or delete every sheet so that the file stays openable
  // Asked: 2026-12-30 · Source: Feature Brief B (B3)
  // Catches: an invalid workbook being written, or part of a refused batch being applied
  it.each([
    ['a duplicate name', (d: SpreadsheetDocument): SpreadsheetEdit[] => [{ op: 'add-sheet', name: 'data', index: 0 }]],
    ['an empty name', (d: SpreadsheetDocument): SpreadsheetEdit[] => [{ op: 'rename-sheet', sheetId: sheet(d, 'Data').id, name: '  ' }]],
    ['a rename onto another sheet', (d: SpreadsheetDocument): SpreadsheetEdit[] => [{ op: 'rename-sheet', sheetId: sheet(d, 'Data').id, name: 'Hidden' }]],
    ['deleting every sheet', (d: SpreadsheetDocument): SpreadsheetEdit[] => d.sheets.map(s => ({ op: 'delete-sheet', sheetId: s.id }))],
  ])('refuses %s and applies nothing', (_case, edits) => {
    const document = open(edgeCases());
    const blocked = document.apply([setCell(document, 'Data', 14, 0, '1'), ...edits(document)]);

    expect(blocked.length).toBeGreaterThan(0);
    expect(document.save()).toMatchObject({ ok: true, unchanged: true });
  });

  // Story: Jonathon can rename or delete a sheet, or insert rows, so that formulas are never silently broken
  // Asked: 2026-12-30 · Source: Feature Brief B (B3, B4, B9)
  // Catches: references still pointing at the old name or old range (refusing the edit is also safe)
  it.each([
    ['renaming a referenced sheet', (d: SpreadsheetDocument): SpreadsheetEdit => ({ op: 'rename-sheet', sheetId: sheet(d, 'Data').id, name: 'Numbers' }), 'SUM(Numbers!B2:B11)'],
    ['inserting a row inside a referenced range', (d: SpreadsheetDocument): SpreadsheetEdit => ({ op: 'insert-rows', sheetId: sheet(d, 'Data').id, index: 3, count: 1 }), 'SUM(Data!B2:B12)'],
  ])('updates references or refuses when %s', (_case, edit, expected) => {
    const document = open(edgeCases());

    if (document.apply([edit(document)]).length) {
      expect(document.save()).toMatchObject({ ok: true, unchanged: true });

      return;
    }
    const reopened = open(codecs.saved(document));

    expect(reopened.readCell(sheet(reopened, 'Calc Sheet').id, { row: 0, col: 0 }).formula).toBe(expected);
  });

  // Story: Jonathon gets a clear refusal for protected, legacy or broken files so that they are never damaged
  // Asked: 2026-12-30 · Source: Feature Brief B (break-it charter)
  // Catches: a crash, a wrong reason, or an unreadable file opened as a blank workbook
  it.each(REFUSE_FIXTURES)('refuses $file', ({ file, reason }) => {
    const bytes = new Uint8Array(read(file, 'refuse'));
    const original = Buffer.from(bytes);
    const result = codecs.codec('xlsx').open(bytes, file);
    const expected: Record<typeof reason, SpreadsheetOpenRefusal['reason'][]> = {
      password:     ['password-protected'],
      'legacy-xls': ['legacy-xls'],
      empty:        ['corrupt', 'not-a-spreadsheet'],
      corrupt:      ['corrupt', 'not-a-spreadsheet'],
    };

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(expected[reason]).toContain(result.refusal.reason);
      expect(result.refusal.message.trim()).not.toBe('');
    }
    expect(Buffer.from(bytes).equals(original)).toBe(true);
  });
});
