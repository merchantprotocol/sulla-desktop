// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom
import { mount } from '@vue/test-utils';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { BrightlineJobsWorkbook } from '../../../Support/Spreadsheets/Database/BrightlineJobsWorkbook';
import { SheetDatabaseLocator } from '../../../Support/Spreadsheets/Database/SheetDatabaseLocator';
import { InMemorySheetDatabase, JOBS, LANES } from '../../../Support/Spreadsheets/Database/InMemorySheetDatabase';
import { SheetViewsLocator } from '../../../Support/Spreadsheets/Database/SheetViewsLocator';
import SheetDatabaseGridPanel from '../../../../../pages/files/spreadsheet/database/SheetDatabaseGridPanel.vue';
import SheetDatabaseRowCard from '../../../../../pages/files/spreadsheet/database/SheetDatabaseRowCard.vue';

import type { SheetDbActor, SheetDbOperation, SheetDbView } from '../../../../../shared/spreadsheet/database/SheetDatabaseContracts';

// @ts-ignore -- import.meta.glob is provided by Vitest
const core = new SheetDatabaseLocator(import.meta.glob('../../../../../shared/spreadsheet/database/**/!(*.spec|*.d|SheetDatabaseContracts).ts', { eager: true }));

// @ts-ignore -- import.meta.glob is provided by Vitest
const views = new SheetViewsLocator(import.meta.glob([
  '../../../../../pages/files/spreadsheet/views/*.{ts,vue}',
  // S4 row-card extraction moves the row card next to the typed grid
  '../../../../../pages/files/spreadsheet/database/SheetDatabaseRowCard.vue',
], { eager: true }));

const PERSON: SheetDbActor = { kind: 'person', id: 'jonathon', name: 'Jonathon' };
const INTERNAL = /_sulla_/i;

/** jsdom has no ResizeObserver (Electron does); the lanes only use it to re-measure their scroll window. */
class InertResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

/** Plays the editor's applyDatabaseOperations: applies to the database and records each call. */
class RecordingRunner {
  readonly calls: SheetDbOperation[][] = [];

  constructor(private readonly database: InMemorySheetDatabase, private readonly accept = true) {}

  readonly run = (operations: readonly SheetDbOperation[]): boolean => {
    this.calls.push([...operations]);
    if (!this.accept) return false;

    return this.database.apply(operations, PERSON).every(result => result.ok);
  };
}

function boardView(overrides: Partial<SheetDbView> = {}): SheetDbView {
  return { id: 'board', name: 'Board', kind: 'board', sheetId: JOBS, filters: [], groupByColumnId: 'col-status', ...overrides };
}

function jobsDatabase(): InMemorySheetDatabase {
  return new InMemorySheetDatabase()
    .addJob('r-heater', 'Water heater swap', 'opt-done')
    .addJob('r-gutter', 'Gutter clean', 'opt-scheduled')
    .addJob('r-fence', 'Fence repair', 'opt-progress')
    .addJob('r-roof', 'Roof inspection', 'opt-scheduled')
    .addJob('r-new', 'Unsorted lead');
}

// Story: Jonathon can click a linked-record chip in the typed grid to inspect the linked row in the docked card.
// Asked: 2026-12-30 · Source: Feature Brief C (C2/C26) and approved mockup linked-record navigation
// Catches: a chip that opens only a visual placeholder, or loses either the linked sheet or row id.
it.skipIf(!core.built)('opens the linked row card with both linked sheet and row ids', async() => {
  let workbook = BrightlineJobsWorkbook.typed(core);
  const customer = workbook.addRow('Customers', { Customer: 'Rosa Delgado' }, PERSON);
  const job = workbook.addRow('Jobs', { Job: 'Water heater replacement' }, PERSON);
  workbook.applyOk([{
    op: 'set-links', sheetId: workbook.sheetId('Jobs'), columnId: workbook.columnId('Jobs', 'Customer'), rowId: job, toRowIds: [customer],
  }], PERSON);
  workbook = workbook.reopen();
  const jobs = workbook.sheetId('Jobs');
  const customers = workbook.sheetId('Customers');
  const wrapper = mount(SheetDatabaseGridPanel, {
    props: {
      database: workbook.db, sheetId: jobs,
      sheets: [{ id: jobs, name: 'Jobs' }, { id: customers, name: 'Customers' }],
      actor: PERSON, revision: 0, applyOperations: () => true,
    },
  });

  await wrapper.find('.database-link-chip').trigger('click');
  const card = wrapper.findComponent(SheetDatabaseRowCard);
  expect(card.exists()).toBe(true);
  expect(card.props('sheetId')).toBe(customers);
  expect(card.props('rowId')).toBe(customer);
});

