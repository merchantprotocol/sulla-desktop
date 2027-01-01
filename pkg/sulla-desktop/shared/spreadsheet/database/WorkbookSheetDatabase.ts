// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { CellAddress, CellValue, SpreadsheetDocument, SpreadsheetEdit } from '../SpreadsheetContracts';
import {
  SHEET_DB_ROW_ID_HEADER,
  SHEET_DB_LINK_COMPANION_PREFIX,
  type SheetDatabase, type SheetDbActor, type SheetDbActivityEntry, type SheetDbBackLink,
  type SheetDbCellValue, type SheetDbColumn, type SheetDbColumnOptions, type SheetDbFilter,
  type SheetDbListOptions, type SheetDbOperation, type SheetDbResult, type SheetDbRow,
  type SheetDbSchema, type SheetDbTable, type SheetDbView,
} from './SheetDatabaseContracts';
import {
  SheetDbActivityEntryFactory, SheetDbActivityStore, SheetDbIdFactory, SheetDbSchemaStore,
} from './SheetDbMetadataStores';
import { SheetDbColumnTypeInferer } from './SheetDbColumnTypeInferer';
import { SheetDbValueCodec } from './SheetDbValueCodec';

interface PlannedValue { column: SheetDbColumn; col: number; cell: CellValue; typed: SheetDbCellValue }
interface OperationRun { result: SheetDbResult; changed: boolean }

/** Sheet database behavior over the part-preserving Epic B document edit log. */
export class WorkbookSheetDatabase implements SheetDatabase {
  readonly document: SpreadsheetDocument;
  private schemaValue: SheetDbSchema;
  private activityValue: SheetDbActivityEntry[];
  private readonly schemaStore: SheetDbSchemaStore;
  private readonly activityStore: SheetDbActivityStore;
  private readonly valueCodec: SheetDbValueCodec;
  private readonly idFactory: SheetDbIdFactory;
  private readonly activityFactory: SheetDbActivityEntryFactory;
  private editsForLastApply: SpreadsheetEdit[] = [];
  private transactionEdits: SpreadsheetEdit[] = [];
  private transactionActivity: SheetDbActivityEntry[] = [];
  private rowIndexCache: Map<string, Map<string, number>> | null = null;
  private primaryTextCache: Map<string, Map<string, string>> | null = null;
  private linkCache: Map<string, string[]> | null = null;
  private reverseLinkCache: Map<string, string[]> | null = null;
  private readonly provisionalRows = new Map<string, Map<number, { rowId: string; fingerprint: string }>>();

  constructor(
    document: SpreadsheetDocument,
    valueCodec = new SheetDbValueCodec(),
    idFactory = new SheetDbIdFactory(),
    activityFactory = new SheetDbActivityEntryFactory(),
    private readonly columnTypeInferer = new SheetDbColumnTypeInferer(),
  ) {
    this.document = document;
    // Mark non-reactive for Vue so reactive boundaries never proxy transient read caches.
    Object.defineProperty(this, '__v_skip', { value: true, configurable: true });
    this.valueCodec = valueCodec;
    this.idFactory = idFactory;
    this.activityFactory = activityFactory;
    this.schemaStore = new SheetDbSchemaStore(document);
    this.activityStore = new SheetDbActivityStore(document);
    this.schemaValue = this.schemaStore.read();
    this.activityValue = this.activityStore.read(this.schemaStore.sheetIdRemappings());
    this.reconcileColumnMappings();
    this.rowIndexCache = new Map(this.schemaValue.tables.map(item => [item.sheetId, this.scanRowIndex(item)]));
    this.markFormulaColumnsReadOnly();
    this.loadLinkCompanionCache();
    this.rowIndexCache = null;
  }

  schema(): SheetDbSchema {
    return this.clone(this.schemaValue);
  }

  isTable(sheetId: string): boolean {
    return this.document.format !== 'csv' && this.table(sheetId) !== undefined;
  }

  listRows(sheetId: string, options: SheetDbListOptions = {}): SheetDbRow[] {
    const table = this.table(sheetId);

    if (!table || this.document.format === 'csv') return [];
    const view = options.viewId ? this.schemaValue.views.find(item => item.id === options.viewId && item.sheetId === sheetId) : undefined;
    const filters = [...(view?.filters ?? []), ...(options.filters ?? [])];
    const sorts = view?.sort ?? [];
    const columnsById = new Map(table.columns.map(column => [column.id, column]));
    this.rowIndexCache = new Map(this.schemaValue.tables.map(item => [item.sheetId, this.scanRowIndex(item)]));
    this.primaryTextCache = new Map();
    this.linkCache = new Map(this.schemaValue.links.map(link => [`${ link.columnId}\u0000${ link.fromRowId }`, [...link.toRowIds]]));
    this.reverseLinkCache = this.buildReverseLinkCache();
    const rowIndex = this.rowIndex(table);
    let rows = [...rowIndex.entries()].map(([rowId, physicalIndex]) => ({ rowId, rowIndex: physicalIndex }));

    if (filters.length) rows = rows.filter(row => filters.every(filter => {
      const column = columnsById.get(filter.columnId);

      return !!column && this.valueCodec.matches(column, this.readTyped(table, column, row.rowId, row.rowIndex), filter.op, filter.value);
    }));
    if (sorts.length) rows.sort((left, right) => {
      for (const sort of sorts) {
        const column = columnsById.get(sort.columnId);

        if (!column) continue;
        const compared = this.valueCodec.compare(
          this.readTyped(table, column, left.rowId, left.rowIndex), this.readTyped(table, column, right.rowId, right.rowIndex),
        );
        if (compared) return sort.direction === 'desc' ? -compared : compared;
      }

      return left.rowIndex - right.rowIndex;
    });
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const limit = options.limit === undefined ? Number.POSITIVE_INFINITY : Math.max(0, Math.floor(options.limit));
    const projected = table.columns.filter(column => (!options.columnIds || options.columnIds.includes(column.id))
      && !view?.hiddenColumnIds?.includes(column.id));

    try {
      return rows.slice(offset, offset + limit).map(row => {
        const values: Record<string, SheetDbCellValue> = {};

        for (const column of projected) values[column.id] = this.readTyped(table, column, row.rowId, row.rowIndex);
        return { ...row, values };
      });
    }
    finally {
      this.rowIndexCache = null;
      this.primaryTextCache = null;
      this.linkCache = null;
      this.reverseLinkCache = null;
    }
  }

  countRows(sheetId: string, options: SheetDbListOptions = {}): number {
    return this.listRows(sheetId, { viewId: options.viewId, filters: options.filters }).length;
  }

  getRow(sheetId: string, rowId: string): SheetDbRow | null {
    return this.listRows(sheetId).find(row => row.rowId === rowId) ?? null;
  }

  backLinks(sheetId: string, rowId: string): SheetDbBackLink[] {
    const output = new Map<string, SheetDbBackLink>();

    for (const sourceTable of this.schemaValue.tables) {
      for (const column of sourceTable.columns) {
        if (column.type !== 'link' || column.options.linkTargetSheetId !== sheetId) continue;
        const rowIds = this.schemaValue.links.filter(link => link.columnId === column.id && link.toRowIds.includes(rowId)).map(link => link.fromRowId);
        if (!rowIds.length) continue;
        const key = `${ sourceTable.sheetId }:${ column.id }`;
        output.set(key, { sheetId: sourceTable.sheetId, columnId: column.id, rowIds });
      }
    }

    return [...output.values()];
  }

  activity(sheetId: string, rowId?: string, limit?: number): SheetDbActivityEntry[] {
    const matching = this.activityValue.filter(entry => entry.sheetId === sheetId && (rowId === undefined || entry.rowId === rowId));
    const count = limit === undefined ? matching.length : Math.max(0, Math.floor(limit));

    return count === 0 ? [] : matching.slice(-count).map(entry => this.clone(entry));
  }

  check(operations: readonly SheetDbOperation[], actor: SheetDbActor): SheetDbResult[] {
    if (this.document.format === 'csv') return operations.map(() => ({ ok: false, reason: WorkbookSheetDatabase.csvReason }));
    if (!this.validActor(actor)) return operations.map(() => ({ ok: false, reason: 'A person or agent actor with an id and name is required' }));

    return operations.map(operation => this.checkOperation(operation));
  }

  apply(operations: readonly SheetDbOperation[], actor: SheetDbActor): SheetDbResult[] {
    this.editsForLastApply = [];
    if (!operations.length) return [];
    if (this.document.format === 'csv') return operations.map(() => ({ ok: false, reason: WorkbookSheetDatabase.csvReason }));
    if (!this.validActor(actor)) return operations.map(() => ({ ok: false, reason: 'A person or agent actor with an id and name is required' }));
    if (!this.document.revertTo) return operations.map(() => ({ ok: false, reason: 'The spreadsheet document does not support atomic rollback' }));

    const savepoint = this.document.editCount;
    const schemaBefore = this.clone(this.schemaValue);
    const activityBefore = this.clone(this.activityValue);
    this.transactionEdits = [];
    this.transactionActivity = [];
    const repairs = this.assignMissingRowIds(actor);
    const maintenanceError = this.applyEdits(repairs.edits);

    if (maintenanceError) return this.rollback(savepoint, schemaBefore, activityBefore, operations, maintenanceError);
    this.transactionActivity.push(...repairs.activity);
    const companionError = this.ensureLinkCompanionColumns();

    if (companionError) return this.rollback(savepoint, schemaBefore, activityBefore, operations, companionError);
    const brokenLinks = this.repairLinks(actor);

    if (!brokenLinks.ok) return this.rollback(savepoint, schemaBefore, activityBefore, operations, brokenLinks.reason);
    const results: SheetDbResult[] = [];

    try {
      for (const [index, operation] of operations.entries()) {
        const eventStart = index === 0 ? 0 : this.transactionActivity.length;
        const run = this.runOperation(operation, actor);

        if (!run.result.ok) return this.rollback(savepoint, schemaBefore, activityBefore, operations, run.result.reason);
        if (run.changed) {
          const rollupError = this.recomputeRollups(actor);

          if (rollupError) return this.rollback(savepoint, schemaBefore, activityBefore, operations, rollupError);
        }
        results.push({ ...run.result, activity: this.transactionActivity.slice(eventStart) });
      }
      const schemaChanged = JSON.stringify(this.schemaValue) !== JSON.stringify(schemaBefore);

      if (this.transactionEdits.length || this.transactionActivity.length || schemaChanged) {
        this.activityValue = [...this.activityValue, ...this.transactionActivity].slice(-SheetDbActivityStore.limit);
        // Link ids are authoritative in same-row companion cells; schema.links is only a read cache.
        const schemaEdits = this.schemaStore.planWrite({ ...this.schemaValue, links: [] });
        const activityEdits = this.activityStore.planWrite(this.activityValue, activityBefore, schemaEdits);
        const persistenceError = this.applyEdits([...schemaEdits, ...activityEdits]);

        if (persistenceError) return this.rollback(savepoint, schemaBefore, activityBefore, operations, persistenceError);
      }
      for (const table of this.schemaValue.tables) this.provisionalRows.delete(table.sheetId);
    }
    catch (error) {
      return this.rollback(savepoint, schemaBefore, activityBefore, operations, error instanceof Error ? error.message : 'Database operation failed');
    }
    this.editsForLastApply = [...this.transactionEdits];
    this.transactionEdits = [];
    this.transactionActivity = [];

    return results;
  }

  lastEdits(): readonly SpreadsheetEdit[] {
    return [...this.editsForLastApply];
  }

