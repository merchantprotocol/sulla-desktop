// SPDX-License-Identifier: GPL-2.0-or-later
import { performance } from 'node:perf_hooks';

import { beforeAll, describe, expect, it } from 'vitest';

import { AGENT, BrightlineJobsWorkbook } from '../../../Support/Spreadsheets/Database/BrightlineJobsWorkbook';
import { SheetDatabaseLocator } from '../../../Support/Spreadsheets/Database/SheetDatabaseLocator';

import type { SpreadsheetEdit } from '../../../../../shared/spreadsheet/SpreadsheetContracts';
import type { SheetDbView } from '../../../../../shared/spreadsheet/database/SheetDatabaseContracts';

// @ts-ignore -- import.meta.glob is provided by Vitest
const core = new SheetDatabaseLocator(import.meta.glob('../../../../../shared/spreadsheet/database/**/!(*.spec|*.d|SheetDatabaseContracts).ts', { eager: true }));

describe.skipIf(!core.built)('Sheet database saved views (C5)', () => {
  let workbook: BrightlineJobsWorkbook;
  let rows: Record<string, string>;
  let view: SheetDbView;

  beforeAll(() => {
    workbook = BrightlineJobsWorkbook.typed(core);
    rows = {
      heater: workbook.addRow('Jobs', { Job: 'Water heater swap', Status: 'Done', Start: '2027-01-03', Price: 1250 }),
      gutter: workbook.addRow('Jobs', { Job: 'Gutter clean', Status: 'Scheduled', Start: '2027-01-20', Price: 180 }),
      fence: workbook.addRow('Jobs', { Job: 'Fence repair', Status: 'In progress', Start: '2027-01-10', Price: 640 }),
    };
    const jobs = workbook.sheetId('Jobs');

    view = {
      id: 'open-jobs', name: 'Open jobs', kind: 'board', sheetId: jobs,
      filters: [{ columnId: workbook.columnId('Jobs', 'Status'), op: 'is-not', value: 'Done' }],
      sort: [{ columnId: workbook.columnId('Jobs', 'Start'), direction: 'asc' }],
      hiddenColumnIds: [workbook.columnId('Jobs', 'Notes')],
      groupByColumnId: workbook.columnId('Jobs', 'Status'),
    };
    workbook.applyOk([
      { op: 'save-view', view },
      { op: 'save-view', view: { id: 'calendar', name: 'Calendar', kind: 'calendar', sheetId: jobs, filters: [], dateColumnId: workbook.columnId('Jobs', 'Start') } },
    ]);
    workbook = workbook.reopen();
  });

  // Story: Jonathon saves a filtered view and it is still there when he reopens the file
  // Asked: 2026-12-30 · Source: Feature Brief C (C5)
  // Catches: views or their filters/sort dropped on save
  it('keeps the view with its filters, sort, hidden columns and grouping after reopen', () => {
    expect(workbook.db.schema().views).toEqual(expect.arrayContaining([view]));
    expect(workbook.db.schema().views.map(saved => saved.id).sort()).toEqual(['calendar', 'open-jobs']);
  });

  // risk: data accuracy
  it('lists exactly the rows the saved view selects, in its sort order', () => {
    const listed = workbook.db.listRows(workbook.sheetId('Jobs'), { viewId: 'open-jobs' });

    expect(listed.map(row => row.rowId)).toEqual([rows.fence, rows.gutter]);
    expect(workbook.db.countRows(workbook.sheetId('Jobs'), { viewId: 'open-jobs' })).toBe(2);
  });

  // risk: data accuracy -- the same rows in every view (C3)
  it('reflects an edit in every view at once', () => {
    const edited = BrightlineJobsWorkbook.open(core, workbook.bytes);

    edited.applyOk([{ op: 'update-row', sheetId: edited.sheetId('Jobs'), rowId: rows.heater, values: edited.values('Jobs', { Status: 'Scheduled' }) }], AGENT);
    const reopened = edited.reopen();

    expect(reopened.db.listRows(reopened.sheetId('Jobs'), { viewId: 'open-jobs' }).map(row => row.rowId)).toEqual([rows.heater, rows.fence, rows.gutter]);
    expect(reopened.db.listRows(reopened.sheetId('Jobs'), { viewId: 'calendar' })).toHaveLength(3);
  });

  it('deletes a view and keeps the others', () => {
    const edited = BrightlineJobsWorkbook.open(core, workbook.bytes);

    edited.applyOk([{ op: 'delete-view', viewId: 'calendar' }]);

    expect(edited.reopen().db.schema().views.map(saved => saved.id)).toEqual(['open-jobs']);
  });

  // risk: data accuracy -- filter operators
  it.each([
    [{ op: 'is' as const, column: 'Status', value: 'Done' }, ['heater']],
    [{ op: 'contains' as const, column: 'Job', value: 'clean' }, ['gutter']],
    [{ op: 'before' as const, column: 'Start', value: '2027-01-11' }, ['heater', 'fence']],
    [{ op: 'after' as const, column: 'Start', value: '2027-01-11' }, ['gutter']],
    [{ op: 'empty' as const, column: 'Notes' }, ['heater', 'gutter', 'fence']],
    [{ op: 'not-empty' as const, column: 'Notes' }, []],
  ])('filters %o', (filter, expected) => {
    const listed = workbook.db.listRows(workbook.sheetId('Jobs'), { filters: [{ columnId: workbook.columnId('Jobs', filter.column), op: filter.op, value: filter.value }] });

    expect(listed.map(row => row.rowId).sort()).toEqual(expected.map(key => rows[key]).sort());
  });
});

