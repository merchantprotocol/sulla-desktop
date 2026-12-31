// SPDX-License-Identifier: GPL-2.0-or-later
import type { SpreadsheetDocument, SpreadsheetEdit } from '../../../../../shared/spreadsheet/SpreadsheetContracts';
import type {
  SheetDatabase,
  SheetDbActivityEntry,
  SheetDbActor,
  SheetDbBackLink,
  SheetDbCellValue,
  SheetDbColumn,
  SheetDbListOptions,
  SheetDbOperation,
  SheetDbResult,
  SheetDbRow,
  SheetDbSchema,
} from '../../../../../shared/spreadsheet/database/SheetDatabaseContracts';

export const VISITS = 'sheet-visits';
export const CUSTOMERS = 'sheet-customers';

/**
 * Stand-in for the Epic C core (S1) shaped for the Calendar, Timeline and Form views: a Visits
 * sheet with date, date-time, status, typed entry and link columns plus the hidden _sulla_ columns,
 * and a Customers sheet the link points at. It stores typed cells, filters on status, records every
 * applied batch, and applies update-row / add-row so the views can re-read what they wrote.
 * The same flows also run against the real core in SheetDatabaseCalendarTimelineForm.spec.ts.
 */
export class InMemoryScheduleDatabase implements SheetDatabase {
  readonly applied: SheetDbOperation[][] = [];
  private readonly rows = new Map<string, SheetDbRow[]>([[VISITS, []], [CUSTOMERS, []]]);
  private readonly state: SheetDbSchema;

  constructor() {
    this.state = {
      version: 1,
      tables:  [
        { sheetId: VISITS, headerRow: 0, columns: InMemoryScheduleDatabase.visitColumns() },
        { sheetId: CUSTOMERS, headerRow: 0, columns: [{ id: 'col-name', name: 'Name', type: 'text', options: {}, primary: true }] },
      ],
      links: [],
      views: [],
      pages: [],
    };
    this.put(CUSTOMERS, 'c-alvarez', { 'col-name': { type: 'text', text: 'Alvarez family' } });
  }

  static visitColumns(): SheetDbColumn[] {
    return [
      { id: 'col-job', name: 'Job', type: 'text', options: {}, primary: true },
      { id: 'col-status', name: 'Status', type: 'status', options: { statusOptions: [
        { id: 'opt-scheduled', label: 'Scheduled', color: '#3b82f6' },
        { id: 'opt-done', label: 'Done', color: '#10b981' },
      ] } },
      { id: 'col-start', name: 'Start', type: 'date', options: {} },
      { id: 'col-end', name: 'End', type: 'date', options: {} },
      { id: 'col-visit', name: 'Visit time', type: 'date', options: { withTime: true } },
      { id: 'col-price', name: 'Price', type: 'currency', options: { currency: 'USD' } },
      { id: 'col-site', name: 'Site', type: 'url', options: {} },
      { id: 'col-phone', name: 'Phone', type: 'contact', options: { contactKind: 'phone' } },
      { id: 'col-paid', name: 'Paid', type: 'checkbox', options: {} },
      { id: 'col-customer', name: 'Customer', type: 'link', options: { linkTargetSheetId: CUSTOMERS } },
      { id: 'col-jobs-count', name: 'Visits', type: 'rollup', options: {} },
      { id: '_sulla_row_id', name: '_sulla_row_id', type: 'text', options: {} },
      { id: 'col-link-shadow', name: '_sulla_link:col-customer', type: 'text', options: {} },
    ];
  }

  get document(): SpreadsheetDocument {
    throw new Error('InMemoryScheduleDatabase has no workbook document');
  }

  /** Adds a visit with a date-only Start/End (YYYY-MM-DD) and an optional status. */
  addVisit(rowId: string, job: string, start?: string, end?: string, statusId?: string): this {
    const date = (day?: string): SheetDbCellValue => day ? { type: 'date', iso: `${ day }T00:00:00.000Z` } : { type: 'empty' };

    this.put(VISITS, rowId, {
      'col-job':         { type: 'text', text: job },
      'col-status':      this.status(statusId),
      'col-start':       date(start),
      'col-end':         date(end),
      '_sulla_row_id':   { type: 'text', text: rowId },
      'col-link-shadow': { type: 'text', text: 'c-alvarez' },
    });

    return this;
  }