  private static readonly csvReason = 'Save as Excel (.xlsx) to use column types.';

  private applyEdits(edits: readonly SpreadsheetEdit[]): string | null {
    if (!edits.length) return null;
    const editCount = this.document.editCount;
    const blocked = this.document.apply(edits);

    if (blocked.length) return blocked[0]?.reason ?? 'The spreadsheet refused the requested edit';
    if (this.document.editCount > editCount) this.transactionEdits.push(...edits);

    return null;
  }

  private textEdit(sheetId: string, address: CellAddress, text: string): SpreadsheetEdit {
    return { op: 'set-cell-value', sheetId, address, value: text ? { kind: 'text', text } : { kind: 'empty' } };
  }

  private rollback(
    savepoint: number,
    schema: SheetDbSchema,
    activity: SheetDbActivityEntry[],
    operations: readonly SheetDbOperation[],
    reason: string,
  ): SheetDbResult[] {
    this.document.revertTo?.(savepoint);
    this.schemaValue = schema;
    this.activityValue = activity;
    this.transactionEdits = [];
    this.transactionActivity = [];

    return operations.map(() => ({ ok: false, reason }));
  }

  private checkOperation(operation: SheetDbOperation): SheetDbResult {
    if (operation.op === 'make-table') {
      const sheet = this.sheet(operation.sheetId);

      return sheet && !sheet.readOnly && !sheet.name.startsWith('_sulla_') ? { ok: true, activity: [] }
        : { ok: false, reason: !sheet ? 'The target sheet no longer exists' : sheet.readOnly ? 'This sheet is read-only' : 'Sulla metadata sheets cannot be database tables' };
    }
    if (operation.op === 'add-column') {
      const table = this.table(operation.sheetId);

      if (!table) return { ok: false, reason: 'The target sheet is not a database table' };
      const column = { ...operation.column, id: operation.column.id ?? 'pending-column' };

      if (!this.validColumn(column)) return { ok: false, reason: 'The column definition is invalid' };
      if (operation.column.type === 'link' && operation.column.options.linkBacklink) return { ok: false, reason: 'Back-link columns are created automatically by their owning link column' };
      if (operation.column.type === 'link' && (!operation.column.options.linkTargetSheetId || operation.column.options.linkTargetSheetId === operation.sheetId || !this.table(operation.column.options.linkTargetSheetId))) {
        return { ok: false, reason: 'Link columns must target another database table in this workbook' };
      }
      if (operation.column.type === 'rollup' && !this.validRollup(table, column)) return { ok: false, reason: 'Rollups must refer to a link and an existing target column' };
      return { ok: true, activity: [] };
    }
    if (operation.op === 'update-column' || operation.op === 'delete-column') {
      const table = this.table(operation.sheetId);

      return table?.columns.some(column => column.id === operation.columnId) ? { ok: true, activity: [] } : { ok: false, reason: 'The target table or column no longer exists' };
    }
    if (operation.op === 'add-row') {
      const table = this.table(operation.sheetId);

      if (!table) return { ok: false, reason: 'The target sheet is not a database table' };
      if (operation.requestId && this.schemaValue.recentRequests?.some(item => item.requestId === operation.requestId)) return { ok: true, activity: [] };
      const planned = this.planValues(table, operation.values, true);

      return planned.ok ? { ok: true, activity: [] } : { ok: false, reason: planned.reason };
    }
    if (operation.op === 'update-row') {
      const table = this.table(operation.sheetId);

      if (!table || !this.rowIndex(table).has(operation.rowId)) return { ok: false, reason: 'The target row no longer exists' };
      const planned = this.planValues(table, operation.values, true);

      return planned.ok ? { ok: true, activity: [] } : { ok: false, reason: planned.reason };
    }
    if (operation.op === 'add-comment') {
      const table = this.table(operation.sheetId);
      const comment = operation.text.trim();

      if (!table || !this.rowIndex(table).has(operation.rowId)) return { ok: false, reason: 'The target row no longer exists' };
      if (!comment) return { ok: false, reason: 'A comment cannot be empty' };
      if (comment.length > 500) return { ok: false, reason: 'Comments are limited to 500 characters' };
      return { ok: true, activity: [] };
    }
    if (operation.op === 'delete-row') {
      const table = this.table(operation.sheetId);

      return table && this.rowIndex(table).has(operation.rowId) ? { ok: true, activity: [] } : { ok: false, reason: 'The target row no longer exists' };
    }
    if (operation.op === 'set-links') return this.checkLinks(operation.sheetId, operation.columnId, operation.rowId, operation.toRowIds);
    if (operation.op === 'save-view') return this.checkView(operation.view);
    if (operation.op === 'delete-view') return { ok: true, activity: [] };
    if (operation.op === 'save-page-grant') return this.checkGrant(operation.grant);
    if (operation.op === 'delete-page-grant') return { ok: true, activity: [] };

    return { ok: false, reason: 'Unsupported database operation' };
  }

  private runOperation(operation: SheetDbOperation, actor: SheetDbActor): OperationRun {
    const checked = this.checkOperation(operation);

    if (!checked.ok) return { result: checked, changed: false };
    if (operation.op === 'make-table') return this.makeTable(operation.sheetId, operation.headerRow ?? 0, actor);
    if (operation.op === 'add-column') return this.addColumn(operation.sheetId, operation.column, operation.index, actor);
    if (operation.op === 'update-column') return this.updateColumn(operation.sheetId, operation.columnId, operation.patch, actor);
    if (operation.op === 'delete-column') return this.deleteColumn(operation.sheetId, operation.columnId, actor);
    if (operation.op === 'add-row') return this.addRow(operation.sheetId, operation.values, operation.requestId, actor);
    if (operation.op === 'update-row') return this.updateRow(operation.sheetId, operation.rowId, operation.values, actor);
    if (operation.op === 'add-comment') return this.addComment(operation.sheetId, operation.rowId, operation.text, actor);
    if (operation.op === 'delete-row') return this.deleteRow(operation.sheetId, operation.rowId, actor);
    if (operation.op === 'set-links') return this.setLinks(operation.sheetId, operation.columnId, operation.rowId, operation.toRowIds, actor);
    if (operation.op === 'save-view') return this.saveView(operation.view, actor);
    if (operation.op === 'delete-view') return this.deleteView(operation.viewId, actor);
    if (operation.op === 'save-page-grant') return this.saveGrant(operation.grant, actor);
    if (operation.op === 'delete-page-grant') return this.deleteGrant(operation.grantId, actor);

    return { result: { ok: false, reason: 'Unsupported database operation' }, changed: false };
  }

  private makeTable(sheetId: string, headerRow: number, actor: SheetDbActor): OperationRun {
    const sheet = this.sheet(sheetId);

    if (!sheet) return this.refused('The target sheet no longer exists');
    if (this.table(sheetId)) return { result: { ok: true, activity: [] }, changed: false };
    if (!Number.isInteger(headerRow) || headerRow < 0 || headerRow >= 1_048_576) return this.refused('The header row is outside Excel worksheet limits');
    const header = this.document.readRange(sheetId, { start: { row: headerRow, col: 0 }, end: { row: headerRow, col: Math.max(0, sheet.colCount - 1) } })[0] ?? [];
    const lastHeader = header.reduce((last, cell, index) => this.cellText(cell.value).trim() ? index : last, -1);

    if (lastHeader < 0) return this.refused('Add a header row before creating a database table');
    if (header.slice(0, lastHeader + 1).some(cell => this.cellText(cell.value).trim() === SHEET_DB_ROW_ID_HEADER)) return this.refused('This sheet contains an orphaned row-id column; reopen its database metadata before making it a table again');
    const rowIdCol = Math.max(sheet.colCount, lastHeader + 1);
    let dataEnd = sheet.rowCount;

    for (let row = headerRow + 1; row < sheet.rowCount; row++) {
      if (!this.hasRowData(sheetId, row, rowIdCol)) {
        dataEnd = row;
        break;
      }
    }
    const formulaColumns = new Set<number>();

    for (let row = headerRow + 1; row < dataEnd; row++) {
      for (let col = 0; col <= lastHeader; col++) {
        if (this.document.readCell(sheetId, { row, col }).formula !== undefined) formulaColumns.add(col);
      }
    }
    const columns: SheetDbColumn[] = [];
    const edits: SpreadsheetEdit[] = [];

    for (let col = 0; col <= lastHeader; col++) {
      const existingName = this.cellText(header[col]?.value ?? { kind: 'empty' }).trim();
      const name = existingName || `Column ${ col + 1 }`;

      const primary = columns.length === 0;
      const type = this.columnTypeInferer.infer(this.document, sheetId, headerRow, col, dataEnd, primary);

      columns.push({
        id: this.idFactory.create('col'), name, type, options:{}, lastKnownIndex:col,
        ...(formulaColumns.has(col) ? { readOnly:true } : {}),
        ...(primary ? { primary:true } : {}),
      });
      if (!existingName) edits.push(this.textEdit(sheetId, { row: headerRow, col }, name));
    }
    edits.push(this.textEdit(sheetId, { row: headerRow, col: rowIdCol }, SHEET_DB_ROW_ID_HEADER));
    edits.push({ op: 'set-col-hidden', sheetId, col: rowIdCol, hidden: true });
    const table: SheetDbTable = { sheetId, sheetName: sheet.name, headerRow, columns };
    const seen = new Set<string>();

    for (let row = headerRow + 1; row < dataEnd; row++) {
      let rowId = this.cellText(this.document.readCell(sheetId, { row, col: rowIdCol }).value).trim();

      if (!rowId || seen.has(rowId)) rowId = this.idFactory.create('row');
      seen.add(rowId);
      edits.push(this.textEdit(sheetId, { row, col: rowIdCol }, rowId));
    }
    const error = this.applyEdits(edits);

    if (error) return this.refused(error);
    this.schemaValue.tables.push(table);
    const entry = this.activityFactory.create(actor, sheetId, '', 'schema', { after: `make-table:${ table.columns.length }` });

    return this.changed([entry]);
  }

  private addColumn(sheetId: string, input: Omit<SheetDbColumn, 'id'> & { id?: string }, index: number | undefined, actor: SheetDbActor): OperationRun {
    const table = this.table(sheetId);

    if (!table) return this.refused('The target sheet is not a database table');
    const column: SheetDbColumn = { ...input, id: input.id || this.idFactory.create('col'), options: this.clone(input.options ?? {}) };
    const at = index ?? table.columns.length;

    if (!this.validColumn(column)) return this.refused('The column definition is invalid');
    if (column.type === 'link' && column.options.linkBacklink) return this.refused('Back-link columns are created automatically by their owning link column');
    if (!Number.isInteger(at) || at < 0 || at > table.columns.length) return this.refused('Column position is outside the table');
    if (table.columns.some(item => item.id === column.id || item.name.toLocaleLowerCase('en-US') === column.name.toLocaleLowerCase('en-US'))) return this.refused('A column with that id or name already exists');
    const target = column.type === 'link' ? this.table(column.options.linkTargetSheetId ?? '') : undefined;

    if (column.type === 'link' && (!target || target.sheetId === sheetId)) return this.refused('Link columns must target another database table in this workbook');
    if (column.type === 'rollup' && !this.validRollup(table, column)) return this.refused('Rollups must refer to a link and an existing target column');
    const physical = this.columnInsertionIndex(table, at);

    if (physical < 0) return this.refused('The target column position is unmapped in the workbook');
    const edits: SpreadsheetEdit[] = [
      { op: 'insert-cols', sheetId, index: physical, count: 1 },
      this.textEdit(sheetId, { row: table.headerRow, col: physical }, column.name),
    ];
    const error = this.applyEdits(edits);

    if (error) return this.refused(error);
    table.columns.splice(at, 0, column);
    if (column.primary) for (const other of table.columns) if (other.id !== column.id) other.primary = false;
    if (column.type === 'link' && target) {
      const paired: SheetDbColumn = {
        id: this.idFactory.create('col'), name: this.uniqueColumnName(target, this.sheet(sheetId)?.name ?? 'Linked rows'), type: 'link',
        options: { linkTargetSheetId: sheetId, linkPairColumnId: column.id, linkBacklink: true, allowMultiple: true },
      };
      column.options.linkPairColumnId = paired.id;
      const pairError = this.insertPairedColumn(target, paired);

      if (pairError) return this.refused(pairError);
      const companionError = this.ensureLinkCompanionColumn(table, column);

      if (companionError) return this.refused(companionError);
    }
    const formattingError = this.formatColumn(table, column);

    if (formattingError) return this.refused(formattingError);
    const entry = this.activityFactory.create(actor, sheetId, '', 'schema', { columnId: column.id, after: `add-column:${ column.name }` });

    return { ...this.changed([entry]), result: { ok: true, columnId: column.id, activity: [entry] } };
  }

