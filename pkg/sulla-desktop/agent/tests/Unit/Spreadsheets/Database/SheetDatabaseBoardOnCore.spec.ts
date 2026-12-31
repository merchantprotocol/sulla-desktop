// SPDX-License-Identifier: GPL-2.0-or-later
import { performance } from 'node:perf_hooks';

import { beforeEach, describe, expect, it } from 'vitest';

import { AGENT, BrightlineJobsWorkbook, PERSON, STATUS_OPTIONS } from '../../../Support/Spreadsheets/Database/BrightlineJobsWorkbook';
import { SheetDatabaseLocator } from '../../../Support/Spreadsheets/Database/SheetDatabaseLocator';
import { SheetViewsLocator } from '../../../Support/Spreadsheets/Database/SheetViewsLocator';

import type { SheetDbActor, SheetDbOperation, SheetDbView } from '../../../../../shared/spreadsheet/database/SheetDatabaseContracts';

// @ts-ignore -- import.meta.glob is provided by Vitest
const core = new SheetDatabaseLocator(import.meta.glob('../../../../../shared/spreadsheet/database/**/!(*.spec|*.d|SheetDatabaseContracts).ts', { eager: true }));
// @ts-ignore -- import.meta.glob is provided by Vitest
const views = new SheetViewsLocator(import.meta.glob('../../../../../pages/files/spreadsheet/views/*.ts', { eager: true }));

/**
 * Plays SpreadsheetEditorController.applyDatabaseOperations against the real core: apply as the
 * editor's actor, refuse on any failed result, and save a new version only when the workbook got edits.
 */
class EditorSaveRunner {
  readonly versions: Buffer[] = [];

  constructor(private readonly workbook: BrightlineJobsWorkbook, private readonly actor: SheetDbActor = PERSON) {}

  readonly run = (operations: readonly SheetDbOperation[]): boolean => {
    const before = this.workbook.document.editCount;
    const results = this.workbook.db.apply(operations, this.actor);

    if (results.some(result => !result.ok)) return false;
    if (this.workbook.document.editCount === before) return true;
    this.versions.push(this.workbook.save());

    return true;
  };
}

