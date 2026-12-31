// SPDX-License-Identifier: GPL-2.0-or-later
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { AGENT, BrightlineJobsWorkbook, PERSON } from '../../../Support/Spreadsheets/Database/BrightlineJobsWorkbook';
import { SheetDatabaseLocator } from '../../../Support/Spreadsheets/Database/SheetDatabaseLocator';
import { WorkbookPackageInspector } from '../../../Support/Spreadsheets/Database/WorkbookPackageInspector';
import { XLSX_FIXTURES } from '../fixtures/manifest';

import {
  SHEET_DB_ACTIVITY_SHEET, SHEET_DB_ROW_ID_HEADER, SHEET_DB_SCHEMA_SHEET,
} from '../../../../../shared/spreadsheet/database/SheetDatabaseContracts';

// @ts-ignore -- import.meta.glob is provided by Vitest
const core = new SheetDatabaseLocator(import.meta.glob('../../../../../shared/spreadsheet/database/**/!(*.spec|*.d|SheetDatabaseContracts).ts', { eager: true }));
const inspector = new WorkbookPackageInspector();

/** A typed workbook with three jobs, one linked customer and a saved view. */
function filled() {
  let workbook = BrightlineJobsWorkbook.typed(core);
  const acme = workbook.addRow('Customers', { Customer: 'Acme Plumbing' });
  const jobs = ['Water heater swap', 'Gutter clean', 'Fence repair'].map(name => workbook.addRow('Jobs', { Job: name, Status: 'Scheduled', Price: 100 }));

  workbook.applyOk([
    { op: 'set-links', sheetId: workbook.sheetId('Jobs'), columnId: workbook.columnId('Jobs', 'Customer'), rowId: jobs[0], toRowIds: [acme] },
    { op: 'save-view', view: { id: 'board', name: 'Board', kind: 'board', sheetId: workbook.sheetId('Jobs'), filters: [], groupByColumnId: workbook.columnId('Jobs', 'Status') } },
  ]);
  workbook = workbook.reopen();

  return { workbook, acme, jobs };
}

describe.skipIf(!core.built)('Sheet database file format (C9)', () => {
  // Story: Jonathon's typed sheet still opens in Excel or Numbers as a normal workbook
  // Asked: 2026-12-30 · Source: Feature Brief C (C9) and docs/epics/files-sheets-databases.md
  // Catches: a saved typed workbook that Excel has to "repair", or schema sheets a person can unhide
  it('saves a valid workbook with very-hidden schema and activity sheets', () => {
    const { workbook } = filled();
    const states = inspector.sheetStates(workbook.bytes);

    expect(inspector.integrityProblems(workbook.bytes)).toEqual([]);
    expect(states.get(SHEET_DB_SCHEMA_SHEET)).toBe('veryHidden');
    expect(states.get(SHEET_DB_ACTIVITY_SHEET)).toBe('veryHidden');
    expect(states.get('Jobs')).toBe('visible');
    expect(states.get('Customers')).toBe('visible');
  });

  // risk: data accuracy -- the data is ordinary cells a plain reader sees
  it('keeps data as ordinary cells with a hidden row id column', () => {
    const { workbook, jobs } = filled();
    const idCol = workbook.headerCol('Jobs', SHEET_DB_ROW_ID_HEADER);

    expect(workbook.columnTexts('Jobs', 'Job')).toEqual(['Water heater swap', 'Gutter clean', 'Fence repair']);
    expect(workbook.columnTexts('Jobs', 'Status')).toEqual(['Scheduled', 'Scheduled', 'Scheduled']);
    expect(workbook.columnTexts('Jobs', SHEET_DB_ROW_ID_HEADER)).toEqual(jobs);
    expect(inspector.columnHidden(workbook.bytes, 'Jobs', idCol)).toBe(true);
    expect(inspector.columnHidden(workbook.bytes, 'Jobs', workbook.headerCol('Jobs', 'Job'))).toBe(false);
  });

  // risk: data accuracy -- types, links and views come back exactly
  it('returns the identical schema after reopening', () => {
    const { workbook } = filled();
    const again = workbook.reopen().reopen();

    expect(again.db.schema()).toEqual(workbook.db.schema());
    expect(again.db.listRows(again.sheetId('Jobs'))).toEqual(workbook.db.listRows(workbook.sheetId('Jobs')));
  });

  // Story (Epic B rule): opening and reading never changes the file
  // Catches: a database open that rewrites ids or schema and makes a new version on every open
  it('saves an untouched typed workbook byte-identical after every read', () => {
    const { workbook, jobs } = filled();
    const reread = BrightlineJobsWorkbook.open(core, workbook.bytes);
    const jobsSheet = reread.sheetId('Jobs');

    reread.db.schema();
    reread.db.listRows(jobsSheet, { filters: [{ columnId: reread.columnId('Jobs', 'Status'), op: 'is', value: 'Scheduled' }] });
    reread.db.countRows(jobsSheet);
    reread.db.getRow(jobsSheet, jobs[0]);
    reread.db.backLinks(jobsSheet, jobs[0]);
    reread.db.activity(jobsSheet);
    reread.db.check([{ op: 'update-row', sheetId: jobsSheet, rowId: jobs[0], values: reread.values('Jobs', { Notes: 'x' }) }], AGENT);

    const saved = reread.document.save();

    expect(saved).toMatchObject({ ok: true, unchanged: true });
    expect(saved.ok && Buffer.from(saved.bytes).equals(workbook.bytes)).toBe(true);
  });

  // Catches: the database layer touching an ordinary Epic B workbook just by opening it
  it.each(XLSX_FIXTURES.slice(0, 4))('leaves untyped workbook $file byte-identical', ({ file }) => {
    const bytes = readFileSync(path.join(__dirname, '..', 'fixtures', 'xlsx', file));
    const opened = BrightlineJobsWorkbook.codec.open(new Uint8Array(bytes), file);

    if (!opened.ok) throw new Error(opened.refusal.message);
    const db = core.open(opened.document);

    for (const sheet of opened.document.sheets) expect(db.isTable(sheet.id)).toBe(false);
    expect(db.schema().tables).toEqual([]);
    const saved = opened.document.save();

    expect(saved.ok && saved.unchanged && Buffer.from(saved.bytes).equals(bytes)).toBe(true);
  });
});