describe.skipIf(!core.built)('Sheet database column projection (C8)', () => {
  // Story: a read-only page with chosen columns can never read the hidden ones
  // Asked: 2026-12-30 · Source: Feature Brief C (C8)
  // Catches: listRows leaking every column when the caller asked for two (the page bridge relies on it)
  // risk: permissions
  it('returns only the requested columns, even when filtering on another one', () => {
    let workbook = BrightlineJobsWorkbook.typed(core);

    workbook.addRow('Jobs', { Job: 'Water heater swap', Status: 'Done', Price: 1250, Phone: '5551234567', Notes: 'gate code 4411' });
    workbook.addRow('Jobs', { Job: 'Gutter clean', Status: 'Scheduled', Price: 180, Phone: '5559876543', Notes: 'dog in yard' });
    workbook = workbook.reopen();
    const allowed = [workbook.columnId('Jobs', 'Job'), workbook.columnId('Jobs', 'Status')];
    const listed = workbook.db.listRows(workbook.sheetId('Jobs'), {
      columnIds: allowed,
      filters: [{ columnId: workbook.columnId('Jobs', 'Price'), op: 'after', value: 500 }],
    });
    const all = workbook.db.listRows(workbook.sheetId('Jobs'), { columnIds: allowed });

    for (const row of [...listed, ...all]) expect(Object.keys(row.values).every(id => allowed.includes(id))).toBe(true);
    expect(JSON.stringify(all)).not.toContain('gate code');
    expect(JSON.stringify(all)).not.toContain('5551234567');
    expect(all).toHaveLength(2);
  });

  it('pages with offset and limit', () => {
    let workbook = BrightlineJobsWorkbook.typed(core);
    const ids = Array.from({ length: 5 }, (_, index) => workbook.addRow('Jobs', { Job: `Job ${ index }` }));

    workbook = workbook.reopen();

    expect(workbook.db.listRows(workbook.sheetId('Jobs'), { offset: 1, limit: 2 }).map(row => row.rowId)).toEqual(ids.slice(1, 3));
    expect(workbook.db.countRows(workbook.sheetId('Jobs'), { offset: 1, limit: 2 })).toBe(5);
  });
});

describe.skipIf(!core.built)('Sheet database at 10,000 rows (break-it)', () => {
  const ROWS = 10_000;
  let workbook: BrightlineJobsWorkbook;

  beforeAll(() => {
    // An imported 10,000-row sheet: plain cells first (as from Excel), then made a typed table.
    const plain = BrightlineJobsWorkbook.open(core, BrightlineJobsWorkbook.plainBytes(['Status', 'Price']));
    const jobs = plain.sheetId('Jobs');
    const statuses = ['Scheduled', 'In progress', 'Done'];
    const edits: SpreadsheetEdit[] = [];

    for (let row = 1; row <= ROWS; row++) {
      edits.push(
        { op: 'set-cell', sheetId: jobs, address: { row, col: 0 }, input: `Job ${ row }` },
        { op: 'set-cell', sheetId: jobs, address: { row, col: 1 }, input: statuses[row % 3] },
        { op: 'set-cell', sheetId: jobs, address: { row, col: 2 }, input: String(row) },
      );
    }
    const imported = plain.editOutsideSulla(edits);

    imported.applyOk([{ op: 'make-table', sheetId: jobs }]);
    imported.applyOk([
      { op: 'update-column', sheetId: jobs, columnId: imported.columnId('Jobs', 'Status'), patch: { type: 'status', options: { statusOptions: statuses.map(label => ({ id: label, label, color: '#888888' })) } } },
      { op: 'update-column', sheetId: jobs, columnId: imported.columnId('Jobs', 'Price'), patch: { type: 'currency', options: { currency: 'USD' } } },
    ]);
    workbook = imported.reopen();
  }, 60_000);

  // Catches: an O(n^2) filter that freezes the board on a real business's sheet
  it('filters 10,000 rows in under 500 ms', () => {
    const jobs = workbook.sheetId('Jobs');
    const started = performance.now();
    const done = workbook.db.listRows(jobs, { filters: [{ columnId: workbook.columnId('Jobs', 'Status'), op: 'is', value: 'Done' }] });
    const elapsed = performance.now() - started;

    expect(done).toHaveLength(Math.floor(ROWS / 3));
    expect(elapsed).toBeLessThan(500);
    expect(workbook.db.countRows(jobs)).toBe(ROWS);
  });
});