  setCell(rowId: string, columnId: string, value: SheetDbCellValue): this {
    const row = this.rows.get(VISITS)!.find(candidate => candidate.rowId === rowId)!;

    row.values[columnId] = value;

    return this;
  }

  schema(): SheetDbSchema {
    return this.copy(this.state);
  }

  isTable(sheetId: string): boolean {
    return this.rows.has(sheetId);
  }

  listRows(sheetId: string, options: SheetDbListOptions = {}): SheetDbRow[] {
    const view = this.state.views.find(saved => saved.id === options.viewId);
    const filters = options.filters ?? view?.filters ?? [];
    const matched = (this.rows.get(sheetId) ?? []).filter(row => filters.every(filter => {
      const value = row.values[filter.columnId];
      const optionId = value?.type === 'status' ? value.optionId : '';

      if (filter.op === 'is') return optionId === filter.value;
      if (filter.op === 'is-not') return optionId !== filter.value;

      return true;
    }));

    return this.copy(matched);
  }

  countRows(sheetId: string, options: SheetDbListOptions = {}): number {
    return this.listRows(sheetId, options).length;
  }

  getRow(sheetId: string, rowId: string): SheetDbRow | null {
    const row = this.rows.get(sheetId)?.find(candidate => candidate.rowId === rowId);

    return row ? this.copy(row) : null;
  }

  backLinks(): SheetDbBackLink[] {
    return [];
  }

  activity(): SheetDbActivityEntry[] {
    return [];
  }

  check(operations: readonly SheetDbOperation[]): SheetDbResult[] {
    return operations.map(() => ({ ok: true, activity: [] }));
  }

  apply(operations: readonly SheetDbOperation[], _actor: SheetDbActor): SheetDbResult[] {
    this.applied.push(this.copy([...operations]));

    return operations.map(operation => this.applyOne(operation));
  }

  lastEdits(): readonly SpreadsheetEdit[] {
    return [];
  }

  private applyOne(operation: SheetDbOperation): SheetDbResult {
    if (operation.op === 'save-view') {
      this.state.views = [...this.state.views.filter(view => view.id !== operation.view.id), this.copy(operation.view)];

      return { ok: true, activity: [] };
    }
    if (operation.op === 'add-row') {
      const rowId = `r-added-${ this.rows.get(VISITS)!.length + 1 }`;

      this.put(VISITS, rowId, this.typed(operation.values));

      return { ok: true, rowId, activity: [] };
    }
    if (operation.op === 'update-row') {
      const row = this.rows.get(VISITS)!.find(candidate => candidate.rowId === operation.rowId);

      if (!row) return { ok: false, reason: `No row ${ operation.rowId }` };
      Object.assign(row.values, this.typed(operation.values));

      return { ok: true, rowId: row.rowId, activity: [] };
    }

    return { ok: false, reason: `InMemoryScheduleDatabase does not support ${ operation.op }` };
  }

  /** Just enough typing to re-read dates and statuses; the real coercion is covered on the core. */
  private typed(values: Record<string, unknown>): Record<string, SheetDbCellValue> {
    const columns = this.state.tables[0].columns;

    return Object.fromEntries(Object.entries(values).map(([columnId, value]) => {
      const type = columns.find(column => column.id === columnId)?.type;

      if (value === null || value === undefined) return [columnId, { type: 'empty' }];
      if (type === 'date') return [columnId, { type: 'date', iso: String(value) }];
      if (type === 'status') return [columnId, this.status(String(value))];

      return [columnId, { type: 'text', text: String(value) }];
    }));
  }

  private status(optionId?: string): SheetDbCellValue {
    const option = this.state.tables[0].columns[1].options.statusOptions?.find(candidate => candidate.id === optionId);

    return option ? { type: 'status', optionId: option.id, label: option.label } : { type: 'empty' };
  }

  private put(sheetId: string, rowId: string, values: Record<string, SheetDbCellValue>): void {
    const rows = this.rows.get(sheetId)!;

    rows.push({ rowId, rowIndex: rows.length + 1, values });
  }

  /** JSON copy: Vue wraps props in proxies, which structuredClone cannot clone. */
  private copy<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
  }
}