describe.skipIf(!views.built)('Board moves go through the database layer (C4)', () => {
  let database: InMemorySheetDatabase;
  let runner: RecordingRunner;

  beforeEach(() => {
    database = jobsDatabase();
    runner = new RecordingRunner(database);
  });

  // Story: Jonathon drags a job card from Scheduled to In progress and the file changes
  // Asked: 2026-12-31 · Source: Feature Brief C (C4) · Catches: a drop that changes the screen but writes nothing, or writes twice
  // risk: data accuracy
  it('sends exactly one update-row with the new status option for a move to another lane', () => {
    const moved = views.boardController(database, JOBS, 'col-status', runner.run).move('r-gutter', LANES[1]);

    expect(moved).toBe(true);
    expect(runner.calls).toEqual([[{ op: 'update-row', sheetId: JOBS, rowId: 'r-gutter', values: { 'col-status': 'opt-progress' } }]]);
    expect(database.getRow(JOBS, 'r-gutter')?.values['col-status']).toEqual({ type: 'status', optionId: 'opt-progress', label: 'In progress' });
    expect(database.activity(JOBS, 'r-gutter')).toHaveLength(1);
  });

  // risk: irreversible side effects -- a no-op drop must not create a version
  it('writes nothing when a card is dropped back in its own lane', () => {
    expect(views.boardController(database, JOBS, 'col-status', runner.run).move('r-gutter', LANES[0])).toBe(false);
    expect(runner.calls).toEqual([]);
    expect(database.activity(JOBS)).toEqual([]);
  });

  it('moves a card that has no status yet into a lane', () => {
    expect(views.boardController(database, JOBS, 'col-status', runner.run).move('r-new', LANES[2])).toBe(true);
    expect(runner.calls).toHaveLength(1);
  });

  it('refuses a move for a row that no longer exists, without writing', () => {
    expect(views.boardController(database, JOBS, 'col-status', runner.run).move('r-deleted', LANES[1])).toBe(false);
    expect(runner.calls).toEqual([]);
  });

  it('reports failure when the editor refuses the write (stale or read-only file)', () => {
    const refusing = new RecordingRunner(database, false);

    expect(views.boardController(database, JOBS, 'col-status', refusing.run).move('r-gutter', LANES[1])).toBe(false);
    expect(database.getRow(JOBS, 'r-gutter')?.values['col-status']).toMatchObject({ optionId: 'opt-scheduled' });
  });
});

describe.skipIf(!views.built)('Board lanes group by Status (C3)', () => {
  // Story: the Board shows one lane per Status option with the right cards in each
  // Asked: 2026-12-31 · Source: Feature Brief C (C3) · Catches: cards in the wrong lane, lanes out of order, rows lost
  // risk: data accuracy
  it('puts every row in the lane of its status, lanes in option order, no-status rows kept aside', () => {
    const snapshot = views.boardRows().load(jobsDatabase(), JOBS, boardView());

    expect(snapshot.statusColumn?.id).toBe('col-status');
    expect(snapshot.lanes.map(lane => [lane.option.id, lane.rows.map(row => row.rowId)])).toEqual([
      ['opt-scheduled', ['r-gutter', 'r-roof']],
      ['opt-progress', ['r-fence']],
      ['opt-done', ['r-heater']],
    ]);
    expect(snapshot.unassigned.map(row => row.rowId)).toEqual(['r-new']);
  });

  it('applies the view filters before grouping, so filtered-out rows are on no lane', () => {
    const database = jobsDatabase();
    const snapshot = views.boardRows().load(database, JOBS, boardView({ filters: [{ columnId: 'col-status', op: 'is-not', value: 'opt-done' }] }));

    expect(snapshot.lanes.find(lane => lane.option.id === 'opt-done')?.rows).toEqual([]);
    expect(database.listCalls.at(-1)?.options).toMatchObject({ viewId: 'board', filters: [{ columnId: 'col-status', op: 'is-not', value: 'opt-done' }] });
  });

  it('has no lanes when the table has no Status column', () => {
    const database = new InMemorySheetDatabase(InMemorySheetDatabase.jobColumns().filter(column => column.type !== 'status'));

    expect(views.boardRows().load(database, JOBS, boardView()).lanes).toEqual([]);
  });

  // Paging per lane: each lane paints only a window of cards, so 10,000 rows stay cheap
  // risk: data accuracy -- the window must reach the last card and never skip one
  it('pages each lane through a scroll window that covers the first and last card', () => {
    const virtualizer = views.virtualizer();
    const top = virtualizer.window(0, 620, 10_000);
    const bottom = virtualizer.window(10_000 * virtualizer.rowHeight, 620, 10_000);

    expect(top.start).toBe(0);
    expect(top.end - top.start).toBeLessThan(30);
    expect(bottom.end).toBe(10_000);
    expect(bottom.after).toBe(0);
    expect(virtualizer.window(-50, 620, 3)).toMatchObject({ start: 0, end: 3, before: 0, after: 0 });
  });
});

