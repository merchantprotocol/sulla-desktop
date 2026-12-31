// SPDX-License-Identifier: GPL-2.0-or-later
/**
 * Story D1 (Jonathon, 2026-12-31, live acceptance A + B, ACCEPTANCE B4/B15): when an agent changes
 * an input cell, every formula that depends on it reads back the new total, and the saved
 * workbook carries those new values for any reader that trusts cached values. A formula an agent
 * writes is saved with a value and reads back computed, never "empty". Excel is told to recalculate
 * on open, and parts the edit did not touch stay byte-identical.
 *
 * Runs the real agent tool service (SpreadsheetAgentService + the real CSV/OOXML codecs). Only the
 * Files HTTP hop is replaced by an in-memory Files store that keeps versions and refuses stale saves.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { SpreadsheetA1RangeParser } from '../../../tools/files/spreadsheet/SpreadsheetA1RangeParser';
import { SpreadsheetAgentService, type SpreadsheetFilesPort } from '../../../tools/files/spreadsheet/SpreadsheetAgentService';
import { SpreadsheetCodecRegistry } from '../../../../pages/files/spreadsheet/SpreadsheetCodecRegistry';
import { CsvSpreadsheetCodec } from '../../../../shared/spreadsheet/csv/CsvSpreadsheetCodec';
import { OoxmlSpreadsheetCodec } from '../../../../shared/spreadsheet/ooxml/OoxmlSpreadsheetCodec';
import { InMemorySpreadsheetFiles } from '../../Support/Spreadsheets/InMemorySpreadsheetFiles';
import { OoxmlPackageComparator } from '../../Support/Spreadsheets/OoxmlPackageComparator';

const fixtures = path.join(__dirname, 'fixtures');
const budgetBytes = () => new Uint8Array(readFileSync(path.join(fixtures, 'xlsx', 'simple-monthly-budget.xlsx')));
const SHEET = 'xl/worksheets/sheet1.xml';
const comparator = new OoxmlPackageComparator();

type ReadCell = { value: { kind: string; value?: number; text?: string }; formula?: string; unevaluated?: boolean };

class BudgetWorkbench {
  readonly files = new InMemorySpreadsheetFiles();
  readonly service = new SpreadsheetAgentService(
    this.files.port as unknown as SpreadsheetFilesPort,
    new SpreadsheetCodecRegistry([new CsvSpreadsheetCodec(), new OoxmlSpreadsheetCodec()]),
    new SpreadsheetA1RangeParser(),
  );

  readonly file = this.files.add('Budgets/simple-monthly-budget.xlsx', budgetBytes());

  async read(range: string): Promise<ReadCell[][]> {
    return (await this.service.readRange(this.file.id, {}, undefined, range)).values as ReadCell[][];
  }

  async write(range: string, values: unknown[][]) {
    return this.service.writeRange(this.file.id, {}, this.files.current(this.file.id).id, undefined, range, values);
  }

  numbers(rows: ReadCell[][]): (number | undefined)[][] {
    return rows.map(row => row.map(cell => cell.value.kind === 'number' ? cell.value.value : undefined));
  }

  savedBytes(): Buffer {
    return Buffer.from(this.files.current(this.file.id).bytes);
  }
}

describe('D1 · an agent edit recalculates dependent formulas', () => {
  it('reads the fixture as live acceptance did: income 3750, expenses 2336, net 1414', async() => {
    const bench = new BudgetWorkbench();

    // Guard for the fixture itself, so a changed corpus file can't make the recalc test pass vacuously.
    expect(bench.numbers(await bench.read('E9:G9'))).toEqual([[3750, 2336, 1414]]);
    expect(bench.numbers(await bench.read('C5'))).toEqual([[2500]]);
  });

  // risk: data accuracy — agents act on stale totals
  it('C5 2500 -> 3500 makes E9:G9 read 4750 / 2336 / 2414, not 3750 / 1414', async() => {
    const bench = new BudgetWorkbench();
    const written = await bench.write('C5', [[3500]]);

    expect(written.status).toBe('saved');
    const totals = await bench.read('E9:G9');

    expect(bench.numbers(totals)).toEqual([[4750, 2336, 2414]]);
    // The formulas themselves stay formulas; only the cached value moves.
    expect(totals[0].map(cell => cell.formula)).toEqual(['=TotalMonthlyIncome', '=TotalMonthlyExpenses', '=TotalMonthlyIncome-TotalMonthlyExpenses']);
    expect(totals[0].some(cell => cell.unevaluated)).toBe(false);
  });

  // risk: data accuracy — ratio formulas that divide by a recalculated name
  it('recalculates a ratio that depends on the edited input (H4 = expenses / income)', async() => {
    const bench = new BudgetWorkbench();

    await bench.write('C5', [[3500]]);
    const [[ratio]] = bench.numbers(await bench.read('H4'));

    expect(ratio).toBeCloseTo(2336 / 4750, 10);
  });

  // risk: data accuracy — Quick Look, previews and other agents trust the cached <v>
  it('saves the recalculated values into the file, so any cached-value reader sees 4750 / 2414', async() => {
    const bench = new BudgetWorkbench();

    await bench.write('C5', [[3500]]);
    const cells = comparator.cells(bench.savedBytes(), SHEET);

    expect(cells.get('C5')?.value).toBe('n:3500');
    expect(Number(cells.get('E9')?.value?.replace(/^n:/u, ''))).toBe(4750);
    expect(Number(cells.get('F9')?.value?.replace(/^n:/u, ''))).toBe(2336);
    expect(Number(cells.get('G9')?.value?.replace(/^n:/u, ''))).toBe(2414);
  });

  // risk: data accuracy — Excel must not trust stale caches written by Sulla
  it('marks the saved workbook for a full recalculation when Excel opens it', async() => {
    const bench = new BudgetWorkbench();

    await bench.write('C5', [[3500]]);
    const workbook = comparator.parts(bench.savedBytes()).get('xl/workbook.xml')!.toString('utf8');
    const calcPr = /<(?:\w+:)?calcPr\b[^>]*>/u.exec(workbook)?.[0] ?? '';

    expect(calcPr).toMatch(/\bfullCalcOnLoad="(?:1|true)"/u);
    // The existing calc id is kept, not replaced.
    expect(calcPr).toContain('calcId="171027"');
  });

  // risk: data loss — the fidelity-corpus rule: an edit touches only what it must
  it('leaves every part the edit did not need byte-identical', async() => {
    const bench = new BudgetWorkbench();
    const original = Buffer.from(budgetBytes());

    await bench.write('C5', [[3500]]);
    const saved = bench.savedBytes();

    // The sheet (new input + new cached values) and workbook.xml (calcPr) may change; Excel
    // rebuilds calcChain.xml, so it may be rewritten or dropped. Everything else is untouched:
    // image, chart, tables, customXml, doc props, styles, shared strings, theme.
    comparator.compare(original, saved).assertOnlyAllowed({
      mayChange: [SHEET, 'xl/workbook.xml', 'xl/calcChain.xml'],
      mayRemove: ['xl/calcChain.xml'],
    });
    expect(comparator.changedElements(original, saved, 'xl/workbook.xml').filter(name => name !== 'calcPr')).toEqual([]);
    // Only the input and the formula cells that depend on it changed in the sheet.
    const changed = comparator.changedCells(original, saved, SHEET);

    expect(changed).toContain('C5');
    expect(changed.filter(ref => !['C5', 'E4', 'E9', 'F9', 'G9', 'H4'].includes(ref))).toEqual([]);
    expect(comparator.integrityProblems(saved)).toEqual([]);
  });

  // risk: data accuracy — an agent-written formula must read back computed, not "empty"
  it('saves an agent-written formula with its computed value and reads it back as a number', async() => {
    const bench = new BudgetWorkbench();
    // C5:C7 = 2500 + 1000 + 250 (the income amounts) -> 3750 * 2.
    const written = await bench.write('J2', [['=SUM(C5:C7)*2']]);

    expect(written.status).toBe('saved');
    const [[cell]] = await bench.read('J2');

    expect(cell.formula).toBe('=SUM(C5:C7)*2');
    expect(cell.value).toEqual(expect.objectContaining({ kind: 'number', value: 7500 }));

    const saved = comparator.cells(bench.savedBytes(), SHEET).get('J2');

    expect(saved?.formula).toContain('SUM(C5:C7)*2');
    expect(saved?.value).toBe('n:7500');
  });

  // risk: data accuracy — the write result an agent sees must already be the computed value
  it('returns the computed formula value in the write result itself', async() => {
    const bench = new BudgetWorkbench();
    const written = await bench.write('J3', [['=C6+C7']]);
    const [[cell]] = written.values as ReadCell[][];

    expect(cell.value).toEqual(expect.objectContaining({ kind: 'number', value: 1250 }));
  });

  // risk: data accuracy — a chain of agent edits keeps every dependent current
  it('keeps totals current across two consecutive agent edits (input, then a formula on it)', async() => {
    const bench = new BudgetWorkbench();

    await bench.write('C5', [[3500]]);
    await bench.write('J4', [['=E9-F9']]);
    await bench.write('C6', [[2000]]);

    expect(bench.numbers(await bench.read('E9:G9'))).toEqual([[5750, 2336, 3414]]);
    expect(bench.numbers(await bench.read('J4'))).toEqual([[3414]]);
    expect(bench.files.get(bench.file.id).versions).toHaveLength(4);
  });

  // risk: data accuracy — a recalculation must not hide a stale-version refusal
  it('still refuses a write from a stale version and writes nothing', async() => {
    const bench = new BudgetWorkbench();
    const stale = bench.files.current(bench.file.id).id;

    await bench.write('C5', [[3500]]);
    const refused = await bench.service.writeRange(bench.file.id, {}, stale, undefined, 'C5', [[9999]]);

    expect(refused).toEqual(expect.objectContaining({ status: 'conflict', code: 'VERSION_CONFLICT' }));
    expect(bench.numbers(await bench.read('C5:E9').then(rows => [[rows[0][0]], [rows[4][2]]]))).toEqual([[3500], [4750]]);
  });
});