  private updateColumn(sheetId: string, columnId: string, patch: Partial<Omit<SheetDbColumn, 'id'>>, actor: SheetDbActor): OperationRun {
    const table = this.table(sheetId);
    const column = table?.columns.find(item => item.id === columnId);

    if (!table || !column) return this.refused('The target table or column no longer exists');
    if (column.options.linkBacklink && ((patch.type !== undefined && patch.type !== 'link') || patch.options !== undefined || patch.primary !== undefined)) {
      return this.refused('Back-link columns are managed by their owning link column');
    }
    const beforeName = column.name;
    const beforeType = column.type;
    const beforePairId = column.options.linkPairColumnId;
    const beforeTargetId = column.options.linkTargetSheetId;
    const beforeStatusOptions = beforeType === 'status' ? column.options.statusOptions ?? [] : [];
    const next: SheetDbColumn = { ...column, ...this.clone(patch), id: column.id, options: { ...column.options, ...(patch.options ?? {}) } };
    next.options.linkPairColumnId = beforePairId;
    next.options.linkBacklink = column.options.linkBacklink;
    if (beforeType !== 'link' && next.type === 'link') next.options.linkPairColumnId = undefined;

    if (!this.validColumn(next)) return this.refused('The updated column definition is invalid');
    if (table.columns.some(item => item.id !== column.id && item.name.toLocaleLowerCase('en-US') === next.name.toLocaleLowerCase('en-US'))) return this.refused('A column with that name already exists');
    if (next.type === 'link') {
      const target = this.table(next.options.linkTargetSheetId ?? '');

      if (!target || target.sheetId === sheetId) return this.refused('Link columns must target another database table in this workbook');
    }
    if (next.type === 'rollup' && !this.validRollup(table, next)) return this.refused('Rollups must refer to a link and an existing target column');
    const index = this.columnIndex(table, column);
    if (index < 0) return this.refused(`Column ${ column.name } is unmapped in the workbook`);
    const rowIdIndex = this.rowIndex(table);
    const statusRenames: Array<{ rowId: string; before: string; after: string }> = [];

    for (const [rowId, physicalRow] of rowIdIndex) {
      if (next.type === 'link') continue;
      const existingCell = this.document.readCell(sheetId, { row: physicalRow, col: index });
      let validationCell = existingCell;

      if (beforeType === 'status' && next.type === 'status' && existingCell.formula === undefined && existingCell.value.kind === 'text') {
        const existingText = existingCell.value.text.trim().toLocaleLowerCase('en-US');
        const oldOption = beforeStatusOptions.find(item => item.label.toLocaleLowerCase('en-US') === existingText);
        const newOption = oldOption && next.options.statusOptions?.find(item => item.id === oldOption.id);

        if (oldOption && newOption && oldOption.label !== newOption.label) {
          validationCell = { ...existingCell, value: { kind: 'text', text: newOption.label } };
          statusRenames.push({ rowId, before: oldOption.label, after: newOption.label });
        }
      }
      const value = this.valueCodec.read(next, validationCell);

      if (value.type === 'invalid') return this.refused(`Existing row ${ rowId } cannot be converted: ${ value.reason }`);
    }
    const edits: SpreadsheetEdit[] = [];

    for (const rename of statusRenames) {
      const physicalRow = rowIdIndex.get(rename.rowId);

      if (physicalRow !== undefined) edits.push(this.textEdit(sheetId, { row: physicalRow, col: index }, rename.after));
    }

    if (column.name !== next.name) edits.push(this.textEdit(sheetId, { row: table.headerRow, col: index }, next.name));
    const replacesLinkData = next.type === 'link' && (beforeType !== 'link' || beforeTargetId !== next.options.linkTargetSheetId);

    if (replacesLinkData) for (const row of rowIdIndex.values()) {
      edits.push({ op: 'set-cell-value', sheetId, address: { row, col: index }, value: { kind: 'empty' } });
    }
    const error = this.applyEdits(edits);

    if (error) return this.refused(error);
    if (beforeType === 'link' && (next.type !== 'link' || beforeTargetId !== next.options.linkTargetSheetId)) {
      const companionRemovalError = this.removeLinkCompanionColumn(table, column);

      if (companionRemovalError) return this.refused(companionRemovalError);
    }
    Object.assign(column, next);
    if (next.type !== 'link') delete column.options.linkCompanionColumnId;
    if (next.primary) for (const other of table.columns) if (other.id !== column.id) other.primary = false;
    if (beforeType === 'link' && (next.type !== 'link' || beforeTargetId !== next.options.linkTargetSheetId)) {
      this.schemaValue.links = this.schemaValue.links.filter(link => link.columnId !== column.id);
      if (beforePairId) this.removePairedColumn(beforePairId);
      column.options.linkPairColumnId = undefined;
    }
    if (next.type === 'link') {
      const target = this.table(next.options.linkTargetSheetId ?? '');

      if (!target || target.sheetId === sheetId) return this.refused('Link columns must target another database table in this workbook');
      if (next.options.linkPairColumnId && beforeTargetId !== next.options.linkTargetSheetId) next.options.linkPairColumnId = undefined;
      if (!next.options.linkPairColumnId) {
        const paired: SheetDbColumn = {
          id: this.idFactory.create('col'), name: this.uniqueColumnName(target, this.sheet(sheetId)?.name ?? 'Linked rows'), type: 'link',
          options: { linkTargetSheetId: sheetId, linkPairColumnId: column.id, linkBacklink: true, allowMultiple: true },
        };
        column.options.linkPairColumnId = paired.id;
        const pairError = this.insertPairedColumn(target, paired);

        if (pairError) return this.refused(pairError);
      }
      const companionError = this.ensureLinkCompanionColumn(table, column);

      if (companionError) return this.refused(companionError);
    }
    const formattingError = this.formatColumn(table, column);

    if (formattingError) return this.refused(formattingError);
    const displayError = this.refreshPrimaryDisplays(sheetId, actor);

    if (displayError) return this.refused(displayError);
    const entries = statusRenames.map(rename => this.activityFactory.create(actor, sheetId, rename.rowId, 'update', {
      columnId, before: rename.before, after: rename.after,
    }));
    entries.push(this.activityFactory.create(actor, sheetId, '', 'schema', { columnId, before: beforeName, after: `update-column:${ next.name }` }));

    return this.changed(entries);
  }

  private deleteColumn(sheetId: string, columnId: string, actor: SheetDbActor): OperationRun {
    const table = this.table(sheetId);
    const column = table?.columns.find(item => item.id === columnId);

    if (!table || !column) return this.refused('The target table or column no longer exists');
    if (column.options.linkBacklink) return this.refused('Back-link columns are managed by their owning link column');
    const paired = column.options.linkPairColumnId;
    const linkedSource = this.schemaValue.tables.flatMap(item => item.columns).find(item => item.type === 'link' && item.options.linkPairColumnId === columnId);
    const edits: SpreadsheetEdit[] = [];
    const logicalIndex = table.columns.indexOf(column);
    let colIndex = this.columnIndex(table, column);

    if (logicalIndex < 0 || colIndex < 0) return this.refused(`Column ${ column.name } is unmapped in the workbook`);

    if (column.type === 'link') {
      const companionRemovalError = this.removeLinkCompanionColumn(table, column);

      if (companionRemovalError) return this.refused(companionRemovalError);
      colIndex = this.columnIndex(table, column);
      if (colIndex < 0) return this.refused(`Column ${ column.name } is unmapped in the workbook`);
    }
    edits.push({ op: 'delete-cols', sheetId, index: colIndex, count: 1 });
    const error = this.applyEdits(edits);

    if (error) return this.refused(error);
    table.columns.splice(logicalIndex, 1);
    if (paired) this.removePairedColumn(paired);
    if (linkedSource) {
      this.schemaValue.links = this.schemaValue.links.filter(link => link.columnId !== linkedSource.id);
      linkedSource.options.linkPairColumnId = undefined;
    }
    this.schemaValue.links = this.schemaValue.links.filter(link => link.columnId !== columnId);
    if (column.primary && table.columns.length) {
      const replacement = table.columns.find(item => item.type === 'text');

      if (replacement) replacement.primary = true;
    }
    const entry = this.activityFactory.create(actor, sheetId, '', 'schema', { columnId, before: `delete-column:${ column.name }` });

    return this.changed([entry]);
  }

  private addRow(sheetId: string, values: Record<string, unknown>, requestId: string | undefined, actor: SheetDbActor): OperationRun {
    const table = this.table(sheetId);

    if (!table) return this.refused('The target sheet is not a database table');
    if (requestId) {
      const prior = this.schemaValue.recentRequests?.find(item => item.requestId === requestId);

      if (prior) return { result: { ok: true, rowId: prior.rowId, activity: [] }, changed: false };
    }
    const planned = this.planValues(table, values, true);

    if (!planned.ok) return this.refused(planned.reason);
    const sheet = this.sheet(sheetId);
    const rowIdCol = this.rowIdColumn(table);

    if (!sheet || rowIdCol < 0) return this.refused('The hidden row-id column is missing; apply any table edit to repair it first');
    const indexes = this.rowIndex(table);
    const row = Math.max(table.headerRow, ...indexes.values()) + 1;
    const rowId = this.idFactory.create('row');
    // Keep the blank gap before any detached block below (e.g. a totals footer) so it never joins the table.
    const keepGap = row + 1 < sheet.rowCount && this.hasTableRowData(table, row + 1);
    const edits: SpreadsheetEdit[] = [
      ...(keepGap ? [{ op: 'insert-rows' as const, sheetId, index: row, count: 1 }] : []),
      this.textEdit(sheetId, { row, col: rowIdCol }, rowId),
    ];

    for (const item of planned.values) {
      if (item.column.type === 'link') continue;
      edits.push(...this.cellEdits(sheetId, row, item.col, item.cell, item.column));
    }
    const error = this.applyEdits(edits);

    if (error) return this.refused(error);
    const entry = this.activityFactory.create(actor, sheetId, rowId, 'add-row', { after: JSON.stringify(values), requestId });

    this.transactionActivity.push(entry);
    const entries: SheetDbActivityEntry[] = [entry];
    if (requestId) {
      this.schemaValue.recentRequests ??= [];
      this.schemaValue.recentRequests = [...this.schemaValue.recentRequests, { requestId, rowId }].slice(-500);
    }
    for (const item of planned.values) {
      if (item.column.type !== 'link') continue;
      const linkInput = this.linkIdsFromInput(values[item.column.id]) ?? [];
      const result = this.setLinks(sheetId, item.column.id, rowId, linkInput, actor);

      if (!result.result.ok) return result;
      entries.push(...result.result.activity);
    }

    return { result: { ok: true, rowId, activity: entries }, changed: true };
  }

