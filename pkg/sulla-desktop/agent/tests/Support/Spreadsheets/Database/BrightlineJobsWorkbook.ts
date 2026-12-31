// SPDX-License-Identifier: GPL-2.0-or-later
import { OoxmlSpreadsheetCodec } from '../../../../../shared/spreadsheet/ooxml/OoxmlSpreadsheetCodec';

import type { SheetDatabaseLocator } from './SheetDatabaseLocator';
import type { CellValue, SpreadsheetCell, SpreadsheetDocument, SpreadsheetEdit } from '../../../../../shared/spreadsheet/SpreadsheetContracts';
import type {
  SheetDatabase, SheetDbActor, SheetDbColumn, SheetDbColumnType, SheetDbOperation, SheetDbResult, SheetDbRow,
} from '../../../../../shared/spreadsheet/database/SheetDatabaseContracts';

export const PERSON: SheetDbActor = { kind: 'person', id: 'jonathon', name: 'Jonathon' };
export const AGENT: SheetDbActor = { kind: 'agent', id: 'sulla', name: 'Sulla' };

/** Status option ids equal their labels so a status may be written by id or by label. */
export const STATUS_OPTIONS = [
  { id: 'Scheduled', label: 'Scheduled', color: '#6b7280' },
  { id: 'In progress', label: 'In progress', color: '#2563eb' },
  { id: 'Done', label: 'Done', color: '#16a34a' },
];

/** The typed columns of the mockup's Jobs sheet: every C1 type except link/rollup, which live on links. */
export const JOB_COLUMNS: { name: string; type: SheetDbColumnType; options: SheetDbColumn['options'] }[] = [
  { name: 'Hours', type: 'number', options: { decimals: 1 } },
  { name: 'Price', type: 'currency', options: { currency: 'USD', decimals: 2 } },
  { name: 'Status', type: 'status', options: { statusOptions: STATUS_OPTIONS } },
  { name: 'Owner', type: 'person', options: {} },
  { name: 'Start', type: 'date', options: {} },
  { name: 'Photos', type: 'files', options: {} },
  { name: 'Paid', type: 'checkbox', options: {} },
  { name: 'Site', type: 'url', options: {} },
  { name: 'Phone', type: 'contact', options: { contactKind: 'phone' } },
  { name: 'Notes', type: 'text', options: {} },
];

/**
 * Brightline Home Services' Jobs.xlsx from the approved mockup, built only through the Epic B
 * codec and the Epic C contract: Jobs (typed columns + a two-way Customer link) and Customers
 * (the paired Jobs link + a Job count rollup). Holds one opened document and its database.
 */
export class BrightlineJobsWorkbook {
  static readonly codec = new OoxmlSpreadsheetCodec();

  private constructor(
    private readonly locator: SheetDatabaseLocator,
    readonly document: SpreadsheetDocument,
    readonly db: SheetDatabase,
    readonly bytes: Buffer,
  ) {}

  /** A plain workbook with header rows only: Jobs!A1 = Job, Customers!A1 = Customer. */
  static plainBytes(extraJobHeaders: string[] = []): Buffer {
    const codec = BrightlineJobsWorkbook.codec;
    const opened = codec.open(codec.create('xlsx'), 'Jobs.xlsx');

    if (!opened.ok) throw new Error(opened.refusal.message);
    const document = opened.document;
    const first = document.sheets[0].id;

    BrightlineJobsWorkbook.must(document, [
      { op: 'rename-sheet', sheetId: first, name: 'Jobs' },
      { op: 'add-sheet', name: 'Customers', index: 1 },
    ]);
    const customers = document.sheets.find(sheet => sheet.name === 'Customers')!.id;
    const headers: SpreadsheetEdit[] = ['Job', ...extraJobHeaders].map((name, col) => ({ op: 'set-cell', sheetId: first, address: { row: 0, col }, input: name }));

    BrightlineJobsWorkbook.must(document, [...headers, { op: 'set-cell', sheetId: customers, address: { row: 0, col: 0 }, input: 'Customer' }]);

    return BrightlineJobsWorkbook.saved(document);
  }

  /** Opens any workbook bytes as a database. */
  static open(locator: SheetDatabaseLocator, bytes: Uint8Array): BrightlineJobsWorkbook {
    const opened = BrightlineJobsWorkbook.codec.open(new Uint8Array(bytes), 'Jobs.xlsx');

    if (!opened.ok) throw new Error(`Jobs.xlsx was refused: ${ opened.refusal.reason } ${ opened.refusal.message }`);

    return new BrightlineJobsWorkbook(locator, opened.document, locator.open(opened.document), Buffer.from(bytes));
  }

