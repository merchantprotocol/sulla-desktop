// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SpreadsheetDocument, SpreadsheetEdit } from '../SpreadsheetContracts';
import { OoxmlSpreadsheetCodec } from '../ooxml/OoxmlSpreadsheetCodec';
import type { SheetDbColumn, SheetDbOperation, SheetDbResult, SheetDbSchema, SheetDbStatusOption } from './SheetDatabaseContracts';
import { WorkbookSheetDatabaseOpener } from './WorkbookSheetDatabaseOpener';

interface ExampleCustomer { id: string; name: string; phone: string; email: string; address: string; since: string }
interface ExampleCrew { id: string; name: string; role: string; phone: string }
interface ExampleJob { id: number; name: string; status: string; owner: string; customer: string; crew: string; due: string; photos: number; price: number | null; done: boolean }

/** Builds a realistic Brightline workbook through the same codec and database APIs as production. */
export class SheetDbExampleWorkbookBuilder {
  private readonly statuses: SheetDbStatusOption[] = [
    { id: 'new', label: 'New request', color: 'gray' }, { id: 'quoted', label: 'Quoted', color: 'orange' },
    { id: 'sched', label: 'Scheduled', color: 'blue' }, { id: 'prog', label: 'In progress', color: 'purple' },
    { id: 'hold', label: 'On hold', color: 'red' }, { id: 'done', label: 'Done', color: 'green' },
  ];

  constructor(
    private readonly codec = new OoxmlSpreadsheetCodec(),
    private readonly opener = new WorkbookSheetDatabaseOpener(),
  ) {}