  private updateRow(sheetId: string, rowId: string, values: Record<string, unknown>, actor: SheetDbActor): OperationRun {
    const table = this.table(sheetId);
    const row = table ? this.rowIndex(table).get(rowId) : undefined;

    if (!table || row === undefined) return this.refused('The target row no longer exists');
    const planned = this.planValues(table, values, true);

    if (!planned.ok) return this.refused(planned.reason);
    const edits: SpreadsheetEdit[] = [];
    const directActivities: SheetDbActivityEntry[] = [];
    const linkActivities: SheetDbActivityEntry[] = [];

    for (const item of planned.values) {
      if (item.column.type === 'link') continue;
      const before = this.valueCodec.read(item.column, this.document.readCell(sheetId, { row, col: item.col }));

      if (JSON.stringify(before) === JSON.stringify(item.typed)) continue;
      edits.push(...this.cellEdits(sheetId, row, item.col, item.cell, item.column));
      directActivities.push(this.activityFactory.create(actor, sheetId, rowId, 'update', {
        columnId: item.column.id, before: JSON.stringify(before), after: JSON.stringify(item.typed),
      }));
    }
    const error = this.applyEdits(edits);

    if (error) return this.refused(error);
    for (const item of planned.values) {
      if (item.column.type !== 'link') continue;
      const result = this.setLinks(sheetId, item.column.id, rowId, this.linkIdsFromInput(values[item.column.id]) ?? [], actor);

      if (!result.result.ok) return result;
      linkActivities.push(...result.result.activity);
    }
    if (directActivities.length) this.transactionActivity.push(...directActivities);
    const displayError = this.refreshPrimaryDisplays(sheetId, actor);

    if (displayError) return this.refused(displayError);
    const activities = [...directActivities, ...linkActivities];

    return { result: { ok: true, rowId, activity: activities }, changed: edits.length > 0 || activities.length > 0 };
  }

  private addComment(sheetId: string, rowId: string, text: string, actor: SheetDbActor): OperationRun {
    const comment = text.trim();
    const entry = this.activityFactory.create(actor, sheetId, rowId, 'comment', { after: comment });

    this.transactionActivity.push(entry);
    return { result: { ok: true, rowId, activity: [entry] }, changed: false };
  }

  private deleteRow(sheetId: string, rowId: string, actor: SheetDbActor): OperationRun {
    const table = this.table(sheetId);
    const row = table ? this.rowIndex(table).get(rowId) : undefined;
    const sheet = this.sheet(sheetId);

    if (!table || row === undefined || !sheet) return this.refused('The target row no longer exists');
    const before = this.readRowValues(table, rowId, row);
    const removedLinks: Array<{ sheetId: string; columnId: string; fromRowId: string; toRowId: string }> = [];
    const retained: SheetDbSchema['links'] = [];

    for (const link of this.schemaValue.links) {
      const owner = this.columnTable(link.columnId);
      const column = owner?.columns.find(item => item.id === link.columnId);
      const targetSheetId = column?.options.linkTargetSheetId;

      if (owner?.sheetId === sheetId && link.fromRowId === rowId) {
        for (const toRowId of link.toRowIds) removedLinks.push({ sheetId: owner.sheetId, columnId: link.columnId, fromRowId: rowId, toRowId });
        continue;
      }
      if (targetSheetId === sheetId && link.toRowIds.includes(rowId)) {
        const toRowIds = link.toRowIds.filter(id => id !== rowId);
        removedLinks.push({ sheetId: owner?.sheetId ?? '', columnId: link.columnId, fromRowId: link.fromRowId, toRowId: rowId });
        if (toRowIds.length) retained.push({ ...link, toRowIds });
        continue;
      }
      retained.push(link);
    }
    this.schemaValue.links = retained;
    const edits: SpreadsheetEdit[] = [];

    for (const removed of removedLinks) {
      const owner = this.table(removed.sheetId);
      const ownerColumn = owner?.columns.find(item => item.id === removed.columnId);
      const target = this.table(ownerColumn?.options.linkTargetSheetId ?? '');
      const paired = target?.columns.find(item => item.id === ownerColumn?.options.linkPairColumnId);

      if (owner && ownerColumn && target && paired && removed.fromRowId === rowId && removed.toRowId !== rowId) {
        this.refreshOneBackLinkDisplay(target, paired, ownerColumn, removed.toRowId, edits);
      }
      else if (owner && ownerColumn && removed.fromRowId !== rowId) {
        const ids = this.schemaValue.links.find(link => link.columnId === ownerColumn.id && link.fromRowId === removed.fromRowId)?.toRowIds ?? [];
        const companionError = this.writeLinkCompanion(owner, ownerColumn, removed.fromRowId, ids, edits);

        if (companionError) return this.refused(companionError);
        this.refreshOneLinkDisplay(owner, ownerColumn, removed.fromRowId, edits);
      }
    }
    for (let col = 0; col < sheet.colCount; col++) edits.push({ op: 'set-cell-value', sheetId, address: { row, col }, value: { kind: 'empty' } });

    const error = this.applyEdits(edits);

    if (error) return this.refused(error);
    const entries: SheetDbActivityEntry[] = [];

    for (const removed of removedLinks) entries.push(this.activityFactory.create(actor, removed.sheetId, removed.fromRowId, 'unlink', {
      columnId: removed.columnId, before: removed.toRowId, after: '',
    }));
    const entry = this.activityFactory.create(actor, sheetId, rowId, 'delete-row', { before: JSON.stringify(before) });

    entries.push(entry);
    this.transactionActivity.push(...entries);

    return { result: { ok: true, rowId, activity: entries }, changed: true };
  }

  private setLinks(sheetId: string, columnId: string, rowId: string, toRowIds: string[], actor: SheetDbActor): OperationRun {
    const checked = this.checkLinks(sheetId, columnId, rowId, toRowIds);

    if (!checked.ok) return { result: checked, changed: false };
    const table = this.table(sheetId);
    const column = table?.columns.find(item => item.id === columnId);

    if (!table || !column) return this.refused('The link column no longer exists');
    if (column.options.linkBacklink) return this.setBacklinks(table, column, rowId, toRowIds, actor);
    const nextIds = [...new Set(toRowIds.filter(id => id.trim().length > 0))];
    const existingIndex = this.schemaValue.links.findIndex(link => link.columnId === columnId && link.fromRowId === rowId);
    const oldIds = existingIndex < 0 ? [] : this.schemaValue.links[existingIndex]?.toRowIds ?? [];

    if (JSON.stringify(oldIds) === JSON.stringify(nextIds)) return { result: { ok: true, rowId, columnId, activity: [] }, changed: false };
    if (nextIds.length) {
      const next = { columnId, fromRowId: rowId, toRowIds: nextIds };

      if (existingIndex < 0) this.schemaValue.links.push(next);
      else this.schemaValue.links[existingIndex] = next;
    }
    else if (existingIndex >= 0) this.schemaValue.links.splice(existingIndex, 1);
    const edits: SpreadsheetEdit[] = [];
    const companionError = this.writeLinkCompanion(table, column, rowId, nextIds, edits);

    if (companionError) return this.refused(companionError);
    this.refreshOneLinkDisplay(table, column, rowId, edits);
    const target = this.table(column.options.linkTargetSheetId ?? '');
    const paired = target?.columns.find(item => item.id === column.options.linkPairColumnId);

    if (target && paired) for (const id of new Set([...oldIds, ...nextIds])) this.refreshOneBackLinkDisplay(target, paired, column, id, edits);
    const error = this.applyEdits(edits);

    if (error) return this.refused(error);
    const entries: SheetDbActivityEntry[] = [];

    for (const id of oldIds) if (!nextIds.includes(id)) entries.push(this.activityFactory.create(actor, sheetId, rowId, 'unlink', { columnId, before: id, after: '' }));
    for (const id of nextIds) if (!oldIds.includes(id)) entries.push(this.activityFactory.create(actor, sheetId, rowId, 'link', { columnId, before: '', after: id }));
    this.transactionActivity.push(...entries);

    return { result: { ok: true, rowId, columnId, activity: entries }, changed: true };
  }

  private setBacklinks(table: SheetDbTable, column: SheetDbColumn, rowId: string, sourceRowIds: string[], actor: SheetDbActor): OperationRun {
    const owner = this.columnTable(column.options.linkPairColumnId ?? '');
    const ownerColumn = owner?.columns.find(item => item.id === column.options.linkPairColumnId && item.type === 'link');

    if (!owner || !ownerColumn) return this.refused('The owning link column no longer exists');
    const oldLinks = this.schemaValue.links.filter(link => link.columnId === ownerColumn.id);
    const oldBySource = new Map(oldLinks.map(link => [link.fromRowId, [...link.toRowIds]]));
    const nextBySource = new Map(oldBySource);
    const desiredSources = new Set(sourceRowIds.filter(id => id.trim().length > 0));

    for (const [sourceRowId, targetRowIds] of nextBySource) {
      if (desiredSources.has(sourceRowId) || !targetRowIds.includes(rowId)) continue;
      const remaining = targetRowIds.filter(targetRowId => targetRowId !== rowId);

      if (remaining.length) nextBySource.set(sourceRowId, remaining);
      else nextBySource.delete(sourceRowId);
    }
    for (const sourceRowId of sourceRowIds) {
      const targetRowIds = nextBySource.get(sourceRowId) ?? [];

      nextBySource.set(sourceRowId, ownerColumn.options.allowMultiple === false ? [rowId]
        : targetRowIds.includes(rowId) ? targetRowIds : [...targetRowIds, rowId]);
    }
    const changedSources = new Set([...oldBySource.keys(), ...nextBySource.keys()]);
    const entries: SheetDbActivityEntry[] = [];

    for (const sourceRowId of changedSources) {
      const oldIds = oldBySource.get(sourceRowId) ?? [];
      const nextIds = nextBySource.get(sourceRowId) ?? [];

      if (JSON.stringify(oldIds) === JSON.stringify(nextIds)) continue;
      for (const targetRowId of oldIds) if (!nextIds.includes(targetRowId)) entries.push(this.activityFactory.create(actor, owner.sheetId, sourceRowId, 'unlink', {
        columnId: ownerColumn.id, before: targetRowId, after: '',
      }));
      for (const targetRowId of nextIds) if (!oldIds.includes(targetRowId)) entries.push(this.activityFactory.create(actor, owner.sheetId, sourceRowId, 'link', {
        columnId: ownerColumn.id, before: '', after: targetRowId,
      }));
    }
    if (!entries.length) return { result: { ok: true, rowId, columnId: column.id, activity: [] }, changed: false };
    this.schemaValue.links = [
      ...this.schemaValue.links.filter(link => link.columnId !== ownerColumn.id),
      ...[...nextBySource.entries()].map(([fromRowId, toRowIds]) => ({ columnId: ownerColumn.id, fromRowId, toRowIds })),
    ];
    const edits: SpreadsheetEdit[] = [];
    for (const sourceRowId of changedSources) {
      const companionError = this.writeLinkCompanion(owner, ownerColumn, sourceRowId, nextBySource.get(sourceRowId) ?? [], edits);

      if (companionError) return this.refused(companionError);
    }
    const displayError = this.refreshAllLinkDisplays(edits, actor);
    const error = displayError ?? this.applyEdits(edits);

    if (error) return this.refused(error);
    this.transactionActivity.push(...entries);

    return { result: { ok: true, rowId, columnId: column.id, activity: entries }, changed: true };
  }