describe.skipIf(!views.built)('Saved views keep their own filters and sorts (C5)', () => {
  let database: InMemorySheetDatabase;
  let runner: RecordingRunner;
  let counter: number;
  const ids = { next: () => `view-${ ++counter }` };

  beforeEach(() => {
    counter = 0;
    database = jobsDatabase();
    runner = new RecordingRunner(database);
  });

  // Story: Jonathon keeps an "Open jobs" board and a "Done this week" grid, each with its own filter
  // Asked: 2026-12-31 · Source: Feature Brief C (C5) · Catches: one view's filter overwriting another's
  // risk: data accuracy
  it('saves each view through save-view and switching views returns each one with its own filters', () => {
    const controller = views.viewController(database, JOBS, runner.run, ids);
    const open = { ...controller.create('board', 'Open jobs'), filters: [{ columnId: 'col-status', op: 'is-not' as const, value: 'opt-done' }] };
    const done = { ...controller.create('grid', 'Done'), filters: [{ columnId: 'col-status', op: 'is' as const, value: 'opt-done' }], sort: [{ columnId: 'col-job', direction: 'desc' as const }] };

    expect(controller.save(open)).toBe(true);
    expect(controller.save(done)).toBe(true);
    expect(runner.calls.flat().map(operation => operation.op)).toEqual(['save-view', 'save-view']);
    expect(controller.views()).toEqual([open, done]);
    expect(views.viewDataSource(database, open).listRows(JOBS).map(row => row.rowId)).toEqual(['r-gutter', 'r-fence', 'r-roof', 'r-new']);
    expect(views.viewDataSource(database, done).listRows(JOBS).map(row => row.rowId)).toEqual(['r-heater']);
  });

  it('groups a new Board view by the Status column', () => {
    expect(views.viewController(database, JOBS, runner.run, ids).create('board')).toMatchObject({ kind: 'board', sheetId: JOBS, groupByColumnId: 'col-status', filters: [] });
  });

  it('always saves the view onto its own sheet', () => {
    const controller = views.viewController(database, JOBS, runner.run, ids);

    controller.save({ ...controller.create('grid'), sheetId: 'sheet-customers' });

    expect(runner.calls[0]).toEqual([expect.objectContaining({ op: 'save-view', view: expect.objectContaining({ sheetId: JOBS }) })]);
  });

  it('only lists the views of this sheet', () => {
    database.apply([{ op: 'save-view', view: { id: 'other', name: 'Customers', kind: 'grid', sheetId: 'sheet-customers', filters: [] } }], PERSON);

    expect(views.viewController(database, JOBS, runner.run, ids).views()).toEqual([]);
  });

  it('renames with a trimmed name and makes no write for a blank or unchanged name', () => {
    const controller = views.viewController(database, JOBS, runner.run, ids);
    const view = controller.create('grid', 'Open');

    expect(controller.rename(view, '   ')).toBe(false);
    expect(controller.rename(view, 'Open')).toBe(false);
    expect(runner.calls).toEqual([]);
    expect(controller.rename(view, '  Open jobs ')).toBe(true);
    expect(runner.calls[0][0]).toMatchObject({ op: 'save-view', view: { name: 'Open jobs' } });
  });

  it('deletes one view and keeps the others', () => {
    const controller = views.viewController(database, JOBS, runner.run, ids);

    controller.save(controller.create('grid', 'A'));
    controller.save(controller.create('board', 'B'));
    controller.remove('view-1');

    expect(controller.views().map(view => view.name)).toEqual(['B']);
  });

  // risk: data accuracy -- a caller's explicit filter must not be silently replaced by the view's
  it('lets an explicit filter win over the view filter and leaves other sheets untouched', () => {
    const source = views.viewDataSource(database, boardView({ filters: [{ columnId: 'col-status', op: 'is', value: 'opt-done' }] }));

    expect(source.listRows(JOBS, { filters: [{ columnId: 'col-status', op: 'is', value: 'opt-progress' }] }).map(row => row.rowId)).toEqual(['r-fence']);
    source.listRows('sheet-customers');
    expect(database.listCalls.at(-1)?.options).toEqual({});
  });

  it('hides the view hidden fields from the view schema only', () => {
    const source = views.viewDataSource(database, boardView({ hiddenColumnIds: ['col-notes'] }));

    expect(source.schema().tables[0].columns.map(column => column.id)).toEqual(['col-job', 'col-status', 'col-crew']);
    expect(database.schema().tables[0].columns.map(column => column.id)).toContain('col-notes');
  });
});