  build(): Uint8Array {
    const opened = this.codec.open(this.codec.create('xlsx'), 'Brightline Jobs.xlsx');

    if (!opened.ok) throw new Error(`Unable to create Brightline workbook: ${ opened.refusal.message }`);
    const jobsSheetId = opened.document.sheets[0]?.id;

    if (!jobsSheetId) throw new Error('The empty workbook did not contain its first worksheet');
    const setup: SpreadsheetEdit[] = [
      { op: 'rename-sheet', sheetId: jobsSheetId, name: 'Jobs' },
      { op: 'add-sheet', name: 'Customers', index: 1, sheetId: '2' },
      { op: 'add-sheet', name: 'Crew', index: 2, sheetId: '3' },
      ...this.headerEdits(jobsSheetId, ['Job', 'Status', 'Owner', 'Due', 'Photos', 'Price', 'Done']),
      ...this.headerEdits('2', ['Name', 'Phone', 'Email', 'Address', 'Customer since']),
      ...this.headerEdits('3', ['Name', 'Role', 'Phone']),
    ];
    this.assertEdits(opened.document.apply(setup), 'Unable to create example sheets and headers');
    const database = this.opener.open(opened.document);
    this.assertResults(database.apply([
      { op: 'make-table', sheetId: jobsSheetId }, { op: 'make-table', sheetId: '2' }, { op: 'make-table', sheetId: '3' },
    ], { kind: 'agent', id: 'sheet-db-example', name: 'Sulla example builder' }), 'Unable to create example tables');
    const schema = database.schema();
    const jobs = this.table(schema, jobsSheetId);
    const customers = this.table(schema, '2');
    const crew = this.table(schema, '3');
    const jobColumns = this.columnsByName(jobs);
    const customerColumns = this.columnsByName(customers);
    const crewColumns = this.columnsByName(crew);

    this.assertResults(database.apply([
      { op: 'update-column', sheetId: jobsSheetId, columnId: this.column(jobColumns, 'Status').id, patch: { type: 'status', options: { statusOptions: this.statuses } } },
      { op: 'update-column', sheetId: jobsSheetId, columnId: this.column(jobColumns, 'Owner').id, patch: { type: 'person' } },
      { op: 'update-column', sheetId: jobsSheetId, columnId: this.column(jobColumns, 'Due').id, patch: { type: 'date' } },
      { op: 'update-column', sheetId: jobsSheetId, columnId: this.column(jobColumns, 'Photos').id, patch: { type: 'files' } },
      { op: 'update-column', sheetId: jobsSheetId, columnId: this.column(jobColumns, 'Price').id, patch: { type: 'currency', options: { currency: 'USD', decimals: 2 } } },
      { op: 'update-column', sheetId: jobsSheetId, columnId: this.column(jobColumns, 'Done').id, patch: { type: 'checkbox' } },
      { op: 'update-column', sheetId: '2', columnId: this.column(customerColumns, 'Phone').id, patch: { type: 'contact', options: { contactKind: 'phone' } } },
      { op: 'update-column', sheetId: '2', columnId: this.column(customerColumns, 'Email').id, patch: { type: 'contact', options: { contactKind: 'email' } } },
      { op: 'update-column', sheetId: '2', columnId: this.column(customerColumns, 'Customer since').id, patch: { type: 'date' } },
      { op: 'update-column', sheetId: '3', columnId: this.column(crewColumns, 'Phone').id, patch: { type: 'contact', options: { contactKind: 'phone' } } },
    ], { kind: 'agent', id: 'sheet-db-example', name: 'Sulla example builder' }), 'Unable to set example column types');

    const customerLink = this.singleResult(database.apply([{
      op: 'add-column', sheetId: jobsSheetId, column: { name: 'Customer', type: 'link', options: { linkTargetSheetId: '2', allowMultiple: false } },
    }], { kind: 'agent', id: 'sheet-db-example', name: 'Sulla example builder' }), 'Unable to add customer links').columnId;
    const crewLink = this.singleResult(database.apply([{
      op: 'add-column', sheetId: jobsSheetId, column: { name: 'Crew', type: 'link', options: { linkTargetSheetId: '3', allowMultiple: false } },
    }], { kind: 'agent', id: 'sheet-db-example', name: 'Sulla example builder' }), 'Unable to add crew links').columnId;
    const linkedSchema = database.schema();
    const customerBackLink = this.column(linkedSchema.tables.find(table => table.sheetId === '2')?.columns ?? [], 'Jobs');
    const crewBackLink = this.column(linkedSchema.tables.find(table => table.sheetId === '3')?.columns ?? [], 'Jobs');
    const priceColumnId = this.column(this.columnsByName(this.table(linkedSchema, jobsSheetId)), 'Price').id;
    const lifetimeColumn = this.singleResult(database.apply([{
      op: 'add-column', sheetId: '2', column: {
        name: 'Lifetime value', type: 'rollup', options: {
          rollupLinkColumnId: customerBackLink.id, rollupTargetColumnId: priceColumnId, rollupAggregate: 'sum',
        },
      },
    }], { kind: 'agent', id: 'sheet-db-example', name: 'Sulla example builder' }), 'Unable to add customer lifetime rollup').columnId;
    const linkedJobs = this.jobs();
    const customerRows = this.customers();
    const crewRows = this.crew();
    const actor = { kind: 'agent' as const, id: 'sheet-db-example', name: 'Sulla example builder' };
    const customerIds = new Map<string, string>();
    const crewIds = new Map<string, string>();
    const jobIds = new Map<number, string>();

    this.assertResults(database.apply(customerRows.map(customer => ({
      op: 'add-row', sheetId: '2', values: {
        [this.column(customerColumns, 'Name').id]: customer.name,
        [this.column(customerColumns, 'Phone').id]: customer.phone,
        ...(customer.email ? { [this.column(customerColumns, 'Email').id]: customer.email } : {}),
        [this.column(customerColumns, 'Address').id]: customer.address,
        [this.column(customerColumns, 'Customer since').id]: customer.since,
      },
    } as SheetDbOperation)), actor), 'Unable to add example customers').forEach((result, index) => customerIds.set(customerRows[index]?.id ?? '', result.rowId ?? ''));
    this.assertResults(database.apply(crewRows.map(member => ({
      op: 'add-row', sheetId: '3', values: {
        [this.column(crewColumns, 'Name').id]: member.name,
        [this.column(crewColumns, 'Role').id]: member.role,
        [this.column(crewColumns, 'Phone').id]: member.phone,
      },
    } as SheetDbOperation)), actor), 'Unable to add example crew').forEach((result, index) => crewIds.set(crewRows[index]?.id ?? '', result.rowId ?? ''));
    const currentSchema = database.schema();
    const currentJobsColumns = this.columnsByName(this.table(currentSchema, jobsSheetId));

    this.assertResults(database.apply(linkedJobs.map(job => ({
      op: 'add-row', sheetId: jobsSheetId, values: {
        [this.column(currentJobsColumns, 'Job').id]: `${ job.id } ${ job.name }`,
        [this.column(currentJobsColumns, 'Status').id]: job.status,
        [this.column(currentJobsColumns, 'Owner').id]: job.owner,
        [this.column(currentJobsColumns, 'Due').id]: job.due || null,
        [this.column(currentJobsColumns, 'Photos').id]: job.photos ? [`/Brightline/Jobs/${ job.id }/Photos`] : [],
        [this.column(currentJobsColumns, 'Price').id]: job.price,
        [this.column(currentJobsColumns, 'Done').id]: job.done,
      },
    } as SheetDbOperation)), actor), 'Unable to add example jobs').forEach((result, index) => jobIds.set(linkedJobs[index]?.id ?? 0, result.rowId ?? ''));
    this.assertResults(database.apply(linkedJobs.flatMap(job => {
      const jobRowId = jobIds.get(job.id);
      const customerRowId = customerIds.get(job.customer);
      const crewRowId = crewIds.get(job.crew);

      if (!jobRowId || !customerRowId || !crewRowId) throw new Error(`Missing example link target for job ${ job.id }`);
      return [
        { op: 'set-links', sheetId: jobsSheetId, columnId: customerLink ?? '', rowId: jobRowId, toRowIds: [customerRowId] },
        { op: 'set-links', sheetId: jobsSheetId, columnId: crewLink ?? '', rowId: jobRowId, toRowIds: [crewRowId] },
      ];
    }), actor), 'Unable to link example jobs');
    const afterLinks = database.schema();
    const statusColumnId = this.column(this.columnsByName(this.table(afterLinks, jobsSheetId)), 'Status').id;

    this.assertResults(database.apply([{
      op: 'save-view', view: {
        id: 'brightline-board', name: 'Board by status', kind: 'board', sheetId: jobsSheetId, filters: [],
        groupByColumnId: statusColumnId, sort: [{ columnId: this.column(this.columnsByName(this.table(afterLinks, jobsSheetId)), 'Due').id, direction: 'asc' }],
      },
    }], actor), 'Unable to save the example board view');
    if (!lifetimeColumn || !customerBackLink.id || !crewBackLink.id) throw new Error('Example linked columns were not created');

    const saved = opened.document.save();

    if (!saved.ok) throw new Error(saved.blocked[0]?.reason ?? 'Unable to save the Brightline workbook');
    return saved.bytes;
  }