  private saveView(view: SheetDbView, actor: SheetDbActor): OperationRun {
    const checked = this.checkView(view);

    if (!checked.ok) return { result: checked, changed: false };
    const index = this.schemaValue.views.findIndex(item => item.id === view.id);
    const before = index < 0 ? undefined : this.schemaValue.views[index];

    if (before && JSON.stringify(before) === JSON.stringify(view)) return { result: { ok: true, activity: [] }, changed: false };
    if (index < 0) this.schemaValue.views.push(this.clone(view));
    else this.schemaValue.views[index] = this.clone(view);
    const entry = this.activityFactory.create(actor, view.sheetId, '', 'schema', {
      before: before ? JSON.stringify(before) : '', after: `save-view:${ view.id }`,
    });

    return this.changed([entry]);
  }

  private deleteView(viewId: string, actor: SheetDbActor): OperationRun {
    const index = this.schemaValue.views.findIndex(view => view.id === viewId);

    if (index < 0) return { result: { ok: true, activity: [] }, changed: false };
    const [view] = this.schemaValue.views.splice(index, 1);
    const entry = this.activityFactory.create(actor, view?.sheetId ?? '', '', 'schema', { before: `delete-view:${ viewId }` });

    return this.changed([entry]);
  }

  private saveGrant(grant: SheetDbSchema['pages'][number], actor: SheetDbActor): OperationRun {
    const checked = this.checkGrant(grant);

    if (!checked.ok) return { result: checked, changed: false };
    const index = this.schemaValue.pages.findIndex(item => item.pageFileId === grant.pageFileId);
    const before = index < 0 ? undefined : this.schemaValue.pages[index];
    const savedGrant = before ? { ...grant, id:before.id } : grant;

    if (before && JSON.stringify(before) === JSON.stringify(savedGrant)) return { result: { ok: true, activity: [] }, changed: false };
    if (index < 0) this.schemaValue.pages.push(this.clone(savedGrant));
    else this.schemaValue.pages[index] = this.clone(savedGrant);
    const entry = this.activityFactory.create(actor, savedGrant.sheetId, '', 'schema', {
      before: before ? JSON.stringify(before) : '', after: `save-page-grant:${ savedGrant.id }`,
    });

    return this.changed([entry]);
  }

  private deleteGrant(grantId: string, actor: SheetDbActor): OperationRun {
    const index = this.schemaValue.pages.findIndex(grant => grant.id === grantId);

    if (index < 0) return { result: { ok: true, activity: [] }, changed: false };
    const [grant] = this.schemaValue.pages.splice(index, 1);
    const entry = this.activityFactory.create(actor, grant?.sheetId ?? '', '', 'schema', { before: `delete-page-grant:${ grantId }` });

    return this.changed([entry]);
  }

  private assignMissingRowIds(actor: SheetDbActor): { edits: SpreadsheetEdit[]; activity: SheetDbActivityEntry[] } {
    const edits: SpreadsheetEdit[] = [];
    const activity: SheetDbActivityEntry[] = [];

    for (const table of this.schemaValue.tables) {
      const sheet = this.sheet(table.sheetId);

      if (!sheet) continue;
      const recordRows = this.tableRecordRows(table, this.rowIdColumn(table));
      let rowIdCol = this.rowIdColumn(table);
      const movedIds = new Map<number, string>();

      if (rowIdCol < 0) {
        rowIdCol = Math.max(sheet.colCount, table.columns.length);
        edits.push(this.textEdit(table.sheetId, { row: table.headerRow, col: rowIdCol }, SHEET_DB_ROW_ID_HEADER));
        edits.push({ op: 'set-col-hidden', sheetId: table.sheetId, col: rowIdCol, hidden: true });
      }
      else if (rowIdCol < sheet.colCount - 1) {
        const oldColumn = rowIdCol;

        rowIdCol = sheet.colCount;
        edits.push(this.textEdit(table.sheetId, { row: table.headerRow, col: oldColumn }, ''));
        edits.push({ op: 'set-col-hidden', sheetId: table.sheetId, col: oldColumn, hidden: false });
        edits.push(this.textEdit(table.sheetId, { row: table.headerRow, col: rowIdCol }, SHEET_DB_ROW_ID_HEADER));
        edits.push({ op: 'set-col-hidden', sheetId: table.sheetId, col: rowIdCol, hidden: true });
        for (let row = table.headerRow + 1; row < sheet.rowCount; row++) {
          const existing = this.cellText(this.document.readCell(table.sheetId, { row, col: oldColumn }).value).trim();

          if (!existing) continue;
          movedIds.set(row, existing);
          edits.push(this.textEdit(table.sheetId, { row, col: rowIdCol }, existing));
          edits.push(this.textEdit(table.sheetId, { row, col: oldColumn }, ''));
        }
      }
      else edits.push({ op: 'set-col-hidden', sheetId: table.sheetId, col: rowIdCol, hidden: true });
      const seen = new Set<string>();

      for (const row of recordRows) {
        const moved = movedIds.get(row);

        const current = moved ?? this.cellText(this.document.readCell(table.sheetId, { row, col: rowIdCol }).value).trim();

        if (!current && !this.hasTableRowData(table, row) && !moved) continue;
        const duplicate = !!current && seen.has(current);
        let id = moved && !duplicate ? moved : current && !duplicate ? current : this.provisionalRowId(table, row);

        if (!id) id = this.idFactory.create('row');
        seen.add(id);

        if (current !== id) {
          edits.push(this.textEdit(table.sheetId, { row, col: rowIdCol }, id));
          activity.push(this.activityFactory.create(actor, table.sheetId, id, 'update', { before: current, after: id }));
        }
      }
    }

    return { edits, activity };
  }

  private repairLinks(actor: SheetDbActor): { ok: true } | { ok: false; reason: string } {
    if (!this.schemaValue.links.length) return { ok: true };
    const indexes = new Map(this.schemaValue.tables.map(table => [table.sheetId, this.rowIndex(table)]));
    const next: SheetDbSchema['links'] = [];
    const removed: Array<{ sheetId: string; columnId: string; fromRowId: string; toRowId: string }> = [];

    for (const link of this.schemaValue.links) {
      const owner = this.columnTable(link.columnId);
      const column = owner?.columns.find(item => item.id === link.columnId);
      const targetIndex = column?.options.linkTargetSheetId ? indexes.get(column.options.linkTargetSheetId) : undefined;
      const sourceIndex = owner ? indexes.get(owner.sheetId) : undefined;

      if (!owner || !column || !sourceIndex?.has(link.fromRowId)) {
        for (const toRowId of link.toRowIds) removed.push({ sheetId: owner?.sheetId ?? '', columnId: link.columnId, fromRowId: link.fromRowId, toRowId });
        continue;
      }
      const valid = link.toRowIds.filter(id => targetIndex?.has(id));

      for (const toRowId of link.toRowIds) if (!valid.includes(toRowId)) removed.push({ sheetId: owner.sheetId, columnId: link.columnId, fromRowId: link.fromRowId, toRowId });
      if (valid.length) next.push({ ...link, toRowIds: valid });
    }
    const changedRows = new Set(removed.map(item => `${ item.columnId }\u0000${ item.fromRowId }`));

    if (removed.length) this.schemaValue.links = next;
    const edits: SpreadsheetEdit[] = [];

    for (const key of changedRows) {
      const [columnId, fromRowId] = key.split('\u0000');
      const owner = this.columnTable(columnId ?? '');
      const column = owner?.columns.find(candidate => candidate.id === columnId);

      if (!owner || !column || !this.rowIndex(owner).has(fromRowId ?? '')) continue;
      const ids = this.schemaValue.links.find(link => link.columnId === columnId && link.fromRowId === fromRowId)?.toRowIds ?? [];
      const companionError = this.writeLinkCompanion(owner, column, fromRowId ?? '', ids, edits);

      if (companionError) return { ok: false, reason: companionError };
      this.refreshOneLinkDisplay(owner, column, fromRowId ?? '', edits);
    }

    for (const item of removed) {
      const owner = this.columnTable(item.columnId);
      const column = owner?.columns.find(candidate => candidate.id === item.columnId);
      const target = this.table(column?.options.linkTargetSheetId ?? '');
      const paired = target?.columns.find(candidate => candidate.id === column?.options.linkPairColumnId);

      if (owner && column && target && paired && this.rowIndex(target).has(item.toRowId)) this.refreshOneBackLinkDisplay(target, paired, column, item.toRowId, edits);
    }
    const displayError = this.refreshAllLinkDisplays(edits, actor);
    const error = displayError ?? this.applyEdits(edits);

    if (error) return { ok: false, reason: error };
    for (const item of removed) this.transactionActivity.push(this.activityFactory.create(actor, item.sheetId, item.fromRowId, 'unlink', {
      columnId: item.columnId, before: item.toRowId, after: '',
    }));

    return { ok: true };
  }

  private recomputeRollups(actor: SheetDbActor): string | null {
    const edits: SpreadsheetEdit[] = [];
    const changed: Array<{ sheetId: string; rowId: string; columnId: string; before: SheetDbCellValue; after: SheetDbCellValue }> = [];
    this.rowIndexCache = new Map(this.schemaValue.tables.map(item => [item.sheetId, this.scanRowIndex(item)]));
    this.primaryTextCache = new Map();
    this.linkCache = new Map(this.schemaValue.links.map(link => [`${ link.columnId}\u0000${ link.fromRowId }`, [...link.toRowIds]]));
    this.reverseLinkCache = this.buildReverseLinkCache();

    try {
      for (const table of this.schemaValue.tables) {
        const rows = this.rowIndex(table);

        for (const column of table.columns.filter(item => item.type === 'rollup')) {
          const linkColumn = table.columns.find(item => item.id === column.options.rollupLinkColumnId && item.type === 'link');
          const target = linkColumn?.options.linkTargetSheetId ? this.table(linkColumn.options.linkTargetSheetId) : undefined;
          const targetColumn = target?.columns.find(item => item.id === column.options.rollupTargetColumnId);

          if (!linkColumn || !target || !targetColumn) continue;
          const colIndex = this.columnIndex(table, column);

          if (colIndex < 0) continue;

          for (const [rowId, physicalRow] of rows) {
            const aggregate = this.aggregateRollup(rowId, linkColumn, target, targetColumn, column.options.rollupAggregate ?? 'count');
            const typed: SheetDbCellValue = { type: 'rollup', value: aggregate };
            const current = this.valueCodec.read(column, this.document.readCell(table.sheetId, { row: physicalRow, col: colIndex }));

            if (JSON.stringify(current) === JSON.stringify(typed)) continue;
            edits.push({ op: 'set-cell-value', sheetId: table.sheetId, address: { row: physicalRow, col: colIndex }, value: this.valueCodec.rollupCell(aggregate) });
            changed.push({ sheetId: table.sheetId, rowId, columnId: column.id, before: current, after: typed });
          }
        }
      }
    }
    finally {
      this.rowIndexCache = null;
      this.primaryTextCache = null;
      this.linkCache = null;
      this.reverseLinkCache = null;
    }
    const error = this.applyEdits(edits);

    if (error) return error;
    for (const change of changed) this.transactionActivity.push(this.activityFactory.create(actor, change.sheetId, change.rowId, 'update', {
      columnId: change.columnId, before: JSON.stringify(change.before), after: JSON.stringify(change.after),
    }));

    return null;
  }

