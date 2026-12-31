// SPDX-License-Identifier: GPL-2.0-or-later
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';
import { ZipFile } from 'yazl';

import { CSV_FIXTURES, REFUSE_FIXTURES, XLSX_FIXTURES } from './fixtures/manifest';
import { CsvDialectAssertions } from '../../Support/Spreadsheets/CsvDialectAssertions';
import { OoxmlPackageComparator } from '../../Support/Spreadsheets/OoxmlPackageComparator';
import { CodecLocator } from '../../Support/Spreadsheets/CodecLocator';
import { ZipPackageReader } from '../../Support/Spreadsheets/ZipPackageReader';

import { SeededCsvGenerator } from '../../Support/Spreadsheets/SeededCsvGenerator';

const root = path.join(__dirname, 'fixtures');
const read = (folder: string, file: string) => readFileSync(path.join(root, folder, file));
const comparator = new OoxmlPackageComparator();
const csv = new CsvDialectAssertions();

function pack(parts: Map<string, Buffer>): Promise<Buffer> {
  const zip = new ZipFile();
  const chunks: Buffer[] = [];

  for (const [name, content] of parts) zip.addBuffer(content, name);
  zip.end();

  return new Promise((resolve, reject) => {
    zip.outputStream.on('data', (chunk: Buffer) => chunks.push(chunk));
    zip.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
    zip.outputStream.on('error', reject);
  });
}

// Story: Jonathon can edit and save a workbook knowing nothing in it was silently lost
// Asked: 2026-12-30 · Source: Feature Brief B (B2, B9, B10, B12, break-it charter)
// Catches: a corpus that no longer contains the features the round-trip specs rely on
describe('spreadsheet fidelity corpus', () => {
  it('lists every committed fixture', () => {
    const files = (folder: string) => readdirSync(path.join(root, folder)).sort();

    expect(files('xlsx')).toEqual(XLSX_FIXTURES.map(f => f.file).sort());
    expect(files('refuse')).toEqual(REFUSE_FIXTURES.map(f => f.file).sort());
    expect(files('csv')).toEqual(CSV_FIXTURES.map(f => f.file).sort());
  });

  it.each(XLSX_FIXTURES)('$file contains $covers', ({ file, sheets, proofs }) => {
    const data = read('xlsx', file);
    const parts = comparator.parts(data);

    expect([...parts.keys()].filter(p => /^xl\/worksheets\/[^/]+\.xml$/.test(p) || /^xl\/chartsheets\/[^/]+\.xml$/.test(p)).length).toBeGreaterThanOrEqual(sheets);
    for (const [pattern, text] of proofs) {
      const matching = [...parts].filter(([name]) => pattern.test(name)).map(([, content]) => content.toString('utf8'));
      const found = matching.some(xml => typeof text === 'string' ? xml.includes(text) : text.test(xml));

      expect(found, `${ file }: ${ pattern } ${ text }`).toBe(true);
    }
    expect(comparator.integrityProblems(data)).toEqual([]);
    comparator.compare(data, data).assertOnlyAllowed();
  });

  it('keeps the refuse cases genuinely unreadable as xlsx', () => {
    const cfb = Buffer.from('d0cf11e0a1b11ae1', 'hex');
    const encrypted = read('refuse', 'protected_passtika.xlsx');
    const legacy = read('refuse', 'SampleSS.xls');

    expect(encrypted.subarray(0, 8)).toEqual(cfb);
    expect(encrypted.includes(Buffer.from('EncryptionInfo', 'utf16le'))).toBe(true);
    expect(legacy.subarray(0, 8)).toEqual(cfb);
    expect(legacy.includes(Buffer.from('Workbook', 'utf16le'))).toBe(true);
    expect(read('refuse', 'empty.xlsx')).toHaveLength(0);
    expect(read('refuse', 'truncated-zip.xlsx').subarray(0, 2).toString()).toBe('PK');
    for (const { file } of REFUSE_FIXTURES) expect(() => comparator.parts(read('refuse', file)), file).toThrow();
  });

  it.each(CSV_FIXTURES)('$file has the declared dialect', ({ file, delimiter, rows, columns, ...dialect }) => {
    const data = read('csv', file);
    const records = csv.records(data, delimiter);

    expect(csv.dialect(data)).toEqual(dialect);
    expect(records).toHaveLength(rows);
    expect(records.every(record => record.length === columns)).toBe(true);
  });

  it('builds the same 50,000-row CSV every time', () => {
    const data = new SeededCsvGenerator().generate();

    expect(data.equals(new SeededCsvGenerator().generate())).toBe(true);
    expect(csv.records(data, ',')).toHaveLength(50_000);
  });
});