  private headerEdits(sheetId: string, names: string[]): SpreadsheetEdit[] {
    return names.map((name, col) => ({ op: 'set-cell-value', sheetId, address: { row: 0, col }, value: { kind: 'text', text: name } }));
  }

  private table(schema: SheetDbSchema, sheetId: string) {
    const table = schema.tables.find(item => item.sheetId === sheetId);

    if (!table) throw new Error(`Example table ${ sheetId } was not created`);
    return table;
  }

  private columnsByName(table: SheetDbSchema['tables'][number]): SheetDbColumn[] { return table.columns; }

  private column(columns: readonly SheetDbColumn[], name: string): SheetDbColumn {
    const column = columns.find(item => item.name === name);

    if (!column) throw new Error(`Example column ${ name } was not created`);
    return column;
  }

  private singleResult(results: ReturnType<ReturnType<WorkbookSheetDatabaseOpener['open']>['apply']>, message: string) {
    const result = results[0];

    if (!result?.ok) throw new Error(result && !result.ok ? result.reason : message);
    return result;
  }

  private assertResults(results: ReturnType<ReturnType<WorkbookSheetDatabaseOpener['open']>['apply']>, message: string): Extract<SheetDbResult, { ok: true }>[] {
    const failure = results.find(result => !result.ok);

    if (failure && !failure.ok) throw new Error(failure.reason || message);
    return results.filter((result): result is Extract<SheetDbResult, { ok: true }> => result.ok);
  }

  private assertEdits(blocked: ReturnType<SpreadsheetDocument['apply']>, message: string): void {
    if (blocked.length) throw new Error(blocked[0]?.reason ?? message);
  }

  private customers(): ExampleCustomer[] {
    return [
      { id: 'c1', name: 'Rosa Delgado', phone: '(503) 555-0148', email: 'rosa.delgado@fastmail.com', address: '2218 SE Ankeny St', since: '2024-03-11' },
      { id: 'c2', name: 'Henrik & Lise Aalto', phone: '(503) 555-0192', email: 'aalto.home@gmail.com', address: '731 NE Going St', since: '2025-06-02' },
      { id: 'c3', name: 'Okafor Family Dental', phone: '(503) 555-0117', email: 'office@okaforfamilydental.com', address: '4410 N Interstate Ave, Suite 3', since: '2023-09-20' },
      { id: 'c4', name: 'Priya Venkataraman', phone: '(971) 555-0163', email: 'priya.v@outlook.com', address: '1905 SW Vista Ave, Apt 12', since: '2026-02-14' },
      { id: 'c5', name: 'Tom Becker', phone: '(503) 555-0175', email: '', address: '8820 SE Foster Rd', since: '2025-11-30' },
      { id: 'c6', name: 'Marguerite Ostrowski-Lane', phone: '(971) 555-0130', email: 'm.ostrowskilane@protonmail.com', address: '3127 NE Klickitat St', since: '2024-08-07' },
      { id: 'c7', name: 'Calvin Reyes', phone: '(503) 555-0109', email: 'calreyes@icloud.com', address: '5506 N Michigan Ave', since: '2026-10-19' },
      { id: 'c8', name: 'Northgate Condos HOA', phone: '(503) 555-0186', email: 'board@northgatecondos.org', address: '1200 NW Marshall St', since: '2022-05-01' },
    ];
  }