  private aggregateRollup(
    sourceRowId: string,
    linkColumn: SheetDbColumn,
    target: SheetDbTable,
    targetColumn: SheetDbColumn,
    aggregate: NonNullable<SheetDbColumnOptions['rollupAggregate']>,
  ): number | string | null {
    let linked = this.linkCache?.get(`${ linkColumn.id }\u0000${ sourceRowId }`)
      ?? this.schemaValue.links.find(link => link.columnId === linkColumn.id && link.fromRowId === sourceRowId)?.toRowIds ?? [];
    if (linkColumn.options.linkBacklink) {
      linked = this.reverseLinkCache?.get(`${ linkColumn.id }\u0000${ sourceRowId }`) ?? [];
    }
    const index = this.rowIndex(target);
    const values = linked.map(id => {
      const row = index.get(id);

      return row === undefined ? { type: 'empty' } as SheetDbCellValue
        : this.valueCodec.read(targetColumn, this.document.readCell(target.sheetId, { row, col: this.columnIndex(target, targetColumn) }));
    }).filter(value => value.type !== 'empty' && value.type !== 'invalid');

    if (aggregate === 'count') return linked.filter(id => index.has(id)).length;
    if (aggregate === 'list') return values.map(value => this.displayTypedValue(value)).filter(Boolean).join(', ');
    const numbers = values.flatMap(value => value.type === 'number' || value.type === 'currency' || (value.type === 'rollup' && typeof value.value === 'number')
      ? [value.type === 'rollup' ? value.value as number : value.value] : []);

    if (!numbers.length) return aggregate === 'sum' || aggregate === 'avg' ? 0 : null;
    if (aggregate === 'sum') return numbers.reduce((total, value) => total + value, 0);
    if (aggregate === 'avg') return numbers.reduce((total, value) => total + value, 0) / numbers.length;
    if (aggregate === 'min') return Math.min(...numbers);
    return Math.max(...numbers);
  }

  private refreshPrimaryDisplays(sheetId: string, actor?: SheetDbActor): string | null {
    if (!this.table(sheetId)) return null;
    const edits: SpreadsheetEdit[] = [];
    const error = this.refreshAllLinkDisplays(edits, actor);

    if (error) return error;
    return this.applyEdits(edits);
  }

  private refreshAllLinkDisplays(edits: SpreadsheetEdit[], actor?: SheetDbActor): string | null {
    const ownCache = this.rowIndexCache === null;

    if (ownCache) {
      this.rowIndexCache = new Map(this.schemaValue.tables.map(item => [item.sheetId, this.scanRowIndex(item)]));
      this.primaryTextCache = new Map();
    }
    const reverse = new Map<string, string[]>();

    try {
      for (const link of this.schemaValue.links) {
        const owner = this.columnTable(link.columnId);
        const column = owner?.columns.find(item => item.id === link.columnId);
        const target = column?.options.linkTargetSheetId ? this.table(column.options.linkTargetSheetId) : undefined;
        const pairId = column?.options.linkPairColumnId;

        if (!owner || !column || !target || !pairId) continue;
        for (const toRowId of link.toRowIds) {
          const key = JSON.stringify([target.sheetId, pairId, toRowId]);
          const sourceIds = reverse.get(key) ?? [];

          sourceIds.push(link.fromRowId);
          reverse.set(key, sourceIds);
        }
        this.pushLinkDisplay(owner, column, link.fromRowId, this.linkLabels(column, link.toRowIds), edits, actor);
      }
      for (const [key, sourceIds] of reverse) {
        const [sheetId, columnId, rowId] = JSON.parse(key) as string[];
        const table = this.table(sheetId ?? '');
        const paired = table?.columns.find(item => item.id === columnId);
        const owner = this.columnTable(paired?.options.linkPairColumnId ?? '');
        const ownerColumn = owner?.columns.find(item => item.id === paired?.options.linkPairColumnId);

        if (!table || !paired || !owner || !ownerColumn || !rowId) continue;
        this.pushLinkDisplay(table, paired, rowId, this.primaryLabels(owner, sourceIds), edits, actor);
      }
    }
    finally {
      if (ownCache) {
        this.rowIndexCache = null;
        this.primaryTextCache = null;
      }
    }

    return null;
  }

  private buildReverseLinkCache(): Map<string, string[]> {
    const output = new Map<string, string[]>();

    for (const link of this.schemaValue.links) {
      const owner = this.columnTable(link.columnId);
      const column = owner?.columns.find(item => item.id === link.columnId);
      const pairId = column?.options.linkPairColumnId;

      if (!pairId) continue;
      for (const toRowId of link.toRowIds) {
        const key = `${ pairId }\u0000${ toRowId }`;
        const ids = output.get(key) ?? [];

        ids.push(link.fromRowId);
        output.set(key, ids);
      }
    }

    return output;
  }

  private refreshOneLinkDisplay(table: SheetDbTable, column: SheetDbColumn, rowId: string, edits: SpreadsheetEdit[]): void {
    const ids = this.schemaValue.links.find(link => link.columnId === column.id && link.fromRowId === rowId)?.toRowIds ?? [];

    this.pushLinkDisplay(table, column, rowId, this.linkLabels(column, ids), edits);
  }

  private refreshOneBackLinkDisplay(target: SheetDbTable, paired: SheetDbColumn, ownerColumn: SheetDbColumn, targetRowId: string, edits: SpreadsheetEdit[]): void {
    const ids = this.schemaValue.links.filter(link => link.columnId === ownerColumn.id && link.toRowIds.includes(targetRowId)).map(link => link.fromRowId);
    const owner = this.columnTable(ownerColumn.id);

    if (owner) this.pushLinkDisplay(target, paired, targetRowId, this.primaryLabels(owner, ids), edits);
  }

  private pushLinkDisplay(table: SheetDbTable, column: SheetDbColumn, rowId: string, labels: string[], edits: SpreadsheetEdit[], actor?: SheetDbActor): void {
    const row = this.rowIndex(table).get(rowId);

    if (row === undefined) return;
    const col = this.columnIndex(table, column);

    if (col < 0) return;
    const text = labels.join(', ');
    const current = this.cellText(this.document.readCell(table.sheetId, { row, col }).value);

    if (current !== text) {
      edits.push(this.textEdit(table.sheetId, { row, col }, text));
      if (actor) this.transactionActivity.push(this.activityFactory.create(actor, table.sheetId, rowId, 'update', { columnId: column.id, before: current, after: text }));
    }
  }

  private linkLabels(column: SheetDbColumn, rowIds: readonly string[]): string[] {
    const target = this.table(column.options.linkTargetSheetId ?? '');

    if (!target) return [];
    return this.primaryLabels(target, rowIds);
  }

  private primaryLabels(table: SheetDbTable, rowIds: readonly string[]): string[] {
    const rows = this.rowIndex(table);

    return rowIds.map(id => rows.has(id) ? this.primaryText(table, id) : 'missing');
  }

  private primaryText(table: SheetDbTable, rowId: string): string {
    const cached = this.primaryTextCache?.get(table.sheetId)?.get(rowId);

    if (cached !== undefined) return cached;
    const row = this.rowIndex(table).get(rowId);

    if (row === undefined) return '';
    const primary = table.columns.find(column => column.primary) ?? table.columns.find(column => column.type === 'text') ?? table.columns[0];

    if (!primary) return rowId;
    const primaryIndex = this.columnIndex(table, primary);

    if (primaryIndex < 0) return rowId;
    const value = this.document.readCell(table.sheetId, { row, col: primaryIndex }).value;
    const text = this.cellText(value).trim();

    const output = text || rowId;

    if (this.primaryTextCache) {
      const perSheet = this.primaryTextCache.get(table.sheetId) ?? new Map<string, string>();

      perSheet.set(rowId, output);
      this.primaryTextCache.set(table.sheetId, perSheet);
    }

    return output;
  }

  private readTyped(table: SheetDbTable, column: SheetDbColumn, rowId: string, physicalRow?: number): SheetDbCellValue {
    const row = physicalRow ?? this.rowIndex(table).get(rowId);

    if (row === undefined) return { type: 'empty' };
    if (column.unmapped) return { type: 'invalid', raw: { kind: 'empty' }, reason: `Column ${ column.name } is unmapped in the workbook` };
    if (column.type !== 'link') {
      const columnIndex = this.columnIndex(table, column);

      return columnIndex < 0 ? { type: 'invalid', raw: { kind: 'empty' }, reason: `Column ${ column.name } is unmapped in the workbook` }
        : this.valueCodec.read(column, this.document.readCell(table.sheetId, { row, col: columnIndex }));
    }
    if (column.options.linkBacklink && column.options.linkPairColumnId) {
      const owner = this.columnTable(column.options.linkPairColumnId);
      const rowIds = this.reverseLinkCache?.get(`${ column.id }\u0000${ rowId }`) ?? [];

      return { type: 'link', rowIds, labels: owner ? this.primaryLabels(owner, rowIds) : [] };
    }
    const rowIds = this.linkCache?.get(`${ column.id }\u0000${ rowId }`)
      ?? this.schemaValue.links.find(item => item.columnId === column.id && item.fromRowId === rowId)?.toRowIds ?? [];

    return { type: 'link', rowIds: [...rowIds], labels: this.linkLabels(column, rowIds) };
  }

  private displayTypedValue(value: SheetDbCellValue): string {
    if (value.type === 'empty' || value.type === 'invalid') return '';
    if (value.type === 'text' || value.type === 'url' || value.type === 'contact' || value.type === 'person') return value.text;
    if (value.type === 'status') return value.label;
    if (value.type === 'number' || value.type === 'currency') return String(value.value);
    if (value.type === 'date') return value.iso;
    if (value.type === 'checkbox') return value.checked ? 'TRUE' : 'FALSE';
    if (value.type === 'files') return value.paths.join(', ');
    if (value.type === 'link') return value.labels.join(', ');
    if (value.type === 'rollup') return value.value === null ? '' : String(value.value);
    return '';
  }

  private planValues(table: SheetDbTable, values: Record<string, unknown>, allowLinks = false): { ok: true; values: PlannedValue[] } | { ok: false; reason: string } {
    if (!values || typeof values !== 'object' || Array.isArray(values)) return { ok: false, reason: 'Row values must be an object keyed by column id' };
    const output: PlannedValue[] = [];

    for (const [columnId, input] of Object.entries(values)) {
      const column = table.columns.find(item => item.id === columnId);

      if (!column) return { ok: false, reason: `Column ${ columnId } no longer exists` };
      const col = this.columnIndex(table, column);

      if (col < 0) return { ok: false, reason: `Column ${ column.name } is unmapped in the workbook` };

      if (column.type === 'link') {
        if (!allowLinks) return { ok: false, reason: 'Link columns must be changed with set-links' };
        if (this.linkIdsFromInput(input) === null) return { ok: false, reason: `${ column.name }: link values must be an array of row ids` };
        output.push({ column, col, cell: { kind: 'empty' }, typed: { type: 'link', rowIds: [], labels: [] } });
        continue;
      }
      const result = this.valueCodec.write(column, input);

      if (!result.ok) return { ok: false, reason: `${ column.name }: ${ result.reason }` };
      output.push({ column, col, cell: result.cell, typed: result.typed });
    }

    return { ok: true, values: output };
  }

  private cellEdits(sheetId: string, row: number, col: number, value: CellValue, column: SheetDbColumn): SpreadsheetEdit[] {
    const numberFormat = this.valueCodec.numberFormat(column)?.numberFormat;

    return [{ op: 'set-cell-value', sheetId, address: { row, col }, value, ...(numberFormat ? { numberFormat } : {}) }];
  }