// Story: Jonathon can preview Calendar, Timeline, or Form without silently saving a view; saving is explicit.
// Asked: 2026-12-30 · Source: Feature Brief C (C29) and approved mockup view switching
// Catches: a view-bar click dispatching save-view before the user chooses Save view.
it.each(['calendar', 'timeline', 'form'] as const)('resolves %s without dispatching save-view', kind => {
  const database = jobsDatabase();
  const runner = new RecordingRunner(database);
  const controller = views.viewController(database, JOBS, runner.run, { next: () => 'view-preview' });

  const resolved = controller.resolveKind(kind);

  expect(resolved.saved).toBe(false);
  expect(resolved.view).toMatchObject({ kind, sheetId: JOBS });
  expect(runner.calls).toEqual([]);
  expect(controller.save(resolved.view!)).toBe(true);
  expect(runner.calls.flat().map(operation => operation.op)).toEqual(['save-view']);
});

describe.skipIf(!views.built || !core.built)('Linked row navigation (C2)', () => {
  // Story: Jonathon can open a linked record, then use “Open in <sheet> sheet” to return to that sheet and row.
  // Asked: 2026-12-30 · Source: Feature Brief C (C2) and approved mockup linked-record navigation
  // Catches: linked-record navigation changing only the docked card, or emitting the wrong sheet/row target.
  it('emits the linked sheet and row when Open in sheet is chosen', async() => {
    let workbook = BrightlineJobsWorkbook.typed(core);
    const customer = workbook.addRow('Customers', { Customer: 'Rosa Delgado' }, PERSON);
    const job = workbook.addRow('Jobs', { Job: 'Water heater replacement' }, PERSON);
    workbook.applyOk([{
      op: 'set-links', sheetId: workbook.sheetId('Jobs'), columnId: workbook.columnId('Jobs', 'Customer'), rowId: job, toRowIds: [customer],
    }], PERSON);
    workbook = workbook.reopen();

    const jobs = workbook.sheetId('Jobs');
    const customers = workbook.sheetId('Customers');
    const wrapper = mount(views.component('SheetDatabaseRowCard', 'SheetDatabaseViewRowCard') as any, {
      props: {
        database: workbook.db, sheetId: jobs, rowId: job,
        sheets: [{ id: jobs, name: 'Jobs' }, { id: customers, name: 'Customers' }],
        actor: PERSON, revision: 0, applyOperations: () => true,
      },
    });

    await wrapper.find('.database-link-chip').trigger('click');
    const open = wrapper.find('.database-row-card-footer button');
    expect(open.exists()).toBe(true);
    expect(open.text()).toContain('Open in Customers sheet');
    await open.trigger('click');

    expect(wrapper.emitted('open-sheet')).toEqual([[customers, customer]]);
    expect(wrapper.emitted('close')).toHaveLength(1);
  });
});