  /**
   * A large Jobs sheet imported the way a business brings one in: plain cells first (as from Excel), then
   * made a typed table with Status and a USD Price. Row r (1-based) has Status STATUS_OPTIONS[r % 3] and Price r.
   * Built this way because one huge add-row batch through the core is far slower than an import.
   */
  static imported(locator: SheetDatabaseLocator, rows: number): BrightlineJobsWorkbook {
    const plain = BrightlineJobsWorkbook.open(locator, BrightlineJobsWorkbook.plainBytes(['Status', 'Price']));
    const jobs = plain.sheetId('Jobs');
    const edits: SpreadsheetEdit[] = [];

    for (let row = 1; row <= rows; row++) {
      edits.push(
        { op: 'set-cell', sheetId: jobs, address: { row, col: 0 }, input: `Job ${ row }` },
        { op: 'set-cell', sheetId: jobs, address: { row, col: 1 }, input: STATUS_OPTIONS[row % 3].label },
        { op: 'set-cell', sheetId: jobs, address: { row, col: 2 }, input: String(row) },
      );
    }
    const imported = plain.editOutsideSulla(edits);

    imported.applyOk([{ op: 'make-table', sheetId: jobs }]);
    imported.applyOk([
      { op: 'update-column', sheetId: jobs, columnId: imported.columnId('Jobs', 'Status'), patch: { type: 'status', options: { statusOptions: STATUS_OPTIONS } } },
      { op: 'update-column', sheetId: jobs, columnId: imported.columnId('Jobs', 'Price'), patch: { type: 'currency', options: { currency: 'USD' } } },
    ]);

    return imported.reopen();
  }

  /** The fully typed workbook, saved and reopened so it starts from real file bytes. */
  static typed(locator: SheetDatabaseLocator): BrightlineJobsWorkbook {
    const workbook = BrightlineJobsWorkbook.open(locator, BrightlineJobsWorkbook.plainBytes());
    const jobs = workbook.sheetId('Jobs');
    const customers = workbook.sheetId('Customers');

    workbook.applyOk([{ op: 'make-table', sheetId: jobs }, { op: 'make-table', sheetId: customers }]);
    workbook.applyOk(JOB_COLUMNS.map(column => ({ op: 'add-column', sheetId: jobs, column: { ...column } }) as SheetDbOperation));
    workbook.addTwoWayLink('Jobs', 'Customer', 'Customers', 'Jobs');
    workbook.applyOk([{
      op: 'add-column', sheetId: customers, column: {
        name: 'Job count', type: 'rollup',
        options: { rollupLinkColumnId: workbook.columnId('Customers', 'Jobs'), rollupTargetColumnId: workbook.columnId('Jobs', 'Job'), rollupAggregate: 'count' },
      },
    }]);

    return workbook.reopen();
  }

  /** Two-way link column; creates the pair itself only if the core did not (C2). */
  addTwoWayLink(fromSheet: string, name: string, toSheet: string, pairName: string): void {
    const from = this.sheetId(fromSheet);
    const to = this.sheetId(toSheet);

    this.applyOk([{ op: 'add-column', sheetId: from, column: { name, type: 'link', options: { linkTargetSheetId: to, allowMultiple: true } } }]);
    const linkId = this.columnId(fromSheet, name);
    const pairId = this.column(fromSheet, name).options.linkPairColumnId;

    if (pairId && this.table(toSheet).columns.some(column => column.id === pairId)) {
      if (this.column(toSheet, pairId, true).name !== pairName) {
        this.applyOk([{ op: 'update-column', sheetId: to, columnId: pairId, patch: { name: pairName } }]);
      }

      return;
    }
    this.applyOk([{ op: 'add-column', sheetId: to, column: { name: pairName, type: 'link', options: { linkTargetSheetId: from, linkPairColumnId: linkId, allowMultiple: true } } }]);
    const created = this.columnId(toSheet, pairName);

    this.applyOk([{ op: 'update-column', sheetId: from, columnId: linkId, patch: { options: { ...this.column(fromSheet, name).options, linkPairColumnId: created } } }]);
  }

  /** Saves this document and opens the bytes again, the way the next session would. */
  reopen(): BrightlineJobsWorkbook {
    return BrightlineJobsWorkbook.open(this.locator, BrightlineJobsWorkbook.saved(this.document));
  }

  save(): Buffer {
    return BrightlineJobsWorkbook.saved(this.document);
  }

  /** Simulates Excel or Numbers: plain cell edits straight on the workbook, no database involved. */
  editOutsideSulla(edits: SpreadsheetEdit[]): BrightlineJobsWorkbook {
    BrightlineJobsWorkbook.must(this.document, edits);

    return this.reopen();
  }

  sheetId(name: string): string {
    const sheet = this.document.sheets.find(candidate => candidate.name === name);

    if (!sheet) throw new Error(`No sheet ${ name } in ${ this.document.sheets.map(s => s.name).join(', ') }`);

    return sheet.id;
  }

  table(sheetName: string) {
    const sheetId = this.sheetId(sheetName);
    const table = this.db.schema().tables.find(candidate => candidate.sheetId === sheetId);

    if (!table) throw new Error(`${ sheetName } is not a typed table`);

    return table;
  }

  column(sheetName: string, nameOrId: string, byId = false): SheetDbColumn {
    const column = this.table(sheetName).columns.find(candidate => byId ? candidate.id === nameOrId : candidate.name === nameOrId);

    if (!column) throw new Error(`No column ${ nameOrId } on ${ sheetName }: ${ this.table(sheetName).columns.map(c => c.name).join(', ') }`);

    return column;
  }