describe.skipIf(!core.built)('Sheet database row ids survive editing outside Sulla', () => {
  // Story: Jonathon edits the file in Excel and reopens it in Sulla without losing anything
  // Asked: 2026-12-30 · Source: Feature Brief C break-it charter; Epic C plan review (row-id drift)
  // Catches: a row Excel added having no id forever, or opening alone making a new version
  it('assigns an id to a row added in Excel on the first write, not on open', () => {
    const { workbook: start, jobs } = filled();
    const jobsSheet = start.sheetId('Jobs');
    const newRow = start.document.sheets.find(sheet => sheet.id === jobsSheet)!.rowCount;
    let workbook = start.editOutsideSulla([{ op: 'set-cell', sheetId: jobsSheet, address: { row: newRow, col: 0 }, input: 'Walk-in leak' }]);

    expect(workbook.document.save()).toMatchObject({ ok: true, unchanged: true });
    expect(workbook.rows('Jobs').map(row => (row.values[workbook.columnId('Jobs', 'Job')] as { text?: string }).text)).toContain('Walk-in leak');

    workbook.applyOk([{ op: 'update-row', sheetId: jobsSheet, rowId: jobs[1], values: workbook.values('Jobs', { Notes: 'first write' }) }], PERSON);
    workbook = workbook.reopen();
    const ids = workbook.columnTexts('Jobs', SHEET_DB_ROW_ID_HEADER);

    expect(ids).toHaveLength(4);
    expect(ids.every(Boolean)).toBe(true);
    expect(new Set(ids).size).toBe(4);
    expect(ids.slice(0, 3)).toEqual(jobs);
    expect(workbook.reopen().columnTexts('Jobs', SHEET_DB_ROW_ID_HEADER)).toEqual(ids);
  });

  // Catches: a copy-pasted row sharing an id, so an update lands on two rows
  it('repairs a duplicated row id on the next write and logs it in activity', () => {
    const { workbook: start, jobs } = filled();
    const jobsSheet = start.sheetId('Jobs');
    const idCol = start.headerCol('Jobs', SHEET_DB_ROW_ID_HEADER);
    let workbook = start.editOutsideSulla([{ op: 'set-cell', sheetId: jobsSheet, address: { row: start.row('Jobs', jobs[2]).rowIndex, col: idCol }, input: jobs[0] }]);

    workbook.applyOk([{ op: 'update-row', sheetId: jobsSheet, rowId: jobs[1], values: workbook.values('Jobs', { Notes: 'write' }) }], AGENT);
    workbook = workbook.reopen();
    const ids = workbook.columnTexts('Jobs', SHEET_DB_ROW_ID_HEADER);
    const repaired = ids.find(id => !jobs.includes(id));

    expect(new Set(ids).size).toBe(3);
    expect(ids.every(Boolean)).toBe(true);
    expect(repaired).toBeTruthy();
    expect(workbook.db.activity(jobsSheet).some(entry => entry.rowId === repaired || entry.rowId === jobs[0])).toBe(true);
    expect(workbook.db.activity(jobsSheet).length).toBeGreaterThan(start.db.activity(jobsSheet).length + 1);
  });

  // Catches: the id column found by position, so inserting a column in Excel scrambles every row
  it('finds the row id column by its header after columns are inserted in Excel', () => {
    const { workbook: start, jobs, acme } = filled();
    const workbook = start.editOutsideSulla([{ op: 'insert-cols', sheetId: start.sheetId('Jobs'), index: 1, count: 2 }]);

    expect(workbook.rows('Jobs').map(row => row.rowId)).toEqual(jobs);
    expect(workbook.value('Jobs', jobs[0], 'Job')).toEqual({ type: 'text', text: 'Water heater swap' });
    expect(workbook.value('Jobs', jobs[0], 'Customer')).toMatchObject({ type: 'link', rowIds: [acme] });
  });

  // Catches: typed data columns read by position, so a column inserted in Excel shifts every value one cell over
  // risk: data accuracy
  it('reads each typed column by its header after columns are inserted in Excel', () => {
    const { workbook: start, jobs } = filled();
    const workbook = start.editOutsideSulla([{ op: 'insert-cols', sheetId: start.sheetId('Jobs'), index: 1, count: 2 }]);

    expect(workbook.value('Jobs', jobs[2], 'Status')).toMatchObject({ type: 'status', label: 'Scheduled' });
  });
});