// Story: Jonathon can edit and save a workbook knowing nothing in it was silently lost
// Asked: 2026-12-30 · Source: Feature Brief B (B2, B9, B10)
// Catches: a round-trip checker that passes a save which dropped or rewrote content
describe('round-trip checkers detect loss', () => {
  const sheet = 'xl/worksheets/sheet1.xml';
  const original = () => read('xlsx', 'edge-cases.generated.xlsx');

  async function mutate(part: string, change: (xml: string) => string): Promise<Buffer> {
    const parts = comparator.parts(original());

    parts.set(part, Buffer.from(change(parts.get(part)!.toString('utf8'))));

    return pack(parts);
  }

  it('ignores zip re-packing and reports a dropped part', async() => {
    const parts = comparator.parts(original());

    comparator.compare(original(), await pack(parts)).assertOnlyAllowed();
    parts.delete('xl/comments/comment1.xml');
    const saved = await pack(parts);

    expect(() => comparator.compare(original(), saved).assertOnlyAllowed({ mayChange: [sheet] })).toThrow('LOST xl/comments/comment1.xml');
    expect(comparator.integrityProblems(saved).join()).toContain('missing xl/comments/comment1.xml');
  });

  it('separates XML re-spelling from a real change', async() => {
    const respelled = await mutate(sheet, xml => xml.replace(/<pane ([^=]+="[^"]*") ([^=]+="[^"]*")/, '<pane $2 $1'));
    const comparison = comparator.compare(original(), respelled);

    expect(comparison.violations()).toEqual([`CHANGED ${ sheet } (bytes only; XML is equivalent)`]);
    expect(comparison.violations({ mayReserialize: [sheet] })).toEqual([]);
  });

  it('pinpoints a lost validation and a flattened formula on an edited sheet', async() => {
    const lost = await mutate(sheet, xml => xml.replace(/<dataValidations[\s\S]*<\/dataValidations>/, ''));
    const flattened = await mutate('xl/worksheets/sheet2.xml', xml => xml.replace(/<f>SUM\(Data!B2:B11\)<\/f><v\s*\/>|<f>SUM\(Data!B2:B11\)<\/f>(<v><\/v>)?/, '<v>55</v>'));

    expect(comparator.changedElements(original(), lost, sheet)).toEqual(['dataValidations']);
    expect(comparator.changedCells(original(), flattened, 'xl/worksheets/sheet2.xml')).toEqual(['A1']);
  });

  it('accepts a one-cell CSV edit and rejects a requoted neighbour or new line endings', () => {
    const before = read('csv', 'quoted-fields.csv');
    const edit = (from: string, to: string) => Buffer.from(before.toString('latin1').replace(from, to), 'latin1');

    csv.assertOnlyCellsChanged(before, edit('"a, b"', '"c, d"'), ',', [{ row: 1, column: 1 }]);
    expect(() => csv.assertOnlyCellsChanged(before, edit('"always quoted"', 'always quoted'), ',', [])).toThrow('r5c1');
    expect(() => csv.assertSameDialect(before, Buffer.from(before.toString('latin1').replace(/\r\n/g, '\n'), 'latin1'))).toThrow('eol crlf -> lf');
    const latin = read('csv', 'windows-1252.csv');

    expect(() => csv.assertSameDialect(latin, Buffer.from(new TextDecoder('windows-1252').decode(latin), 'utf8'))).toThrow('encoding');
  });
});

// @ts-ignore -- import.meta.glob is provided by Vitest
const codecs = new CodecLocator(import.meta.glob('../../../../shared/spreadsheet/ooxml/**/!(*.spec|*.d).ts', { eager: true }));
const rawZip = new ZipPackageReader();
const mergeRange = { start: { row: 100, col: 20 }, end: { row: 100, col: 21 } };
const openWorkbook = (bytes: Buffer) => codecs.open('xlsx', bytes, 'merge.xlsx');