describe.skipIf(!core.built || !views.built)('Board and saved views on the real database core (C3/C4/C5)', () => {
  let workbook: BrightlineJobsWorkbook;
  let rows: Record<string, string>;
  let runner: EditorSaveRunner;
  let jobs: string;
  let status: string;

  beforeEach(() => {
    workbook = BrightlineJobsWorkbook.typed(core);
    rows = {
      gutter: workbook.addRow('Jobs', { Job: 'Gutter clean', Status: 'Scheduled', Start: '2027-01-20' }),
      fence: workbook.addRow('Jobs', { Job: 'Fence repair', Status: 'In progress', Start: '2027-01-10' }),
      heater: workbook.addRow('Jobs', { Job: 'Water heater swap', Status: 'Done', Start: '2027-01-03' }),
    };
    workbook = workbook.reopen();
    jobs = workbook.sheetId('Jobs');
    status = workbook.columnId('Jobs', 'Status');
    runner = new EditorSaveRunner(workbook);
  });

  // Story: Jonathon drags "Gutter clean" to In progress; the file has one new version and the feed says he did it
  // Asked: 2026-12-31 · Source: Feature Brief C (C4, C6) · Catches: a lane drop that writes nothing, writes twice or loses who did it
  // risk: data accuracy
  it('turns a lane drop into one saved version, one activity entry by the person, and the new status after reopen', () => {
    const moved = views.boardController(workbook.db, jobs, status, runner.run).move(rows.gutter, STATUS_OPTIONS[1]);

    expect(moved).toBe(true);
    expect(runner.versions).toHaveLength(1);
    const reopened = BrightlineJobsWorkbook.open(core, runner.versions[0]);

    expect(reopened.value('Jobs', rows.gutter, 'Status')).toMatchObject({ type: 'status', optionId: 'In progress' });
    const feed = reopened.db.activity(jobs, rows.gutter).filter(entry => entry.columnId === status);

    expect(feed).toHaveLength(1);
    expect(feed[0]).toMatchObject({ actor: PERSON, action: 'update' });
  });

  // risk: irreversible side effects -- no version for a drop into the same lane
  it('saves no version when the card is dropped back in its own lane', () => {
    expect(views.boardController(workbook.db, jobs, status, runner.run).move(rows.gutter, STATUS_OPTIONS[0])).toBe(false);
    expect(runner.versions).toEqual([]);
  });

  it('groups the real rows into Status lanes', () => {
    const snapshot = views.boardRows().load(workbook.db, jobs, { id: 'b', name: 'Board', kind: 'board', sheetId: jobs, filters: [], groupByColumnId: status });

    expect(snapshot.lanes.map(lane => lane.rows.map(row => row.rowId))).toEqual([[rows.gutter], [rows.fence], [rows.heater]]);
  });

  // Story: two saved views with different filters and sorts survive save/reopen and switching between them
  // Asked: 2026-12-31 · Source: Feature Brief C (C5) · Catches: views sharing or losing filters, sort or grouping on reopen
  // risk: data accuracy
  it('keeps each saved view with its own filter and sort after reopen and lists its rows', () => {
    let counter = 0;
    const controller = views.viewController(workbook.db, jobs, runner.run, { next: () => `view-${ ++counter }` });
    const open: SheetDbView = { ...controller.create('board', 'Open jobs'), filters: [{ columnId: status, op: 'is-not', value: 'Done' }], sort: [{ columnId: workbook.columnId('Jobs', 'Start'), direction: 'asc' }] };
    const done: SheetDbView = { ...controller.create('grid', 'Done'), filters: [{ columnId: status, op: 'is', value: 'Done' }], hiddenColumnIds: [workbook.columnId('Jobs', 'Notes')] };

    expect(controller.save(open)).toBe(true);
    expect(controller.save(done)).toBe(true);
    const reopened = BrightlineJobsWorkbook.open(core, runner.versions.at(-1)!);
    const saved = views.viewController(reopened.db, jobs, () => false).views();

    expect(saved).toEqual([open, done]);
    expect(views.viewDataSource(reopened.db, open).listRows(jobs).map(row => row.rowId)).toEqual([rows.fence, rows.gutter]);
    expect(views.viewDataSource(reopened.db, done).listRows(jobs).map(row => row.rowId)).toEqual([rows.heater]);
    expect(views.viewDataSource(reopened.db, done).schema().tables.find(table => table.sheetId === jobs)?.columns.map(column => column.name)).not.toContain('Notes');
  });

  // risk: data accuracy -- the hidden row id and link companions are never offered to people
  it('shows no _sulla_ column through the view layer of a real linked workbook', () => {
    const names = views.viewDataSource(workbook.db).schema().tables.flatMap(table => table.columns.flatMap(column => [column.id, column.name]));

    expect(names.filter(name => /_sulla_/i.test(name))).toEqual([]);
  });

  it('lets an agent move a card too, and the feed names the agent', () => {
    const agentRunner = new EditorSaveRunner(workbook, AGENT);

    views.boardController(workbook.db, jobs, status, agentRunner.run).move(rows.fence, STATUS_OPTIONS[2]);

    expect(workbook.db.activity(jobs, rows.fence).find(entry => entry.columnId === status)?.actor).toEqual(AGENT);
  });

  // Break-it: a 10,000-row Board loads its lanes in under 500 ms (the provider reads the whole filtered list)
  it('loads Board lanes for 10,000 rows in under 500 ms', () => {
    const big = BrightlineJobsWorkbook.typed(core);

    big.applyOk(Array.from({ length: 10_000 }, (_, index) => ({
      op: 'add-row', sheetId: big.sheetId('Jobs'),
      values: big.values('Jobs', { Job: `Job ${ index }`, Status: STATUS_OPTIONS[index % 3].id }),
    }) as SheetDbOperation));
    const view: SheetDbView = { id: 'b', name: 'Board', kind: 'board', sheetId: big.sheetId('Jobs'), filters: [{ columnId: big.columnId('Jobs', 'Status'), op: 'is-not', value: 'Done' }] };
    const started = performance.now();
    const snapshot = views.boardRows().load(big.db, big.sheetId('Jobs'), view);
    const elapsed = performance.now() - started;

    expect(snapshot.lanes.map(lane => lane.rows.length)).toEqual([3334, 3333, 0]);
    expect(elapsed).toBeLessThan(500);
  });
});
