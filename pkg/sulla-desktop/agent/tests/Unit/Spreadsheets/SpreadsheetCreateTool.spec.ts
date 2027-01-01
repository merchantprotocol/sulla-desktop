// SPDX-License-Identifier: GPL-2.0-or-later
/**
 * Story (Jonathon, 2026-12-31, epic #5016): agents can create a new spreadsheet with
 * files/spreadsheet_create. It makes an .xlsx or .csv, with optional sheet names and initial rows,
 * saves it through the normal versioned Files upload, and never overwrites an existing item.
 *
 * Runs the real SpreadsheetAgentService.createSpreadsheet with the real codecs and formula evaluator.
 * Only the Files HTTP hop is in-memory. Its create-only semantics mirror FileContentWriteRoutes, and
 * services/sulla-files/tests/FilesUploadCreateOnly.test.ts proves them against the real server.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { filesToolManifests } from '../../../tools/files/manifests';
import { SpreadsheetA1RangeParser } from '../../../tools/files/spreadsheet/SpreadsheetA1RangeParser';
import { SpreadsheetAgentService, type SpreadsheetFilesPort } from '../../../tools/files/spreadsheet/SpreadsheetAgentService';
import { UniverSpreadsheetFormulaEvaluator } from '../../../tools/files/spreadsheet/UniverSpreadsheetFormulaEvaluator';
import { SpreadsheetCodecRegistry } from '../../../../pages/files/spreadsheet/SpreadsheetCodecRegistry';
import { CsvSpreadsheetCodec } from '../../../../shared/spreadsheet/csv/CsvSpreadsheetCodec';
import { OoxmlSpreadsheetCodec } from '../../../../shared/spreadsheet/ooxml/OoxmlSpreadsheetCodec';
import { InMemorySpreadsheetFiles } from '../../Support/Spreadsheets/InMemorySpreadsheetFiles';
import { OoxmlPackageComparator } from '../../Support/Spreadsheets/OoxmlPackageComparator';

const REPO_ROOT = path.resolve(__dirname, '../../../../../..');
const comparator = new OoxmlPackageComparator();

class CreateBench {
  readonly files = new InMemorySpreadsheetFiles();
  readonly service = new SpreadsheetAgentService(
    this.files.port as unknown as SpreadsheetFilesPort,
    new SpreadsheetCodecRegistry([new CsvSpreadsheetCodec(), new OoxmlSpreadsheetCodec()]),
    new SpreadsheetA1RangeParser(),
    new UniverSpreadsheetFormulaEvaluator(),
  );

  create(fileName: string, format: 'xlsx' | 'csv', sheetNames?: unknown, rows?: unknown, parent = 'Budgets') {
    return this.service.createSpreadsheet('collection-1', parent, fileName, format, sheetNames, rows, {});
  }

  uploads() {
    return this.files.requests.filter(request => request.method === 'PUT');
  }

  async failure(call: Promise<unknown>): Promise<string> {
    const outcome = await call.then(() => undefined, (error: unknown) => error);

    expect(outcome, 'the create must be refused').toBeInstanceOf(Error);

    return (outcome as Error).message;
  }
}

const BUDGET_ROWS = [['Item', 'Amount'], ['Rent', 1200], ['Food', 300], ['Total', '=SUM(B2:B3)']];

describe('files/spreadsheet_create · xlsx', () => {
  // risk: data accuracy — the new workbook reopens with exactly the requested sheets, values and formula
  it('creates an xlsx with sheet_names and initial_rows (incl. a formula) that reopens correctly', async() => {
    const bench = new CreateBench();
    const result = await bench.create('q1-budget', 'xlsx', ['Budget', 'Notes'], BUDGET_ROWS);

    expect(result).toEqual(expect.objectContaining({ file_name: 'q1-budget.xlsx', path: 'Budgets/q1-budget.xlsx' }));
    const stored = bench.files.byPath('Budgets/q1-budget.xlsx')!;

    expect(stored.versions).toHaveLength(1);
    expect(result.file_id).toBe(stored.id);
    expect(result.version_id).toBe(stored.versions[0].id);

    const opened = new OoxmlSpreadsheetCodec().open(stored.versions[0].bytes, 'q1-budget.xlsx');

    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const document = opened.document;

    expect(document.sheets.map(sheet => sheet.name)).toEqual(['Budget', 'Notes']);
    const budget = document.sheets[0].id;
    const cell = (row: number, col: number) => document.readCell(budget, { row, col });

    expect(cell(0, 0).value).toEqual({ kind: 'text', text: 'Item' });
    expect(cell(1, 1).value).toEqual(expect.objectContaining({ kind: 'number', value: 1200 }));
    expect(cell(3, 1).formula).toBe('SUM(B2:B3)');
    // Saved with its computed cache, so cached-value readers (and our own read tool) see 1500.
    expect(cell(3, 1).value).toEqual(expect.objectContaining({ kind: 'number', value: 1500 }));
    expect(comparator.cells(Buffer.from(stored.versions[0].bytes), 'xl/worksheets/sheet1.xml').get('B4')?.value).toBe('n:1500');
    expect(comparator.integrityProblems(Buffer.from(stored.versions[0].bytes))).toEqual([]);
    const workbook = comparator.parts(Buffer.from(stored.versions[0].bytes)).get('xl/workbook.xml')!.toString('utf8');

    expect(workbook).toMatch(/<(?:\w+:)?calcPr\b[^>]*\bfullCalcOnLoad="(?:1|true)"/u);
  });

  // risk: data accuracy — the agent read tool sees the computed total right after creating
  it('reads the created formula back as a number through the agent read tool', async() => {
    const bench = new CreateBench();
    const result = await bench.create('read-back.xlsx', 'xlsx', undefined, BUDGET_ROWS);
    const read = await bench.service.readRange(String(result.file_id), {}, undefined, 'B4');

    expect((read.values as { value: unknown; formula?: string }[][])[0][0]).toEqual(expect.objectContaining({
      formula: '=SUM(B2:B3)',
      value:   expect.objectContaining({ kind: 'number', value: 1500 }),
    }));
  });

  // risk: data accuracy — a spreadsheet an agent creates must be formattable in the grid (B6)
  it('a newly created xlsx accepts formatting (bold, currency) and saves it', async() => {
    const bench = new CreateBench();

    await bench.create('formatted.xlsx', 'xlsx', undefined, BUDGET_ROWS);
    const opened = new OoxmlSpreadsheetCodec().open(bench.files.byPath('Budgets/formatted.xlsx')!.versions[0].bytes, 'formatted.xlsx');

    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const sheetId = opened.document.sheets[0].id;
    const blocked = opened.document.apply([{
      op: 'set-style', sheetId, range: { start: { row: 1, col: 1 }, end: { row: 3, col: 1 } }, style: { bold: true, numberFormat: '$#,##0.00' },
    }]);

    expect(blocked.map(issue => issue.reason)).toEqual([]);
    expect(opened.document.save().ok).toBe(true);
  });

  it('defaults to one sheet named Sheet1 when sheet_names is omitted', async() => {
    const bench = new CreateBench();

    await bench.create('plain.xlsx', 'xlsx');
    const opened = new OoxmlSpreadsheetCodec().open(bench.files.byPath('Budgets/plain.xlsx')!.versions[0].bytes, 'plain.xlsx');

    expect(opened.ok && opened.document.sheets.map(sheet => sheet.name)).toEqual(['Sheet1']);
  });

  // risk: irreversible side effect — bad input must be refused before anything is uploaded
  it.each([
    ['a duplicate sheet name', ['Data', 'Data'], undefined],
    ['an empty sheet_names list', [], undefined],
    ['non-rectangular junk rows', undefined, 'not rows'],
    ['an object cell', undefined, [[{ a: 1 }]]],
  ])('refuses %s and uploads nothing', async(_case, sheetNames, rows) => {
    const bench = new CreateBench();

    await bench.failure(bench.create('bad.xlsx', 'xlsx', sheetNames, rows));
    expect(bench.uploads()).toEqual([]);
    expect(bench.files.all()).toEqual([]);
  });

  it.each(['../escape.xlsx', 'nested/name.xlsx', 'report.xls', 'report.csv'])('refuses the file name %j for an xlsx create', async(name) => {
    const bench = new CreateBench();

    await bench.failure(bench.create(name, 'xlsx'));
    expect(bench.uploads()).toEqual([]);
  });

  // risk: data loss — a parent path must not climb out of Files
  it('refuses a parent path that climbs out of Files', async() => {
    const bench = new CreateBench();

    await bench.failure(bench.create('ok.xlsx', 'xlsx', undefined, undefined, 'Budgets/../../etc'));
    expect(bench.uploads()).toEqual([]);
  });
});

describe('files/spreadsheet_create · csv', () => {
  // risk: data accuracy — CSV has no formulas, so a leading = must be stored exactly as typed
  it('keeps leading "=" values as literal text and says so', async() => {
    const bench = new CreateBench();
    const result = await bench.create('ledger.csv', 'csv', undefined, [['item', 'total'], ['rent', '=SUM(B1:B2)'], ['zip', '00123']]);
    const bytes = bench.files.byPath('Budgets/ledger.csv')!.versions[0].bytes;
    const text = new TextDecoder().decode(bytes);

    expect(text).toContain('=SUM(B1:B2)');
    expect(text).toContain('00123');
    expect(text).not.toMatch(/\b1500\b/u);
    expect(String(result.formula_behavior)).toMatch(/literal/iu);

    const opened = new CsvSpreadsheetCodec().open(bytes, 'ledger.csv');

    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.document.readCell('csv', { row: 1, col: 1 }).formula).toBeUndefined();
    expect(opened.document.readCell('csv', { row: 1, col: 1 }).value).toEqual({ kind: 'text', text: '=SUM(B1:B2)' });
  });

  it('refuses sheet_names for a csv (one sheet only) and uploads nothing', async() => {
    const bench = new CreateBench();

    await bench.failure(bench.create('two.csv', 'csv', ['A', 'B']));
    expect(bench.uploads()).toEqual([]);
  });
});

describe('files/spreadsheet_create · create-only', () => {
  // risk: irreversible write — the upload asks Files for create-only and never a CAS overwrite
  it('uploads once, as create-only, with no base version, through the versioned upload route', async() => {
    const bench = new CreateBench();

    await bench.create('fresh.xlsx', 'xlsx');
    const [upload, ...others] = bench.uploads();

    expect(others).toEqual([]);
    expect(upload.path).toBe('/v1/files/upload');
    expect(upload.query.get('createOnly')).toBe('true');
    expect(upload.query.get('baseVersionId')).toBeNull();
    expect(upload.query.get('path')).toBe('Budgets/fresh.xlsx');
    expect(Number(upload.headers['x-sulla-expected-bytes'])).toBe(upload.bytes?.byteLength);
  });

  // risk: data loss — an existing file is never overwritten
  it('refuses an occupied file path and leaves the existing bytes and history unchanged', async() => {
    const bench = new CreateBench();
    const original = new TextEncoder().encode('keep,me\n1,2\n');
    const existing = bench.files.add('Budgets/taken.csv', original);
    const message = await bench.failure(bench.create('taken.csv', 'csv', undefined, [['new']]));

    expect(message).toMatch(/already exists/iu);
    expect(message).toContain('Budgets/taken.csv');
    expect(existing.versions).toHaveLength(1);
    expect(Buffer.from(existing.versions[0].bytes).equals(Buffer.from(original))).toBe(true);
  });

  it('refuses a path occupied by a folder', async() => {
    const bench = new CreateBench();

    bench.files.addFolder('Budgets/archive.xlsx');
    expect(await bench.failure(bench.create('archive.xlsx', 'xlsx'))).toMatch(/already exists/iu);
    expect(bench.files.all()).toEqual([]);
  });

  // risk: data accuracy — two agents racing to create one file: one wins, the other is told, nothing overwritten
  it('in a create-only race, exactly one create wins and the loser gets "already exists"', async() => {
    const bench = new CreateBench();
    const outcomes = await Promise.allSettled([
      bench.create('race.csv', 'csv', undefined, [['first']]),
      bench.create('race.csv', 'csv', undefined, [['second']]),
    ]);
    const won = outcomes.filter(outcome => outcome.status === 'fulfilled');
    const lost = outcomes.filter((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');

    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(String(lost[0].reason?.message)).toMatch(/already exists/iu);
    const stored = bench.files.byPath('Budgets/race.csv')!;

    expect(stored.versions).toHaveLength(1);
    expect(['first', 'second']).toContain(new TextDecoder().decode(stored.versions[0].bytes).trim());
  });
});

describe('files/spreadsheet_create · registration', () => {
  it('has a manifest whose loader exports the create worker', async() => {
    const manifest = filesToolManifests.find(item => item.name === 'files_spreadsheet_create');

    expect(manifest).toBeDefined();
    expect(manifest!.operationTypes).toContain('create');
    expect(Object.keys(manifest!.schemaDef ?? {})).toEqual(expect.arrayContaining(['path', 'file_name', 'format', 'sheet_names', 'initial_rows']));
    const loaded = await manifest!.loader() as Record<string, unknown>;

    expect(Object.values(loaded).some(value => typeof value === 'function' && /Create/u.test((value as { name: string }).name))).toBe(true);
  });

  it('is in the tool placements and the runtime tool catalog index', () => {
    const placements = JSON.parse(readFileSync(path.join(REPO_ROOT, 'resources/tool-placements.json'), 'utf8')) as Record<string, unknown>;
    const serialized = JSON.stringify(placements);

    expect(serialized).toContain('"files/files_spreadsheet_create"');
    expect(readFileSync(path.join(REPO_ROOT, 'packages/runtime-protocol/src/toolCatalogIndex.generated.ts'), 'utf8'))
      .toMatch(/name: 'files_spreadsheet_create', registryKey: 'files_spreadsheet_create'/u);
  });
});
