// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import { AGENT, BrightlineJobsWorkbook, PERSON } from '../../../Support/Spreadsheets/Database/BrightlineJobsWorkbook';
import { SheetDatabaseLocator } from '../../../Support/Spreadsheets/Database/SheetDatabaseLocator';
import { SheetDatabaseActivityPresenter } from '../../../../../pages/files/spreadsheet/database/SheetDatabaseActivityPresenter';

// @ts-ignore -- import.meta.glob is provided by Vitest
const core = new SheetDatabaseLocator(import.meta.glob('../../../../../shared/spreadsheet/database/**/!(*.spec|*.d|SheetDatabaseContracts).ts', { eager: true }));

function oneJob() {
  let workbook = BrightlineJobsWorkbook.typed(core);
  const job = workbook.addRow('Jobs', { Job: 'Water heater swap', Status: 'Scheduled', Notes: 'start' });

  workbook = workbook.reopen();

  return { workbook, job };
}

describe.skipIf(!core.built)('Sheet database status change (C4)', () => {
  // Story: dragging a card to another Board lane changes its Status and saves it
  // Asked: 2026-12-30 · Source: Feature Brief C (C4)
  // Catches: a lane drop that changes the screen but not the file (no edit, no new version)
  // risk: data accuracy
  it('turns a status change into a cell edit the save writes', () => {
    const { workbook, job } = oneJob();
    const [result] = workbook.applyOk([{ op: 'update-row', sheetId: workbook.sheetId('Jobs'), rowId: job, values: workbook.values('Jobs', { Status: 'Done' }) }], PERSON);
    const statusCol = workbook.headerCol('Jobs', 'Status');
    const rowIndex = workbook.row('Jobs', job).rowIndex;

    // Either cell-write edit is fine (S1 writes typed values with set-cell-value); the target cell is what matters.
    const cellWriteOps: readonly string[] = ['set-cell', 'set-cell-value'];
    const statusWrites = workbook.db.lastEdits().filter(edit => cellWriteOps.includes(edit.op) && 'address' in edit
      && edit.sheetId === workbook.sheetId('Jobs') && edit.address.row === rowIndex && edit.address.col === statusCol);

    expect(statusWrites).toHaveLength(1);
    // The readable-text form of activity values is guarded by the C6 feed spec; here only that the change is recorded.
    expect(result.ok && result.activity).toEqual([expect.objectContaining({ action: 'update', rowId: job, columnId: workbook.columnId('Jobs', 'Status') })]);
    expect(result.ok && result.activity?.[0].after).toContain('Done');
    const saved = workbook.document.save();

    expect(saved).toMatchObject({ ok: true, unchanged: false });
    const reopened = workbook.reopen();

    expect(reopened.value('Jobs', job, 'Status')).toMatchObject({ type: 'status', label: 'Done' });
    expect(BrightlineJobsWorkbook.text(reopened.cell('Jobs', job, 'Status'))).toBe('Done');
  });

  it('makes no edit when the status is set to what it already is', () => {
    const { workbook, job } = oneJob();

    workbook.apply([{ op: 'update-row', sheetId: workbook.sheetId('Jobs'), rowId: job, values: workbook.values('Jobs', { Status: 'Scheduled' }) }], PERSON);

    expect(workbook.document.save()).toMatchObject({ ok: true, unchanged: true });
  });
});