  columnId(sheetName: string, name: string): string {
    return this.column(sheetName, name).id;
  }

  /** Values keyed by column name, turned into the contract's column-id keys. */
  values(sheetName: string, byName: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(byName).map(([name, value]) => [this.columnId(sheetName, name), value]));
  }

  apply(operations: SheetDbOperation[], actor: SheetDbActor = PERSON): SheetDbResult[] {
    return this.db.apply(operations, actor);
  }

  applyOk(operations: SheetDbOperation[], actor: SheetDbActor = PERSON): SheetDbResult[] {
    const results = this.db.apply(operations, actor);
    const failed = results.find(result => !result.ok);

    if (failed && !failed.ok) throw new Error(`apply refused: ${ failed.reason } (${ JSON.stringify(operations).slice(0, 300) })`);

    return results;
  }

  addRow(sheetName: string, byName: Record<string, unknown>, actor: SheetDbActor = PERSON, requestId?: string): string {
    const [result] = this.applyOk([{ op: 'add-row', sheetId: this.sheetId(sheetName), values: this.values(sheetName, byName), ...(requestId ? { requestId } : {}) }], actor);

    if (!result.ok || !result.rowId) throw new Error('add-row returned no rowId');

    return result.rowId;
  }

  row(sheetName: string, rowId: string): SheetDbRow {
    const row = this.db.getRow(this.sheetId(sheetName), rowId);

    if (!row) throw new Error(`No row ${ rowId } on ${ sheetName }`);

    return row;
  }

  value(sheetName: string, rowId: string, columnName: string) {
    return this.row(sheetName, rowId).values[this.columnId(sheetName, columnName)];
  }

  rows(sheetName: string): SheetDbRow[] {
    return this.db.listRows(this.sheetId(sheetName));
  }

  /** Zero-based column of a header, read from row 1 of the sheet itself. */
  headerCol(sheetName: string, header: string): number {
    const sheet = this.document.sheets.find(candidate => candidate.name === sheetName)!;
    const headers = this.document.readRange(sheet.id, { start: { row: 0, col: 0 }, end: { row: 0, col: Math.max(0, sheet.colCount - 1) } })[0] ?? [];
    const col = headers.findIndex(cell => BrightlineJobsWorkbook.text(cell) === header);

    if (col < 0) throw new Error(`No header ${ header } on ${ sheetName }: ${ headers.map(cell => BrightlineJobsWorkbook.text(cell)).join(' | ') }`);

    return col;
  }

  /** The raw workbook cell under a typed column for one row, as Excel would see it. */
  cell(sheetName: string, rowId: string, columnName: string): SpreadsheetCell {
    const row = this.row(sheetName, rowId);

    return this.document.readCell(this.sheetId(sheetName), { row: row.rowIndex, col: this.headerCol(sheetName, this.column(sheetName, columnName).name) });
  }

  /** Data rows (below the header) in sheet order, as plain text of one header column. */
  columnTexts(sheetName: string, header: string): string[] {
    const sheet = this.document.sheets.find(candidate => candidate.name === sheetName)!;
    const col = this.headerCol(sheetName, header);

    if (sheet.rowCount < 2) return [];

    return this.document.readRange(sheet.id, { start: { row: 1, col }, end: { row: sheet.rowCount - 1, col } }).map(row => BrightlineJobsWorkbook.text(row[0]));
  }

  /** Reverse every data row of a sheet, the way Excel's Sort Z-A over the whole sheet would. */
  reverseSortOutsideSulla(sheetName: string): BrightlineJobsWorkbook {
    const sheet = this.document.sheets.find(candidate => candidate.name === sheetName)!;
    const last = sheet.rowCount - 1;
    const order = Array.from({ length: last }, (_, index) => last - index);

    return this.editOutsideSulla([{ op: 'sort-rows', sheetId: sheet.id, range: { start: { row: 1, col: 0 }, end: { row: last, col: sheet.colCount - 1 } }, order }]);
  }

  static text(cell: SpreadsheetCell | undefined): string {
    const value: CellValue | undefined = cell?.value;

    switch (value?.kind) {
    case 'text': return value.text;
    case 'number': return value.raw ?? String(value.value);
    case 'date': return value.raw ?? String(value.serial);
    case 'boolean': return value.value ? 'TRUE' : 'FALSE';
    case 'error': return value.code;
    default: return '';
    }
  }

  static saved(document: SpreadsheetDocument): Buffer {
    const result = document.save();

    if (!result.ok) throw new Error(`Save blocked: ${ result.blocked.map(b => b.reason).join('; ') }`);

    return Buffer.from(result.bytes);
  }

  private static must(document: SpreadsheetDocument, edits: SpreadsheetEdit[]): void {
    const blocked = document.apply(edits);

    if (blocked.length) throw new Error(`Workbook edit blocked: ${ blocked.map(b => b.reason).join('; ') }`);
  }
}