  private crew(): ExampleCrew[] {
    return [
      { id: 'ana', name: 'Ana Ruiz', role: 'Plumbing lead', phone: '(503) 555-0121' },
      { id: 'marcus', name: 'Marcus Bell', role: 'Electrician', phone: '(503) 555-0138' },
      { id: 'dee', name: 'Dee Okonkwo', role: 'HVAC tech', phone: '(971) 555-0144' },
      { id: 'tyler', name: 'Tyler Vance', role: 'Apprentice', phone: '(503) 555-0156' },
      { id: 'sulla', name: 'Sulla', role: 'Agent · quotes, reminders, new requests', phone: '' },
    ];
  }

  private jobs(): ExampleJob[] {
    return [
      { id: 1031, name: 'Shower valve replacement', status: 'Done', owner: 'Tyler Vance', customer: 'c1', crew: 'tyler', due: '2026-11-14', photos: 2, price: 655, done: true },
      { id: 1039, name: 'Hose bib replacement', status: 'Done', owner: 'Ana Ruiz', customer: 'c4', crew: 'ana', due: '2026-12-29', photos: 1, price: 145, done: true },
      { id: 1041, name: 'Water heater replacement', status: 'Scheduled', owner: 'Ana Ruiz', customer: 'c1', crew: 'ana', due: '2027-01-05', photos: 2, price: 1840, done: false },
      { id: 1042, name: 'Kitchen sink leak', status: 'In progress', owner: 'Ana Ruiz', customer: 'c4', crew: 'ana', due: '2026-12-30', photos: 3, price: 285, done: false },
      { id: 1043, name: 'Panel upgrade to 200A', status: 'Quoted', owner: 'Marcus Bell', customer: 'c2', crew: 'marcus', due: '2027-01-12', photos: 1, price: 3475, done: false },
      { id: 1044, name: 'Furnace not igniting', status: 'Done', owner: 'Dee Okonkwo', customer: 'c6', crew: 'dee', due: '2026-12-28', photos: 4, price: 412.5, done: true },
      { id: 1045, name: 'Backflow test (annual)', status: 'Scheduled', owner: 'Ana Ruiz', customer: 'c3', crew: 'ana', due: '2026-12-31', photos: 0, price: 165, done: false },
      { id: 1046, name: 'Add GFCI outlets, garage', status: 'Scheduled', owner: 'Marcus Bell', customer: 'c5', crew: 'marcus', due: '2027-01-02', photos: 0, price: 540, done: false },
      { id: 1047, name: 'Heat pump tune-up, 6 units', status: 'New request', owner: 'Sulla', customer: 'c8', crew: 'dee', due: '', photos: 0, price: null, done: false },
      { id: 1048, name: 'Toilet rebuild, upstairs', status: 'Done', owner: 'Tyler Vance', customer: 'c1', crew: 'tyler', due: '2026-12-29', photos: 1, price: 220, done: true },
      { id: 1049, name: 'Gutter cleaning', status: 'Quoted', owner: 'Sulla', customer: 'c7', crew: 'tyler', due: '2027-01-04', photos: 2, price: 380, done: false },
      { id: 1050, name: 'Re-pipe crawl space in PEX', status: 'Quoted', owner: 'Ana Ruiz', customer: 'c2', crew: 'ana', due: '2027-01-08', photos: 5, price: 6920, done: false },
      { id: 1051, name: 'Thermostat swap (3 units)', status: 'In progress', owner: 'Dee Okonkwo', customer: 'c8', crew: 'dee', due: '2026-12-31', photos: 0, price: 735, done: false },
      { id: 1052, name: 'Garbage disposal install', status: 'Scheduled', owner: 'Ana Ruiz', customer: 'c7', crew: 'ana', due: '2027-01-02', photos: 0, price: 310, done: false },
      { id: 1053, name: 'Sump pump alarm', status: 'On hold', owner: 'Tyler Vance', customer: 'c5', crew: 'tyler', due: '2026-12-23', photos: 1, price: 190, done: false },
      { id: 1054, name: 'Dishwasher supply line', status: 'New request', owner: 'Ana Ruiz', customer: 'c6', crew: 'ana', due: '2027-01-03', photos: 1, price: null, done: false },
      { id: 1055, name: 'Smoke detectors, units 1–8', status: 'Scheduled', owner: 'Marcus Bell', customer: 'c8', crew: 'marcus', due: '2027-01-06', photos: 0, price: 1120, done: false },
    ];
  }
}