  private formatColumn(table: SheetDbTable, column: SheetDbColumn): string | null {
    const style = this.valueCodec.numberFormat(column);
    const sheet = this.sheet(table.sheetId);

    if (!style || !sheet || sheet.rowCount <= table.headerRow + 1) return null;
    const col = this.columnIndex(table, column);

    if (col < 0) return `Column ${ column.name } is unmapped in the workbook`;

    return this.applyEdits([{
      op: 'set-style', sheetId: table.sheetId,
      range: { start: { row: table.headerRow + 1, col }, end: { row: sheet.rowCount - 1, col } }, style,
    }]);
  }

  private checkLinks(sheetId: string, columnId: string, rowId: string, toRowIds: string[]): SheetDbResult {
    const table = this.table(sheetId);
    const column = table?.columns.find(item => item.id === columnId);

    if (!table || !column || column.type !== 'link') return { ok: false, reason: 'The target column is not a link column' };
    if (!this.rowIndex(table).has(rowId)) return { ok: false, reason: 'The source row no longer exists' };
    if (!Array.isArray(toRowIds) || toRowIds.some(id => typeof id !== 'string')) return { ok: false, reason: 'Link targets must be row ids' };
    const target = column.options.linkBacklink
      ? this.columnTable(column.options.linkPairColumnId ?? '')
      : this.table(column.options.linkTargetSheetId ?? '');

    if (!target) return { ok: false, reason: 'The link target sheet no longer exists' };
    if (column.options.allowMultiple === false && toRowIds.length > 1) return { ok: false, reason: 'This link column allows one target row only' };
    if (new Set(toRowIds).size !== toRowIds.length) return { ok: false, reason: 'A link target row may appear only once' };
    const targetRows = this.rowIndex(target);

    return toRowIds.every(id => targetRows.has(id)) ? { ok: true, activity: [] } : { ok: false, reason: 'One or more link targets no longer exist' };
  }

  private checkView(view: SheetDbView): SheetDbResult {
    const table = this.table(view.sheetId);

    if (!table) return { ok: false, reason: 'A saved view must refer to a database table' };
    if (!view.id?.trim() || !view.name?.trim() || !['grid', 'board', 'calendar', 'timeline', 'form'].includes(view.kind)) return { ok: false, reason: 'View id, name, or kind is invalid' };
    const columnIds = new Set(table.columns.map(column => column.id));

    if (view.filters.some(filter => !columnIds.has(filter.columnId)) || view.sort?.some(sort => !columnIds.has(sort.columnId))) return { ok: false, reason: 'A view filter or sort refers to a missing column' };
    if (view.hiddenColumnIds?.some(id => !columnIds.has(id)) || view.formColumnIds?.some(id => !columnIds.has(id))) return { ok: false, reason: 'A view projection refers to a missing column' };
    if (view.groupByColumnId && !columnIds.has(view.groupByColumnId)) return { ok: false, reason: 'The board grouping column no longer exists' };
    if (view.dateColumnId && !columnIds.has(view.dateColumnId)) return { ok: false, reason: 'The view date column no longer exists' };
    if (view.endDateColumnId && !columnIds.has(view.endDateColumnId)) return { ok: false, reason: 'The view end-date column no longer exists' };

    return { ok: true, activity: [] };
  }

  private checkGrant(grant: SheetDbSchema['pages'][number]): SheetDbResult {
    const table = this.table(grant.sheetId);

    if (!table) return { ok: false, reason: 'A page grant must refer to a database table' };
    if (!grant.id?.trim() || !grant.pageFileId?.trim() || !grant.pagePath?.trim()
      || !['read', 'read-add', 'read-write'].includes(grant.access)) return { ok: false, reason: 'Page grant id, file id, path, or access is invalid' };
    const columnIds = new Set(table.columns.map(column => column.id));

    if (!Array.isArray(grant.columnIds) || grant.columnIds.some(id => !columnIds.has(id))) return { ok: false, reason: 'A page grant cannot expose a missing or hidden column' };
    if (grant.filters?.some(filter => !columnIds.has(filter.columnId))) return { ok: false, reason: 'A page grant filter refers to a missing column' };

    return { ok: true, activity: [] };
  }

  private validColumn(column: Omit<SheetDbColumn, 'id'> & { id?: string } | SheetDbColumn): boolean {
    if (!column.id?.trim() || !column.name?.trim() || !column.options || typeof column.options !== 'object') return false;
    if (!['text', 'number', 'currency', 'status', 'person', 'date', 'link', 'rollup', 'files', 'checkbox', 'url', 'contact'].includes(column.type)) return false;
    if (column.primary && column.type !== 'text') return false;
    if (column.options.currency !== undefined && !/^[A-Za-z]{3}$/.test(column.options.currency)) return false;
    if (column.options.decimals !== undefined && (!Number.isInteger(column.options.decimals) || column.options.decimals < 0 || column.options.decimals > 10)) return false;
    if (column.type === 'status') {
      const options = column.options.statusOptions ?? [];

      if (!options.length || options.some(item => !item.id?.trim() || !item.label?.trim())
        || new Set(options.map(item => item.id)).size !== options.length) return false;
    }
    if (column.type === 'link' && (!column.options.linkTargetSheetId || (column.options.linkBacklink && !column.options.linkPairColumnId))) return false;
    if (column.type === 'rollup' && (!column.options.rollupLinkColumnId || !column.options.rollupTargetColumnId
      || !['count', 'sum', 'avg', 'min', 'max', 'list'].includes(column.options.rollupAggregate ?? 'count'))) return false;
    if (column.type === 'contact' && !['phone', 'email', 'either', undefined].includes(column.options.contactKind)) return false;

    return true;
  }

  private validRollup(table: SheetDbTable, column: SheetDbColumn): boolean {
    const link = table.columns.find(item => item.id === column.options.rollupLinkColumnId && item.type === 'link');
    const target = link?.options.linkTargetSheetId ? this.table(link.options.linkTargetSheetId) : undefined;

    return !!target && target.columns.some(item => item.id === column.options.rollupTargetColumnId);
  }

  private rowIdColumn(table: SheetDbTable): number {
    return this.headerColumn(table, SHEET_DB_ROW_ID_HEADER);
  }

  private headerColumn(table: SheetDbTable, headerName: string): number {
    const sheet = this.sheet(table.sheetId);

    if (!sheet) return -1;

    for (let col = 0; col < Math.max(sheet.colCount, table.columns.length + 1); col++) {
      if (this.cellText(this.document.readCell(table.sheetId, { row: table.headerRow, col }).value).trim() === headerName) return col;
    }

    return -1;
  }

  private columnIndex(table: SheetDbTable, column: SheetDbColumn): number {
    if (column.unmapped) return -1;
    const byName = this.headerColumn(table, column.name);

    if (byName >= 0) {
      column.lastKnownIndex = byName;
      return byName;
    }
    const fallback = column.lastKnownIndex;
    const sheet = this.sheet(table.sheetId);

    if (fallback !== undefined && sheet && fallback >= 0 && fallback < sheet.colCount && this.columnCompatible(table, column, fallback)) {
      column.lastKnownIndex = fallback;
      column.unmapped = false;
      const actualName = this.cellText(this.document.readCell(table.sheetId, { row: table.headerRow, col: fallback }).value).trim();

      if (actualName) column.name = actualName;
      return fallback;
    }
    column.unmapped = true;
    return -1;
  }

  private reconcileColumnMappings(): void {
    for (const table of this.schemaValue.tables) {
      const sheet = this.sheet(table.sheetId);

      if (!sheet) {
        for (const column of table.columns) column.unmapped = true;
        continue;
      }
      const available = new Map<string, number[]>();

      for (let col = 0; col < sheet.colCount; col++) {
        const name = this.cellText(this.document.readCell(table.sheetId, { row: table.headerRow, col }).value).trim();

        if (!name || name === SHEET_DB_ROW_ID_HEADER || name.startsWith(SHEET_DB_LINK_COMPANION_PREFIX)) continue;
        const key = name.toLocaleLowerCase('en-US');
        const positions = available.get(key) ?? [];

        positions.push(col);
        available.set(key, positions);
      }
      const used = new Set<number>();

      for (const column of table.columns) {
        const candidates = available.get(column.name.toLocaleLowerCase('en-US')) ?? [];
        const byName = candidates.find(index => !used.has(index));
        const fallback = column.lastKnownIndex;
        const byPosition = byName === undefined && fallback !== undefined && fallback >= 0 && fallback < sheet.colCount
          && !used.has(fallback) && this.columnCompatible(table, column, fallback) ? fallback : undefined;
        const index = byName ?? byPosition;

        if (index === undefined) {
          column.unmapped = true;
          continue;
        }
        column.lastKnownIndex = index;
        column.unmapped = false;
        used.add(index);
        if (byName === undefined) {
          const actualName = this.cellText(this.document.readCell(table.sheetId, { row: table.headerRow, col: index }).value).trim();

          if (actualName) column.name = actualName;
        }
      }
    }
  }

  private markFormulaColumnsReadOnly():void {
    for (const table of this.schemaValue.tables) {
      const sheet = this.sheet(table.sheetId);

      if (!sheet) continue;
      const rows = [...this.rowIndex(table).values()];
      for (const column of table.columns) {
        const col = this.columnIndex(table, column);
        let formulaFound = false;

        if (col >= 0) {
          for (const row of rows) {
            if (this.document.readCell(table.sheetId, { row, col }).formula !== undefined) {
              formulaFound = true;
              break;
            }
          }
        }
        column.readOnly = formulaFound;
      }
    }
  }

  private columnCompatible(table: SheetDbTable, column: SheetDbColumn, physicalIndex: number): boolean {
    if (column.type === 'link') return true;
    const sheet = this.sheet(table.sheetId);

    if (!sheet) return false;
    for (let row = table.headerRow + 1; row < sheet.rowCount; row++) {
      if (this.valueCodec.read(column, this.document.readCell(table.sheetId, { row, col: physicalIndex })).type === 'invalid') return false;
    }
    return true;
  }

  private linkCompanionHeader(column: SheetDbColumn): string {
    return column.options.linkCompanionColumnId ?? `${ SHEET_DB_LINK_COMPANION_PREFIX }${ column.id }`;
  }

  private linkCompanionColumn(table: SheetDbTable, column: SheetDbColumn): number {
    return this.headerColumn(table, this.linkCompanionHeader(column));
  }

  private ensureLinkCompanionColumns(): string | null {
    for (const table of this.schemaValue.tables) {
      for (const column of table.columns) {
        if (column.type !== 'link' || column.options.linkBacklink) continue;
        const error = this.ensureLinkCompanionColumn(table, column);

        if (error) return error;
      }
    }

    return null;
  }