describe.skipIf(!views.built)('Internal _sulla_ columns never reach the user (C3/C9)', () => {
  beforeAll(() => { vi.stubGlobal('ResizeObserver', InertResizeObserver); });
  afterAll(() => { vi.unstubAllGlobals(); });

  // Story: the hidden row-id and link companion columns never show in Grid, Board, filters or row cards
  // Asked: 2026-12-31 · Source: Feature Brief C (C9) · Catches: internal bookkeeping leaking into views where people can edit or filter it
  // risk: data accuracy -- editing a row id or link shadow column would mislink rows
  it('drops _sulla_ columns by id or by name, in any case and with spaces', () => {
    const policy = views.columnPolicy();
    const kept = policy.visible([
      { id: 'col-a', name: 'Job', type: 'text', options: {} },
      { id: 'col-b', name: '  _SULLA_row_id', type: 'text', options: {} },
      { id: '_sulla_link:col-c', name: 'Customer ids', type: 'text', options: {} },
      { id: 'col-d', name: 'Sulla notes', type: 'text', options: {} },
    ]);

    expect(kept.map(column => column.id)).toEqual(['col-a', 'col-d']);
  });

  it('keeps them out of the Grid view schema', () => {
    const columns = views.viewDataSource(jobsDatabase()).schema().tables[0].columns;

    expect(columns.filter(column => INTERNAL.test(column.name) || INTERNAL.test(column.id))).toEqual([]);
  });

  it('keeps them out of Board lanes and cards, and drags a card through one update-row', async() => {
    const database = jobsDatabase();
    const runner = new RecordingRunner(database);
    const wrapper = mount(views.component('SheetBoardView') as any, {
      props: { database, sheetId: JOBS, view: boardView(), actor: PERSON, revision: 0, applyOperations: runner.run },
    });

    expect(wrapper.text()).not.toMatch(INTERNAL);
    expect(wrapper.text()).toContain('Gutter');
    expect(wrapper.findAll('select option').map(option => option.text())).not.toContain('_sulla_row_id');

    const lanes = wrapper.findAll('section.sheet-board-lane');
    const progress = lanes.find(lane => lane.attributes('aria-label')?.startsWith('In progress'));
    const scheduled = lanes.find(lane => lane.attributes('aria-label')?.startsWith('Scheduled'));
    const drop = (rowId: string) => ({ dataTransfer: { getData: () => rowId } });

    await progress!.trigger('drop', drop('r-gutter'));
    await scheduled!.trigger('drop', drop('r-roof'));

    expect(runner.calls).toEqual([[{ op: 'update-row', sheetId: JOBS, rowId: 'r-gutter', values: { 'col-status': 'opt-progress' } }]]);
  });

  // Story: Jonathon can configure filters, sorts, and visible fields without exposing internal database columns.
  // Asked: 2027-01-01 · Source: Epic E frozen feature brief (E2), approved card 03f99a24.
  // Catches: internal IDs leaking into user-configurable view settings after the view editor moves behind the View menu.
  it('keeps them out of the filter, sort and field pickers', async() => {
    const database = jobsDatabase();
    const runner = new RecordingRunner(database);
    const wrapper = mount(views.component('SheetDatabaseViewBar') as any, {
      props: { database, sheetId: JOBS, revision: 0, activeViewId: '', applyOperations: runner.run },
    });

    // The former stacked view bar was removed; open the editor through the component's public action.
    (wrapper.vm as unknown as { openEditor:() => void }).openEditor();
    await wrapper.vm.$nextTick();
    for (const label of ['Add filter', 'Add sort']) {
      await wrapper.findAll('button').find(button => button.text().includes(label))?.trigger('click');
    }

    // The View Settings editor may render as a dialog or inline popover; no internal field is user-visible.
    expect(wrapper.text()).not.toMatch(INTERNAL);
  });

  it('keeps them out of the row card', () => {
    const wrapper = mount(views.component('SheetDatabaseRowCard', 'SheetDatabaseViewRowCard') as any, {
      props: { database: jobsDatabase(), sheetId: JOBS, rowId: 'r-gutter', sheets: [{ id: JOBS, name: 'Jobs' }], actor: PERSON, revision: 0, applyOperations: () => true },
    });

    expect(wrapper.text()).toContain('Gutter clean');
    expect(wrapper.text()).not.toMatch(INTERNAL);
  });
});