describe.skipIf(!core.built)('Sheet database activity feed (C6)', () => {
  // Story: opening a row shows who changed what, agents included
  // Asked: 2026-12-30 · Source: Feature Brief C (C6)
  // Catches: agent changes missing from the feed, the feed lost on save, or a row card that shows raw stored
  // values. Before/after are stored as JSON by design; the row card reads them through SheetDatabaseActivityPresenter.
  it('records person and agent changes with their names and keeps them after reopen', () => {
    const { workbook: start, job } = oneJob();

    start.applyOk([{ op: 'update-row', sheetId: start.sheetId('Jobs'), rowId: job, values: start.values('Jobs', { Notes: 'by Jonathon' }) }], PERSON);
    start.applyOk([{ op: 'update-row', sheetId: start.sheetId('Jobs'), rowId: job, values: start.values('Jobs', { Status: 'In progress' }) }], AGENT);
    const workbook = start.reopen();
    const feed = workbook.db.activity(workbook.sheetId('Jobs'), job);

    const notes = feed.find(entry => entry.action === 'update' && entry.columnId === workbook.columnId('Jobs', 'Notes'));
    const status = feed.find(entry => entry.action === 'update' && entry.columnId === workbook.columnId('Jobs', 'Status'));
    const presenter = new SheetDatabaseActivityPresenter(workbook.db);

    expect(notes).toMatchObject({ actor: PERSON, rowId: job });
    expect(status).toMatchObject({ actor: AGENT, rowId: job });
    // What the row card shows: readable sentences naming the person or agent, the column and both values.
    const personText = presenter.text(notes!);
    const agentText = presenter.text(status!);

    expect(personText).toMatch(/^Jonathon changed Notes from start to by Jonathon\.?$/);
    expect(agentText).toMatch(/^Sulla changed Status from Scheduled to In progress\.?$/);
    for (const text of [personText, agentText]) expect(text).not.toMatch(/[{}"]|\btype\b/);
    expect(feed.some(entry => entry.action === 'add-row' && entry.actor.kind === 'person')).toBe(true);
    for (const entry of feed) expect(Number.isNaN(Date.parse(entry.at))).toBe(false);
  });

  it('records deletes and links, and limits the feed when asked', () => {
    let workbook = BrightlineJobsWorkbook.typed(core);
    const acme = workbook.addRow('Customers', { Customer: 'Acme Plumbing' }, AGENT);
    const job = workbook.addRow('Jobs', { Job: 'Gutter clean' }, AGENT);
    const extra = workbook.addRow('Jobs', { Job: 'Duplicate' }, AGENT);

    workbook.applyOk([
      { op: 'set-links', sheetId: workbook.sheetId('Jobs'), columnId: workbook.columnId('Jobs', 'Customer'), rowId: job, toRowIds: [acme] },
      { op: 'delete-row', sheetId: workbook.sheetId('Jobs'), rowId: extra },
    ], AGENT);
    workbook = workbook.reopen();
    const jobs = workbook.sheetId('Jobs');

    expect(workbook.db.activity(jobs, job).some(entry => entry.action === 'link')).toBe(true);
    expect(workbook.db.activity(jobs).some(entry => entry.action === 'delete-row' && entry.rowId === extra)).toBe(true);
    expect(workbook.db.activity(jobs, undefined, 1)).toHaveLength(1);
  });
});

describe.skipIf(!core.built)('Sheet database row comments (C9)', () => {
  // Story: Jonathon can comment on a row and the comment remains in its activity feed after reopening the workbook.
  // Asked: 2026-12-30 · Source: Feature Brief C (C9 / row card activity composer)
  // Catches: a comment that only updates the row-card screen, is not versioned, or disappears after reopening.
  it('persists a row comment as activity through save and reopen', () => {
    const { workbook, job } = oneJob();
    const result = workbook.applyOk([
      { op: 'add-comment', sheetId: workbook.sheetId('Jobs'), rowId: job, text: 'Customer confirmed Tuesday access.' },
    ], PERSON);

    expect(result[0]).toMatchObject({ ok: true, activity: [expect.objectContaining({ action: 'comment', rowId: job, actor: PERSON })] });
    expect(workbook.db.activity(workbook.sheetId('Jobs'), job).some(entry => entry.action === 'comment' && entry.after === 'Customer confirmed Tuesday access.')).toBe(true);

    const reopened = workbook.reopen();
    const comment = reopened.db.activity(reopened.sheetId('Jobs'), job).find(entry => entry.action === 'comment');
    expect(comment).toMatchObject({ action: 'comment', rowId: job, actor: PERSON, after: 'Customer confirmed Tuesday access.' });
  });
});

describe.skipIf(!core.built)('Sheet database add-row idempotency (C7)', () => {
  // Story: a quote form submitted twice adds exactly one row
  // Asked: 2026-12-30 · Source: Feature Brief C (C7) and break-it charter (a quote form submitted twice)
  // Catches: a double-click or network retry creating duplicate jobs
  // risk: data accuracy / duplicate submit
  it('adds one row for one requestId, within a batch, across saves and after a replay', () => {
    let workbook = BrightlineJobsWorkbook.typed(core);
    const jobs = workbook.sheetId('Jobs');
    const submit = () => ({ op: 'add-row' as const, sheetId: jobs, values: workbook.values('Jobs', { Job: 'Quote: deck stain' }), requestId: 'quote-form-7f3a' });

    const first = workbook.applyOk([submit(), submit()], AGENT);
    const rowId = first[0].ok ? first[0].rowId : undefined;

    expect(workbook.db.countRows(jobs)).toBe(1);
    expect(first[1].ok && first[1].rowId).toBe(rowId);

    workbook.applyOk([submit()], AGENT);
    expect(workbook.db.countRows(jobs)).toBe(1);

    workbook = workbook.reopen();
    const replay = workbook.applyOk([submit()], AGENT);

    expect(replay[0].ok && replay[0].rowId).toBe(rowId);
    expect(workbook.reopen().db.countRows(jobs)).toBe(1);
  });

  it('adds a second row for a different requestId', () => {
    const workbook = BrightlineJobsWorkbook.typed(core);
    const jobs = workbook.sheetId('Jobs');

    workbook.applyOk([
      { op: 'add-row', sheetId: jobs, values: workbook.values('Jobs', { Job: 'A' }), requestId: 'r-1' },
      { op: 'add-row', sheetId: jobs, values: workbook.values('Jobs', { Job: 'B' }), requestId: 'r-2' },
      { op: 'add-row', sheetId: jobs, values: workbook.values('Jobs', { Job: 'C' }) },
    ], AGENT);

    expect(workbook.reopen().db.countRows(jobs)).toBe(3);
  });
});

describe.skipIf(!core.built)('Sheet database concurrent edits (break-it)', () => {
  // Story: a person and an agent editing the same row at once both keep their change
  // Asked: 2026-12-30 · Source: Feature Brief C break-it charter; Epic C plan review (concurrency)
  // Catches: the later save on a stale copy overwriting the earlier save's cells
  it('replays an agent change onto the newer version and keeps both edits', () => {
    const { workbook: base, job } = oneJob();
    const person = BrightlineJobsWorkbook.open(core, base.bytes);
    const agent = BrightlineJobsWorkbook.open(core, base.bytes);
    const agentOps = [{ op: 'update-row' as const, sheetId: agent.sheetId('Jobs'), rowId: job, values: agent.values('Jobs', { Status: 'Done' }) }];

    person.applyOk([{ op: 'update-row', sheetId: person.sheetId('Jobs'), rowId: job, values: person.values('Jobs', { Notes: 'customer called' }) }], PERSON);
    const newer = person.save();

    agent.applyOk(agentOps, AGENT);
    // The agent's base is stale: it reopens the newer version and replays its operations.
    const replayed = BrightlineJobsWorkbook.open(core, newer);

    replayed.applyOk(agentOps, AGENT);
    const merged = replayed.reopen();

    expect(merged.value('Jobs', job, 'Notes')).toEqual({ type: 'text', text: 'customer called' });
    expect(merged.value('Jobs', job, 'Status')).toMatchObject({ type: 'status', label: 'Done' });
    const feed = merged.db.activity(merged.sheetId('Jobs'), job);

    // Activity value formatting is guarded by the C6 feed spec; here only that both actors' changes are in the feed.
    expect(feed.some(entry => entry.actor.kind === 'person' && !!entry.after?.includes('customer called'))).toBe(true);
    expect(feed.some(entry => entry.actor.kind === 'agent' && !!entry.after?.includes('Done'))).toBe(true);
  });

  it('replays an add-row with the same requestId onto the newer version without a duplicate', () => {
    const { workbook: base } = oneJob();
    const jobs = base.sheetId('Jobs');
    const add = { op: 'add-row' as const, sheetId: jobs, values: base.values('Jobs', { Job: 'Quote: roof' }), requestId: 'quote-roof-1' };
    const first = BrightlineJobsWorkbook.open(core, base.bytes);

    first.applyOk([add], AGENT);
    const replayed = BrightlineJobsWorkbook.open(core, first.save());

    replayed.applyOk([add], AGENT);

    expect(replayed.reopen().db.countRows(jobs)).toBe(2);
  });
});
