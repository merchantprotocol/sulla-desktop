// SPDX-License-Identifier: GPL-2.0-or-later
import { beforeEach, describe, expect, it } from 'vitest';

import { AGENT, BrightlineJobsWorkbook } from '../../../Support/Spreadsheets/Database/BrightlineJobsWorkbook';
import { SheetDatabaseLocator } from '../../../Support/Spreadsheets/Database/SheetDatabaseLocator';

import type { SheetDbCellValue } from '../../../../../shared/spreadsheet/database/SheetDatabaseContracts';

// @ts-ignore -- import.meta.glob is provided by Vitest
const core = new SheetDatabaseLocator(import.meta.glob('../../../../../shared/spreadsheet/database/**/!(*.spec|*.d|SheetDatabaseContracts).ts', { eager: true }));
const linkOf = (value: SheetDbCellValue | undefined) => {
  if (value?.type === 'link') return value;
  if (!value || value.type === 'empty') return { type: 'link' as const, rowIds: [] as string[], labels: [] as string[] };
  throw new Error(`Expected a link cell, got ${ JSON.stringify(value) }`);
};

describe.skipIf(!core.built)('Sheet database two-way links (C2)', () => {
  let workbook: BrightlineJobsWorkbook;
  let acme: string;
  let beta: string;
  let heater: string;
  let gutter: string;
  const link = (job: string, customers: string[]) => workbook.applyOk([
    { op: 'set-links', sheetId: workbook.sheetId('Jobs'), columnId: workbook.columnId('Jobs', 'Customer'), rowId: job, toRowIds: customers },
  ], AGENT);

  beforeEach(() => {
    workbook = BrightlineJobsWorkbook.typed(core);
    acme = workbook.addRow('Customers', { Customer: 'Acme Plumbing' });
    beta = workbook.addRow('Customers', { Customer: 'Beta Bakery' });
    heater = workbook.addRow('Jobs', { Job: 'Water heater swap' });
    gutter = workbook.addRow('Jobs', { Job: 'Gutter clean' });
    link(heater, [acme]);
    link(gutter, [acme, beta]);
    workbook = workbook.reopen();
  });

  // Story: Jonathon links a job to a customer and the customer's row shows that job too
  // Asked: 2026-12-30 · Source: Feature Brief C (C2)
  // Catches: one-way links, or back-links lost on save
  it('shows the link on both sides after save and reopen', () => {
    expect(linkOf(workbook.value('Jobs', heater, 'Customer'))).toEqual({ type: 'link', rowIds: [acme], labels: ['Acme Plumbing'] });
    expect(linkOf(workbook.value('Customers', acme, 'Jobs')).rowIds.sort()).toEqual([heater, gutter].sort());
    expect(linkOf(workbook.value('Customers', beta, 'Jobs')).rowIds).toEqual([gutter]);
    expect(workbook.db.backLinks(workbook.sheetId('Customers'), acme)).toEqual(expect.arrayContaining([
      expect.objectContaining({ sheetId: workbook.sheetId('Jobs'), columnId: workbook.columnId('Jobs', 'Customer'), rowIds: expect.arrayContaining([heater, gutter]) }),
    ]));
  });

  // risk: data accuracy -- Excel shows the linked names, not ids
  it('writes the linked rows\' primary text into the cell for Excel', () => {
    expect(BrightlineJobsWorkbook.text(workbook.cell('Jobs', gutter, 'Customer'))).toBe('Acme Plumbing, Beta Bakery');
    expect(BrightlineJobsWorkbook.text(workbook.cell('Jobs', heater, 'Customer'))).toBe('Acme Plumbing');
  });

  // risk: data accuracy -- rollup over the two-way link
  it('counts linked jobs in the Customers rollup', () => {
    expect(workbook.value('Customers', acme, 'Job count')).toEqual({ type: 'rollup', value: 2 });
    expect(workbook.value('Customers', beta, 'Job count')).toEqual({ type: 'rollup', value: 1 });
  });

  // risk: data accuracy -- unlinking from one side updates the other
  it('removes the back-link when a link is cleared', () => {
    link(gutter, [beta]);
    workbook = workbook.reopen();

    expect(linkOf(workbook.value('Customers', acme, 'Jobs')).rowIds).toEqual([heater]);
    expect(BrightlineJobsWorkbook.text(workbook.cell('Jobs', gutter, 'Customer'))).toBe('Beta Bakery');
  });

  // risk: data accuracy
  it('refuses a link to a row that does not exist', () => {
    const operation = { op: 'set-links' as const, sheetId: workbook.sheetId('Jobs'), columnId: workbook.columnId('Jobs', 'Customer'), rowId: heater, toRowIds: ['no-such-row'] };

    expect(workbook.db.check([operation], AGENT)[0].ok).toBe(false);
    expect(linkOf(workbook.value('Jobs', heater, 'Customer')).rowIds).toEqual([acme]);
  });

  // Story: a link to a deleted customer disappears instead of pointing at the wrong row
  // Asked: 2026-12-30 · Source: Feature Brief C break-it charter (a link to a deleted row)
  // Catches: dangling ids left in the schema after a delete in Sulla
  it('prunes links to a row deleted in Sulla', () => {
    workbook.applyOk([{ op: 'delete-row', sheetId: workbook.sheetId('Customers'), rowId: acme }], AGENT);
    workbook = workbook.reopen();

    expect(workbook.db.getRow(workbook.sheetId('Customers'), acme)).toBeNull();
    expect(linkOf(workbook.value('Jobs', heater, 'Customer')).rowIds).toEqual([]);
    expect(linkOf(workbook.value('Jobs', gutter, 'Customer'))).toEqual({ type: 'link', rowIds: [beta], labels: ['Beta Bakery'] });
    expect(BrightlineJobsWorkbook.text(workbook.cell('Jobs', gutter, 'Customer'))).toBe('Beta Bakery');
    expect(JSON.stringify(workbook.db.schema().links)).not.toContain(acme);
  });

  // Catches: deleting a row in Excel shifting every link onto the next customer
  it('never mislinks after a customer row is deleted outside Sulla, and prunes it on the next write', () => {
    const acmeRow = workbook.row('Customers', acme).rowIndex;

    workbook = workbook.editOutsideSulla([{ op: 'delete-rows', sheetId: workbook.sheetId('Customers'), index: acmeRow, count: 1 }]);

    expect(workbook.db.getRow(workbook.sheetId('Customers'), acme)).toBeNull();
    expect(linkOf(workbook.value('Jobs', heater, 'Customer')).labels).not.toContain('Beta Bakery');
    expect(linkOf(workbook.value('Jobs', gutter, 'Customer')).rowIds).toContain(beta);

    workbook.applyOk([{ op: 'update-row', sheetId: workbook.sheetId('Jobs'), rowId: heater, values: workbook.values('Jobs', { Notes: 'touch' }) }], AGENT);
    workbook = workbook.reopen();

    expect(JSON.stringify(workbook.db.schema().links)).not.toContain(acme);
    expect(linkOf(workbook.value('Jobs', heater, 'Customer')).rowIds).toEqual([]);
  });

  // Catches: row ids that live in row positions instead of travelling with the row
  it.each(['Customers', 'Jobs'])('keeps every link on the right row after %s is sorted in Excel', (sheet) => {
    workbook = workbook.reverseSortOutsideSulla(sheet);

    expect(linkOf(workbook.value('Jobs', heater, 'Customer'))).toEqual({ type: 'link', rowIds: [acme], labels: ['Acme Plumbing'] });
    expect(linkOf(workbook.value('Jobs', gutter, 'Customer')).labels.sort()).toEqual(['Acme Plumbing', 'Beta Bakery']);
    expect(workbook.value('Jobs', heater, 'Job')).toEqual({ type: 'text', text: 'Water heater swap' });
    expect(workbook.value('Customers', beta, 'Customer')).toEqual({ type: 'text', text: 'Beta Bakery' });
  });

  // Story: renaming a column that a link or view uses breaks nothing
  // Asked: 2026-12-30 · Source: Feature Brief C break-it charter (renaming a sheet or column a page or link uses)
  it('keeps links and views working after the link column is renamed in Sulla', () => {
    const jobs = workbook.sheetId('Jobs');
    const customer = workbook.columnId('Jobs', 'Customer');

    workbook.applyOk([
      { op: 'save-view', view: { id: 'acme-jobs', name: 'Acme jobs', kind: 'grid', sheetId: jobs, filters: [{ columnId: customer, op: 'contains', value: 'Acme' }] } },
      { op: 'update-column', sheetId: jobs, columnId: customer, patch: { name: 'Client' } },
    ]);
    workbook = workbook.reopen();

    expect(workbook.columnId('Jobs', 'Client')).toBe(customer);
    expect(workbook.headerCol('Jobs', 'Client')).toBeGreaterThanOrEqual(0);
    expect(linkOf(workbook.value('Jobs', heater, 'Client')).rowIds).toEqual([acme]);
    expect(workbook.db.listRows(jobs, { viewId: 'acme-jobs' }).map(row => row.rowId).sort()).toEqual([heater, gutter].sort());
  });

  // Catches: a header renamed in Excel orphaning the column's type and links
  // Whether the schema name should follow the Excel header (or the column go unmapped) is an open product
  // decision; this spec only guards that the link data stays on the right row.
  it('keeps the link on the right row after its column header is renamed in Excel', () => {
    const customer = workbook.columnId('Jobs', 'Customer');

    workbook = workbook.editOutsideSulla([{ op: 'set-cell', sheetId: workbook.sheetId('Jobs'), address: { row: 0, col: workbook.headerCol('Jobs', 'Customer') }, input: 'Client' }]);

    expect(workbook.column('Jobs', customer, true)).toMatchObject({ type: 'link' });
    expect(linkOf(workbook.row('Jobs', heater).values[customer]).rowIds).toEqual([acme]);
  });

  // Catches: renaming the target sheet in Excel breaking the link target
  it('keeps links after the Customers sheet is renamed', () => {
    workbook = workbook.editOutsideSulla([{ op: 'rename-sheet', sheetId: workbook.sheetId('Customers'), name: 'Clients' }]);

    expect(linkOf(workbook.value('Jobs', heater, 'Customer'))).toEqual({ type: 'link', rowIds: [acme], labels: ['Acme Plumbing'] });
    expect(linkOf(workbook.value('Clients', acme, 'Jobs')).rowIds).toContain(heater);
  });
});