// Story: Jonathon can merge and unmerge XLSX cells without losing Excel features
// Asked: 2026-12-30 · Source: Feature Brief B (B6, B9, B10)
// Catches: merges lost on reload, unmerge dirtying the original, or unrelated ZIP entries rewritten
it.each(XLSX_FIXTURES)('persists a merge in $file and restores original bytes on unmerge', ({ file }) => {
  const before = read('xlsx', file);
  const document = codecs.open(file.endsWith('.xlsm') ? 'xlsm' : 'xlsx', before, file);
  const target = document.sheets.find(s => !s.readOnly && !s.hidden)!;
  const row = target.rowCount + 2;
  const range = { start: { row, col: 0 }, end: { row, col: 1 } };
  const originalMerges = document.getMergedRanges!(target.id);
  expect(document.apply([{ op: 'merge', sheetId: target.id, range }])).toEqual([]);
  const after = codecs.saved(document);
  const reopened = codecs.open(file.endsWith('.xlsm') ? 'xlsm' : 'xlsx', after, file);
  expect(reopened.getMergedRanges!(target.id)).toContainEqual(range);
  const oldParts = comparator.parts(before);
  const newParts = comparator.parts(after);
  expect([...newParts.keys()].sort()).toEqual([...oldParts.keys()].sort());
  const changed = [...oldParts].filter(([name, bytes]) => !bytes.equals(newParts.get(name)!)).map(([name]) => name);
  expect(changed).toHaveLength(1);
  expect(changed[0]).toMatch(/^xl\/worksheets\/[^/]+\.xml$/);
  expect(comparator.changedElements(before, after, changed[0])).toEqual(['mergeCells']);
  const oldRaw = rawZip.rawEntries(before);
  const newRaw = rawZip.rawEntries(after);
  for (const [name, bytes] of oldParts) {
    if (name === changed[0]) continue;
    expect(newParts.get(name), name).toEqual(bytes);
    expect(newRaw.get(name), name).toEqual(oldRaw.get(name));
  }
  expect(document.apply([{ op: 'unmerge', sheetId: target.id, range }])).toEqual([]);
  expect(document.getMergedRanges!(target.id)).toEqual(originalMerges);
  expect(codecs.saved(document)).toEqual(before);
});

// Story: Jonathon cannot accidentally discard cell values by merging or sorting merged cells
// Asked: 2026-12-30 · Source: Feature Brief B (B5, B6)
// Catches: destructive merge or sort accepted instead of refusing atomically
it('refuses populated non-top-left merges and sorting through a merge', () => {
  const before = read('xlsx', 'edge-cases.generated.xlsx');
  const document = openWorkbook(before);
  const sheetId = document.sheets.find(s => !s.readOnly && !s.hidden)!.id;
  expect(document.apply([{ op: 'set-cell', sheetId, address: mergeRange.end, input: 'keep me' }])).toEqual([]);
  const populated = codecs.saved(document);
  expect(document.apply([{ op: 'merge', sheetId, range: mergeRange }]).length).toBeGreaterThan(0);
  expect(codecs.saved(document)).toEqual(populated);
  const clean = openWorkbook(before);
  expect(clean.apply([{ op: 'merge', sheetId, range: mergeRange }])).toEqual([]);
  const merged = codecs.saved(clean);
  expect(clean.apply([{ op: 'sort-rows', sheetId,
    range: { start: mergeRange.start, end: { row: 101, col: 21 } }, order: [101, 100] }]).length).toBeGreaterThan(0);
  expect(codecs.saved(clean)).toEqual(merged);
});

// Story: Jonathon can save merges in a workbook containing Excel filters and existing merges
// Asked: 2026-12-30 · Source: Feature Brief B (B6, B9, B10)
// Catches: invalid worksheet element order or untouched merges changing original bytes
it.each([false, true])('writes merges after autoFilter (existing merge: %s) and restores bytes', async(existing) => {
  const parts = comparator.parts(read('xlsx', 'edge-cases.generated.xlsx'));
  const part = 'xl/worksheets/sheet1.xml';
  const original = parts.get(part)!.toString('utf8')
    .replace(/<mergeCells\b[^>]*>[\s\S]*?<\/mergeCells>/g, '')
    .replace(/<autoFilter\b[^>]*(?:\/>|>[\s\S]*?<\/autoFilter>)/g, '');
  parts.set(part, Buffer.from(original.replace('</sheetData>', '</sheetData><autoFilter ref="A1:B11"/>' + (existing ? '<mergeCells count="1"><mergeCell ref="U90:V90"/></mergeCells>' : ''))));
  const before = await pack(parts);
  const document = openWorkbook(before);
  const sheetId = document.sheets[0].id;
  if (existing) expect(document.getMergedRanges!(sheetId)).toContainEqual({ start: { row: 89, col: 20 }, end: { row: 89, col: 21 } });
  expect(codecs.saved(document)).toEqual(before);
  expect(document.apply([{ op: 'merge', sheetId, range: mergeRange }])).toEqual([]);
  const after = codecs.saved(document);
  const xml = comparator.parts(after).get(part)!.toString('utf8');
  expect(xml.indexOf('<autoFilter')).toBeGreaterThan(-1);
  expect(xml.indexOf('<mergeCells')).toBeGreaterThan(xml.indexOf('<autoFilter'));
  expect(openWorkbook(after).getMergedRanges!(sheetId)).toContainEqual(mergeRange);
  expect(document.apply([{ op: 'unmerge', sheetId, range: mergeRange }])).toEqual([]);
  expect(codecs.saved(document)).toEqual(before);
});