  private ensureLinkCompanionColumn(table: SheetDbTable, column: SheetDbColumn): string | null {
    const header = this.linkCompanionHeader(column);
    let index = this.linkCompanionColumn(table, column);
    const sheet = this.sheet(table.sheetId);

    if (!sheet) return 'The source sheet for a link companion column no longer exists';
    if (index < 0) {
      const rowIdIndex = this.rowIdColumn(table);

      if (rowIdIndex < 0) return 'The source table is missing its hidden row-id column';
      const error = this.applyEdits([
        { op: 'insert-cols', sheetId: table.sheetId, index: rowIdIndex, count: 1 },
        this.textEdit(table.sheetId, { row: table.headerRow, col: rowIdIndex }, header),
        { op: 'set-col-hidden', sheetId: table.sheetId, col: rowIdIndex, hidden: true },
      ]);

      if (error) return error;
      index = rowIdIndex;
    }
    else {
      const error = this.applyEdits([{ op: 'set-col-hidden', sheetId: table.sheetId, col: index, hidden: true }]);

      if (error) return error;
    }
    column.options.linkCompanionColumnId = header;
    const rows = this.rowIndex(table);
    const edits: SpreadsheetEdit[] = [];

    for (const [rowId, row] of rows) {
      const ids = this.schemaValue.links.find(link => link.columnId === column.id && link.fromRowId === rowId)?.toRowIds ?? [];
      const text = ids.join(',');
      const current = this.cellText(this.document.readCell(table.sheetId, { row, col: index }).value);

      if (current !== text) edits.push(this.textEdit(table.sheetId, { row, col: index }, text));
    }

    return this.applyEdits(edits);
  }

  private writeLinkCompanion(table: SheetDbTable, column: SheetDbColumn, rowId: string, rowIds: readonly string[], edits: SpreadsheetEdit[]): string | null {
    const row = this.rowIndex(table).get(rowId);
    const index = this.linkCompanionColumn(table, column);

    if (row === undefined) return null;
    if (index < 0) return `The hidden link id companion for ${ column.name } is missing`;
    const text = rowIds.join(',');
    const current = this.cellText(this.document.readCell(table.sheetId, { row, col: index }).value);

    if (current !== text) edits.push(this.textEdit(table.sheetId, { row, col: index }, text));
    return null;
  }

  private removeLinkCompanionColumn(table: SheetDbTable, column: SheetDbColumn): string | null {
    const index = this.linkCompanionColumn(table, column);

    if (index < 0) return null;
    return this.applyEdits([{ op: 'delete-cols', sheetId: table.sheetId, index, count: 1 }]);
  }

  private loadLinkCompanionCache(): void {
    const replaced = new Set<string>();
    const loaded: SheetDbSchema['links'] = [];

    for (const table of this.schemaValue.tables) {
      const rowIds = this.rowIndex(table);

      for (const column of table.columns) {
        if (column.type !== 'link' || column.options.linkBacklink) continue;
        const companionIndex = this.linkCompanionColumn(table, column);

        if (companionIndex < 0) continue;
        column.options.linkCompanionColumnId = this.linkCompanionHeader(column);
        replaced.add(column.id);
        for (const [rowId, row] of rowIds) {
          const raw = this.cellText(this.document.readCell(table.sheetId, { row, col: companionIndex }).value).trim();
          const toRowIds = [...new Set(raw.split(',').map(id => id.trim()).filter(Boolean))];

          if (toRowIds.length) loaded.push({ columnId: column.id, fromRowId: rowId, toRowIds });
        }
      }
    }
    if (replaced.size) this.schemaValue.links = [...this.schemaValue.links.filter(link => !replaced.has(link.columnId)), ...loaded];
  }

  private rowIndex(table: SheetDbTable): Map<string, number> {
    const cached = this.rowIndexCache?.get(table.sheetId);

    if (cached) return cached;
    return this.scanRowIndex(table);
  }

  private scanRowIndex(table: SheetDbTable): Map<string, number> {
    const sheet = this.sheet(table.sheetId);
    const idColumn = this.rowIdColumn(table);
    const output = new Map<string, number>();

    if (!sheet) return output;
    const dataColumns = this.tableColumnIndexes(table);
    const seen = new Set<string>();
    let attached = true;

    for (let row = table.headerRow + 1; row < sheet.rowCount; row++) {
      const id = idColumn < 0 ? '' : this.cellText(this.document.readCell(table.sheetId, { row, col: idColumn }).value).trim();

      if (id) {
        attached = true;
        if (!seen.has(id)) {
          output.set(id, row);
          seen.add(id);
        }
        else output.set(this.provisionalRowId(table, row), row);
        continue;
      }
      const hasData = this.hasTableRowDataAtColumns(table, row, dataColumns);
      if (!hasData) {
        attached = false;
        continue;
      }
      if (attached) output.set(this.provisionalRowId(table, row), row);
    }

    return output;
  }

  /**
   * Physical rows that are table records. A row with a row id is always a record, wherever it sits, so
   * deleting a middle record or a legacy blank row never hides the rows below. A row with data but no id is
   * a record only while it is contiguous with the records above; a blank row detaches what follows, so a
   * totals block below a blank row stays out of the table.
   */
  private tableRecordRows(table: SheetDbTable, idColumn: number): number[] {
    const sheet = this.sheet(table.sheetId);
    const rows: number[] = [];

    if (!sheet) return rows;
    const dataColumns = this.tableColumnIndexes(table);
    let attached = true;

    for (let row = table.headerRow + 1; row < sheet.rowCount; row++) {
      const id = idColumn < 0 ? '' : this.cellText(this.document.readCell(table.sheetId, { row, col: idColumn }).value).trim();

      if (id) {
        rows.push(row);
        attached = true;
      }
      else if (!this.hasTableRowDataAtColumns(table, row, dataColumns)) attached = false;
      else if (attached) rows.push(row);
    }

    return rows;
  }

  private hasTableRowData(table: SheetDbTable, row: number): boolean {
    return this.hasTableRowDataAtColumns(table, row, this.tableColumnIndexes(table));
  }

  private tableColumnIndexes(table: SheetDbTable): number[] {
    return table.columns.map(column => this.columnIndex(table, column)).filter(index => index >= 0);
  }

  private hasTableRowDataAtColumns(table: SheetDbTable, row: number, columns: readonly number[]): boolean {
    for (const index of columns) {
      const cell = this.document.readCell(table.sheetId, { row, col: index });

      if (cell.value.kind !== 'empty' || cell.formula !== undefined) return true;
    }

    return false;
  }

  private provisionalRowId(table: SheetDbTable, row: number): string {
    const fingerprint = this.rowFingerprint(table, row);
    let rows = this.provisionalRows.get(table.sheetId);

    if (!rows) {
      rows = new Map();
      this.provisionalRows.set(table.sheetId, rows);
    }
    const previous = rows.get(row);

    if (previous?.fingerprint === fingerprint) return previous.rowId;
    const provisional = { rowId: this.idFactory.create('row'), fingerprint };

    rows.set(row, provisional);
    return provisional.rowId;
  }

  private rowFingerprint(table: SheetDbTable, row: number): string {
    return JSON.stringify(table.columns.map(column => {
      const index = this.columnIndex(table, column);

      if (index < 0) return [column.id, null];
      const cell = this.document.readCell(table.sheetId, { row, col: index });

      return [column.id, cell.value, cell.formula ?? null];
    }));
  }

  private hasRowData(sheetId: string, row: number, rowIdColumn: number): boolean {
    const sheet = this.sheet(sheetId);

    if (!sheet) return false;
    for (let col = 0; col < sheet.colCount; col++) {
      if (col === rowIdColumn) continue;
      const cell = this.document.readCell(sheetId, { row, col });

      if (cell.value.kind !== 'empty' || cell.formula !== undefined) return true;
    }

    return false;
  }

  private readRowValues(table: SheetDbTable, rowId: string, row: number): Record<string, SheetDbCellValue> {
    const values: Record<string, SheetDbCellValue> = {};

    for (const column of table.columns) values[column.id] = this.readTyped(table, column, rowId, row);
    return values;
  }

  private cellText(value: CellValue): string {
    if (value.kind === 'text') return value.text;
    if (value.kind === 'number') return value.raw ?? String(value.value);
    if (value.kind === 'date') return value.raw ?? String(value.serial);
    if (value.kind === 'boolean') return value.value ? 'TRUE' : 'FALSE';
    if (value.kind === 'error') return value.code;
    return '';
  }

  private linkIdsFromInput(input: unknown): string[] | null {
    if (input === null || input === undefined || input === '') return [];
    if (Array.isArray(input)) return input.every((item): item is string => typeof item === 'string') ? input.filter(item => item.trim().length > 0) : null;
    if (input && typeof input === 'object' && 'rowIds' in input && Array.isArray((input as { rowIds: unknown }).rowIds)) {
      const ids = (input as { rowIds: unknown[] }).rowIds;

      return ids.every((item): item is string => typeof item === 'string') ? ids.filter(item => item.trim().length > 0) : null;
    }

    return null;
  }

  private insertPairedColumn(table: SheetDbTable, column: SheetDbColumn): string | null {
    const index = this.columnInsertionIndex(table, table.columns.length);

    if (index < 0) return 'The target table column order cannot be mapped in the workbook';
    const error = this.applyEdits([
      { op: 'insert-cols', sheetId: table.sheetId, index, count: 1 },
      this.textEdit(table.sheetId, { row: table.headerRow, col: index }, column.name),
    ]);

    if (error) return error;
    table.columns.splice(index, 0, column);

    return this.formatColumn(table, column);
  }

  private removePairedColumn(columnId: string): void {
    const table = this.columnTable(columnId);
    const column = table?.columns.find(item => item.id === columnId);

    if (!table || !column) return;
    const logicalIndex = table.columns.indexOf(column);
    const physicalIndex = this.columnIndex(table, column);

    if (logicalIndex < 0) return;
    const error = physicalIndex < 0 ? null : this.applyEdits([{ op: 'delete-cols', sheetId: table.sheetId, index: physicalIndex, count: 1 }]);

    if (error) throw new Error(error);
    table.columns.splice(logicalIndex, 1);
    this.schemaValue.links = this.schemaValue.links.filter(link => link.columnId !== columnId);
  }

  private columnInsertionIndex(table: SheetDbTable, logicalIndex: number): number {
    if (logicalIndex < 0 || logicalIndex > table.columns.length) return -1;
    const nextColumn = table.columns[logicalIndex];

    if (nextColumn) return this.columnIndex(table, nextColumn);
    const reserved = [this.rowIdColumn(table), ...table.columns
      .filter(column => column.type === 'link' && !column.options.linkBacklink)
      .map(column => this.linkCompanionColumn(table, column))]
      .filter(index => index >= 0);

    if (reserved.length) return Math.min(...reserved);
    const existing = table.columns.map(column => this.columnIndex(table, column)).filter(index => index >= 0);

    return existing.length ? Math.max(...existing) + 1 : 0;
  }

  private uniqueColumnName(table: SheetDbTable, base: string): string {
    const used = new Set(table.columns.map(column => column.name.toLocaleLowerCase('en-US')));
    if (!used.has(base.toLocaleLowerCase('en-US'))) return base;

    let suffix = 2;
    while (used.has(`${ base } ${ suffix }`.toLocaleLowerCase('en-US'))) suffix++;

    return `${ base } ${ suffix }`;
  }

  private table(sheetId: string): SheetDbTable | undefined {
    return this.schemaValue.tables.find(table => table.sheetId === sheetId);
  }

  private columnTable(columnId: string): SheetDbTable | undefined {
    return this.schemaValue.tables.find(table => table.columns.some(column => column.id === columnId));
  }

  private sheet(sheetId: string) {
    return this.document.sheets.find(item => item.id === sheetId);
  }

  private changed(entries: SheetDbActivityEntry[]): OperationRun {
    this.transactionActivity.push(...entries);

    return { result: { ok: true, activity: entries }, changed: true };
  }

  private refused(reason: string): OperationRun {
    return { result: { ok: false, reason }, changed: false };
  }

  private validActor(actor: SheetDbActor): boolean {
    return !!actor && (actor.kind === 'person' || actor.kind === 'agent') && typeof actor.id === 'string' && actor.id.trim().length > 0
      && typeof actor.name === 'string' && actor.name.trim().length > 0;
  }

  private clone<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
  }
}
