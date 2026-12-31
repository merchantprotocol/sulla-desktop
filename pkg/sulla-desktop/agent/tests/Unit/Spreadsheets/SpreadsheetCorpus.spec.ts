// SPDX-License-Identifier: GPL-2.0-or-later
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';
import { ZipFile } from 'yazl';

import { CSV_FIXTURES, REFUSE_FIXTURES, XLSX_FIXTURES } from './fixtures/manifest';
import { CsvDialectAssertions } from '../../Support/Spreadsheets/CsvDialectAssertions';
import { OoxmlPackageComparator } from '../../Support/Spreadsheets/OoxmlPackageComparator';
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
