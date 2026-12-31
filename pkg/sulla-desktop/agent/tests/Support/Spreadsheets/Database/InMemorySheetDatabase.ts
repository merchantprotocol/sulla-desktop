// SPDX-License-Identifier: GPL-2.0-or-later
import type { SpreadsheetDocument, SpreadsheetEdit } from '../../../../../shared/spreadsheet/SpreadsheetContracts';
import type {
  SheetDatabase,
  SheetDbActivityEntry,
  SheetDbActor,
  SheetDbBackLink,
  SheetDbColumn,
  SheetDbListOptions,
  SheetDbOperation,
  SheetDbResult,
  SheetDbRow,
  SheetDbSchema,
  SheetDbStatusOption,
} from '../../../../../shared/spreadsheet/database/SheetDatabaseContracts';

export const JOBS = 'sheet-jobs';
export const LANES: SheetDbStatusOption[] = [
  { id: 'opt-scheduled', label: 'Scheduled', color: '#3b82f6' },
  { id: 'opt-progress', label: 'In progress', color: '#f59e0b' },
  { id: 'opt-done', label: 'Done', color: '#10b981' },
];

/**
 * Stand-in for the Epic C database core (S1, not merged yet) so the Board and view layer can be
 * tested through their real classes and components. It keeps rows, views and activity in memory,
 * records every listRows call and every applied operation, and filters on status only.
 * The same behaviours are also covered against the real core in SheetDatabaseBoardOnCore.spec.ts.
 */
export class InMemorySheetDatabase implements SheetDatabase {
  readonly listCalls: { sheetId: string; options: SheetDbListOptions }[] = [];
  readonly applied: SheetDbOperation[][] = [];
  private readonly rows: SheetDbRow[] = [];
  private readonly log: SheetDbActivityEntry[] = [];
  private readonly state: SheetDbSchema;

  constructor(columns: SheetDbColumn[] = InMemorySheetDatabase.jobColumns()) {
    this.state = { version: 1, tables: [{ sheetId: JOBS, headerRow: 0, columns }], links: [], views: [], pages: [] };
  }

  static jobColumns(): SheetDbColumn[] {
    return [
      { id: 'col-job', name: 'Job', type: 'text', options: {}, primary: true },
      { id: 'col-status', name: 'Status', type: 'status', options: { statusOptions: LANES.map(option => ({ ...option })) } },
      { id: 'col-crew', name: 'Crew', type: 'person', options: {} },
      { id: 'col-notes', name: 'Notes', type: 'text', options: {} },
      { id: '_sulla_row_id', name: '_sulla_row_id', type: 'text', options: {} },
      { id: 'col-link-shadow', name: '_sulla_link:col-customer', type: 'text', options: {} },
    ];
  }

  get document(): SpreadsheetDocument {
    throw new Error('InMemorySheetDatabase has no workbook document');
  }

  addJob(rowId: string, job: string, statusId?: string): this {
    const option = LANES.find(lane => lane.id === statusId);

    this.rows.push({
      rowId,
      rowIndex: this.rows.length + 1,
      values: {
        'col-job':           { type: 'text', text: job },
        'col-status':        option ? { type: 'status', optionId: option.id, label: option.label } : { type: 'empty' },
        'col-crew':          { type: 'person', text: 'Dana' },
        'col-notes':         { type: 'text', text: `notes for ${ job }` },
        '_sulla_row_id':     { type: 'text', text: rowId },
        'col-link-shadow':   { type: 'text', text: 'customer-1' },
      },
    });

    return this;
  }

  schema(): SheetDbSchema {
    return this.copy(this.state);
  }

  isTable(sheetId: string): boolean {
    return this.state.tables.some(table => table.sheetId === sheetId);
  }

  listRows(sheetId: string, options: SheetDbListOptions = {}): SheetDbRow[] {
    this.listCalls.push({ sheetId, options: this.copy(options) });
    const view = this.state.views.find(saved => saved.id === options.viewId);
    const filters = options.filters ?? view?.filters ?? [];
    const matched = sheetId !== JOBS ? [] : this.rows.filter(row => filters.every(filter => {
      const value = row.values[filter.columnId];
      const optionId = value?.type === 'status' ? value.optionId : '';

      if (filter.op === 'is') return optionId === filter.value;
      if (filter.op === 'is-not') return optionId !== filter.value;

      return true;
    }));
    const start = options.offset ?? 0;

    return this.copy(matched.slice(start, options.limit === undefined ? undefined : start + options.limit));
  }

  countRows(sheetId: string, options: SheetDbListOptions = {}): number {
    return this.listRows(sheetId, { ...options, offset: undefined, limit: undefined }).length;
  }

  getRow(sheetId: string, rowId: string): SheetDbRow | null {
    const row = sheetId === JOBS ? this.rows.find(candidate => candidate.rowId === rowId) : undefined;

    return row ? this.copy(row) : null;
  }

  backLinks(): SheetDbBackLink[] {
    return [];
  }

  activity(sheetId: string, rowId?: string, limit?: number): SheetDbActivityEntry[] {
    const entries = this.log.filter(entry => entry.sheetId === sheetId && (!rowId || entry.rowId === rowId));

    return limit === undefined ? entries : entries.slice(0, limit);
  }

  check(operations: readonly SheetDbOperation[]): SheetDbResult[] {
    return operations.map(() => ({ ok: true, activity: [] }));
  }

  apply(operations: readonly SheetDbOperation[], actor: SheetDbActor): SheetDbResult[] {
    this.applied.push(this.copy([...operations]));

    return operations.map(operation => this.applyOne(operation, actor));
  }

  lastEdits(): readonly SpreadsheetEdit[] {
    return [];
  }

  /** JSON copy: Vue wraps props in proxies, which structuredClone cannot clone. */
  private copy<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
  }

  private applyOne(operation: SheetDbOperation, actor: SheetDbActor): SheetDbResult {
    if (operation.op === 'save-view') {
      this.state.views = [...this.state.views.filter(view => view.id !== operation.view.id), this.copy(operation.view)];

      return { ok: true, activity: [] };
    }
    if (operation.op === 'delete-view') {
      this.state.views = this.state.views.filter(view => view.id !== operation.viewId);

      return { ok: true, activity: [] };
    }
    if (operation.op === 'update-row') {
      const row = this.rows.find(candidate => candidate.rowId === operation.rowId);
      const optionId = operation.values['col-status'];
      const option = LANES.find(lane => lane.id === optionId);

      if (!row) return { ok: false, reason: `No row ${ operation.rowId }` };
      if (option) row.values['col-status'] = { type: 'status', optionId: option.id, label: option.label };
      const entry: SheetDbActivityEntry = { at: '2027-01-02T10:00:00.000Z', actor, sheetId: JOBS, rowId: row.rowId, action: 'update', columnId: 'col-status', after: option?.label };

      this.log.unshift(entry);

      return { ok: true, rowId: row.rowId, activity: [entry] };
    }

    return { ok: false, reason: `InMemorySheetDatabase does not support ${ operation.op }` };
  }
}
