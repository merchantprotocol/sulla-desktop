// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SheetValueChangeType } from '@univerjs/preset-sheets-core';
import { ICommandService, Direction } from '@univerjs/core';
import { DeltaColumnWidthCommand, InsertColCommand, InsertRowCommand, RemoveColCommand, RemoveRowCommand, SetColWidthCommand, SetRowHiddenMutation, SetRowVisibleMutation } from '@univerjs/sheets';
import { SetWorksheetColAutoWidthCommand } from '@univerjs/sheets-ui';
import type { ICommandInfo } from '@univerjs/core';
import type { ISheetValueChangedEventParams } from '@univerjs/sheets/lib/types/facade/f-event';
import { createUniver, LocaleType } from '@univerjs/presets';
import SheetsCoreEnUS from '@univerjs/preset-sheets-core/locales/en-US'; // typed locally for legacy Node resolution
import '@univerjs/preset-sheets-core/lib/index.css';

import { UniverSheetsCorePreset } from '@univerjs/preset-sheets-core';

import { SpreadsheetDocumentUniverAdapter } from './SpreadsheetDocumentUniverAdapter';
import {
  SpreadsheetSortFilterController,
  type SpreadsheetFilterValue,
  type SpreadsheetSortDirection,
  type SpreadsheetSortFilterSnapshot,
  type SpreadsheetSortReplay,
} from './SpreadsheetSortFilterController';

import type { CellRange, SpreadsheetDocument, SpreadsheetEdit, SpreadsheetStylePatch } from '@pkg/shared/spreadsheet/SpreadsheetContracts';
import type { SpreadsheetChartType } from '@pkg/shared/spreadsheet/SpreadsheetChartModelBuilder';

type UniverWorkbook = ReturnType<ReturnType<typeof createUniver>['univerAPI']['createWorkbook']>;
interface UniverMergedRangeHandle { getRange():{ startRow:number; startColumn:number; endRow:number; endColumn:number } }

export interface SpreadsheetGridViewportSnapshot {
  activeSheetId:string;
  selection?:{ startRow:number; startColumn:number; endRow:number; endColumn:number };
  scrollPositions:readonly { childPath:readonly number[]; top:number; left:number }[];
}

/** Owns one Univer grid and projects cell edits into the byte-preserving document. */
export class SpreadsheetUniverSession {
  private readonly univer:ReturnType<typeof createUniver>['univer'];
  private readonly univerAPI:ReturnType<typeof createUniver>['univerAPI'];
  private readonly workbook:UniverWorkbook;
  private readonly adapter:SpreadsheetDocumentUniverAdapter;
  private readonly commandService:ICommandService;
  private readonly sortFilter = new SpreadsheetSortFilterController();
  private readonly changeSubscription:{ dispose():void };
  private readonly commandSubscription:{ dispose():void };
  private readonly pendingColumnWidthChanges = new Set<number>();
  private readonly onPointerUp = ():void => { void Promise.resolve().then(() => this.persistPendingColumnWidths()); };
  private restoring = false;
  private historyIntent:'undo' | 'redo' | undefined;
  private disposed = false;

  constructor(
    private readonly container:HTMLElement,
    private readonly document:SpreadsheetDocument,
    fileName:string,
    private readonly applyEdits:(edits:readonly SpreadsheetEdit[]) => boolean,
    private readonly reportError:(message:string) => void,
    private readonly refreshGrid:(activeSheetId:string) => void,
  ) {
    this.adapter = new SpreadsheetDocumentUniverAdapter(document);
    const created = createUniver({
      locale:LocaleType.EN_US,
      locales:{ [LocaleType.EN_US]:SheetsCoreEnUS },
      presets:[UniverSheetsCorePreset({ container, header:true, toolbar:false, footer:false, formulaBar:true, contextMenu:true })],
    });
    this.univer = created.univer;
    this.univerAPI = created.univerAPI;
    this.commandService = this.univer.__getInjector().get(ICommandService);
    this.workbook = this.univerAPI.createWorkbook(this.adapter.workbookData(fileName));
    const firstVisible = document.sheets.find(sheet => !sheet.hidden) ?? document.sheets[0];

    if (firstVisible) this.workbook.setActiveSheet(firstVisible.id);
    this.changeSubscription = this.univerAPI.addEvent(this.univerAPI.Event.SheetValueChanged, (event:ISheetValueChangedEventParams) => this.onSheetValueChanged(event));
    this.commandSubscription = this.commandService.onCommandExecuted(command => this.onCommandExecuted(command));
    container.ownerDocument.addEventListener('pointerup', this.onPointerUp, true);
    container.ownerDocument.addEventListener('pointercancel', this.onPointerUp, true);
  }

  activateSheet(sheetId:string):boolean {
    if (this.disposed) return false;
    const sheet = this.workbook.getSheetBySheetId(sheetId);

    if (!sheet) return false;
    this.workbook.setActiveSheet(sheet);
    return true;
  }

  hasUncommittedEdit():boolean {
    const active = this.container.ownerDocument.activeElement;

    return Boolean(active && this.container.contains(active) && active.matches('input, textarea, [contenteditable="true"]'));
  }

  captureViewport():SpreadsheetGridViewportSnapshot {
    const selected = this.workbook.getActiveRange() ?? this.workbook.getActiveCell();
    const bounds = selected?.getRange();

    return {
      activeSheetId:this.workbook.getActiveSheet().getSheetId(),
      ...(bounds ? { selection:{
        startRow:bounds.startRow,
        startColumn:bounds.startColumn,
        endRow:bounds.endRow,
        endColumn:bounds.endColumn,
      } } : {}),
      scrollPositions:this.captureScrollPositions(),
    };
  }

  restoreViewport(snapshot:SpreadsheetGridViewportSnapshot, fallbackSheetId:string):void {
    if (this.disposed) return;
    const activeSheetId = this.activateSheet(snapshot.activeSheetId) ? snapshot.activeSheetId : fallbackSheetId;

    if (activeSheetId !== snapshot.activeSheetId) this.activateSheet(activeSheetId);
    if (snapshot.selection) {
      try {
        const selection = this.workbook.getActiveSheet().getRange(
          snapshot.selection.startRow,
          snapshot.selection.startColumn,
          Math.max(1, snapshot.selection.endRow - snapshot.selection.startRow + 1),
          Math.max(1, snapshot.selection.endColumn - snapshot.selection.startColumn + 1),
        ) as unknown as { activate?:() => void };

        selection.activate?.();
      }
      catch {
        // The selected cell can disappear when the remote edit removes a row or column.
      }
    }
    this.restoreScrollPositions(snapshot.scrollPositions);
  }

  applyStyle(style:SpreadsheetStylePatch):boolean {
    const sheet = this.workbook.getActiveSheet();
    const selected = this.workbook.getActiveRange() ?? this.workbook.getActiveCell();
    const bounds = selected?.getRange();

    if (!selected || !bounds) {
      this.reportError('Select a cell or range before formatting it.');
      return false;
    }
    if (!this.applyEdits([this.adapter.styleEdit(sheet.getSheetId(), bounds, style)])) return false;

    try {
      if (style.bold !== undefined) selected.setFontWeight(style.bold ? 'bold' : 'normal');
      if (style.italic !== undefined) selected.setFontStyle(style.italic ? 'italic' : 'normal');
      if (style.underline !== undefined) selected.setFontLine(style.underline ? 'underline' : 'none');
      if (style.fontColor !== undefined) selected.setFontColor(style.fontColor);
      if (style.fillColor !== undefined) selected.setBackgroundColor(style.fillColor);
      if (style.numberFormat !== undefined) selected.setNumberFormat(style.numberFormat);
      if (style.horizontalAlign !== undefined) selected.setHorizontalAlignment(style.horizontalAlign === 'right' ? 'normal' : style.horizontalAlign);
      if (style.verticalAlign !== undefined) selected.setVerticalAlignment(style.verticalAlign);
      if (style.wrap !== undefined) selected.setWrap(style.wrap);
      if (style.border !== undefined) {
        const borderType = style.border === 'all' ? this.univerAPI.Enum.BorderType.ALL
          : style.border === 'outer' ? this.univerAPI.Enum.BorderType.OUTSIDE
            : style.border === 'bottom' ? this.univerAPI.Enum.BorderType.BOTTOM : this.univerAPI.Enum.BorderType.NONE;

        selected.setBorder(borderType, this.univerAPI.Enum.BorderStyleTypes.THIN, '#000000');
      }
      return true;
    }
    catch (error) {
      this.reportError(this.errorMessage(error));
      return false;
    }
  }

  applyColumnWidth(width:number):boolean {
    const sheet = this.workbook.getActiveSheet();
    const selected = this.workbook.getActiveRange() ?? this.workbook.getActiveCell();
    const bounds = selected?.getRange();

    if (!bounds) {
      this.reportError('Select a cell in the column you want to resize.');
      return false;
    }
    const col = bounds.startColumn;

    if (!this.applyEdits([this.adapter.columnWidthEdit(sheet.getSheetId(), col, width)])) return false;
    try {
      sheet.setColumnWidth(col, width);
      return true;
    }
    catch (error) {
      this.reportError(this.errorMessage(error));
      return false;
    }
  }

  applyFreeze(rows:number, cols:number):boolean {
    const sheet = this.workbook.getActiveSheet();

    if (!this.applyEdits([this.adapter.freezeEdit(sheet.getSheetId(), rows, cols)])) return false;
    try {
      if (!rows && !cols) sheet.cancelFreeze();
      else sheet.setFreeze({ startRow:rows, startColumn:cols, xSplit:cols, ySplit:rows });
      return true;
    }
    catch (error) {
      this.reportError(this.errorMessage(error));
      return false;
    }
  }

  mergeSelection():boolean {
    return this.changeMerge('merge');
  }

  unmergeSelection():boolean {
    return this.changeMerge('unmerge');
  }

  insertRows():boolean {
    return this.changeStructure('insert-rows');
  }

  deleteRows():boolean {
    return this.changeStructure('delete-rows');
  }

  insertColumns():boolean {
    return this.changeStructure('insert-cols');
  }

  deleteColumns():boolean {
    return this.changeStructure('delete-cols');
  }

  createChart(type:SpreadsheetChartType, title:string):boolean {
    if (this.disposed) return false;
    const sheet = this.workbook.getActiveSheet();
    const selected = this.workbook.getActiveRange() ?? this.workbook.getActiveCell();
    const bounds = selected?.getRange();

    if (!selected || !bounds) {
      this.reportError('Select a data range with a header, category labels, and values before inserting a chart.');
      return false;
    }
    try {
      return this.applyEdits([this.adapter.chartEdit(sheet.getSheetId(), bounds, type, title)]);
    }
    catch (error) {
      this.reportError(this.errorMessage(error));
      return false;
    }
  }

  sortColumn(direction:SpreadsheetSortDirection, column?:number):boolean {
    if (this.disposed) return false;
    const sheet = this.workbook.getActiveSheet();
    const selected = this.workbook.getActiveRange() ?? this.workbook.getActiveCell();
    const bounds = selected?.getRange();
    const sortColumn = column ?? bounds?.startColumn;

    if (sortColumn === undefined) {
      this.reportError('Select a column before sorting.');
      return false;
    }
    const edit = this.sortFilter.createSortEdit(this.adapterDocument(), sheet.getSheetId(), sortColumn, direction);

    if (!edit) return true;
    if ((sheet.getMergedRanges() as UniverMergedRangeHandle[]).some((merged:UniverMergedRangeHandle) => this.rangesIntersect(merged.getRange(), edit.range))) {
      this.reportError('Sorting rows that intersect a merged cell is blocked. Unmerge the cells before sorting.');
      return false;
    }
    const before = this.adapter.rangeData(edit.sheetId, edit.range);

    if (!this.applyEdits([edit])) return false;
    const after = this.adapter.rangeData(edit.sheetId, edit.range);
    const rowCount = edit.range.end.row - edit.range.start.row + 1;
    const columnCount = edit.range.end.col - edit.range.start.col + 1;

    try {
      this.restoring = true;
      sheet.getRange(edit.range.start.row, edit.range.start.col, rowCount, columnCount).setValues(after);
      this.sortFilter.recordSort(edit, before, after);
      if (this.sortFilter.hasActiveFilter(edit.sheetId)) this.applyFilterRows(edit.sheetId);
      return true;
    }
    catch (error) {
      this.reportError(`The spreadsheet was sorted but the grid could not refresh: ${ this.errorMessage(error) }`);
      this.applyEdits([this.sortFilter.inverseEdit(edit)]);
      return false;
    }
    finally {
      this.restoring = false;
    }
  }

  toggleFilter(enabled:boolean):boolean {
    if (this.disposed) return false;
    const sheetId = this.workbook.getActiveSheet().getSheetId();

    this.sortFilter.setEnabled(sheetId, enabled);
    this.applyFilterRows(sheetId, !enabled);
    return true;
  }

  filterValues(column:number):readonly SpreadsheetFilterValue[] {
    const sheet = this.workbook.getActiveSheet();
    const summary = this.adapterDocument().sheets.find(item => item.id === sheet.getSheetId());

    if (!summary || summary.rowCount <= 1 || column < 0 || column >= summary.colCount) return [];
    const values = sheet.getRange(1, column, summary.rowCount - 1, 1).getDisplayValues().map((row:readonly string[]) => row[0] ?? '');

    return this.sortFilter.uniqueValues(values);
  }

  filterSelection(column:number):readonly string[] {
    const sheetId = this.workbook.getActiveSheet().getSheetId();

    return this.sortFilter.selectedValues(sheetId, column, this.filterValues(column));
  }

  applyFilter(column:number, values:readonly string[]):boolean {
    if (this.disposed) return false;
    const sheetId = this.workbook.getActiveSheet().getSheetId();
    const available = this.filterValues(column);

    this.sortFilter.setEnabled(sheetId, true);
    this.sortFilter.setSelectedValues(sheetId, column, values, available);
    this.applyFilterRows(sheetId, !this.sortFilter.hasActiveFilter(sheetId));
    return true;
  }

  clearFilter(column:number):boolean {
    if (this.disposed) return false;
    const sheetId = this.workbook.getActiveSheet().getSheetId();

    this.sortFilter.clearColumn(sheetId, column);
    this.applyFilterRows(sheetId, !this.sortFilter.hasActiveFilter(sheetId));
    return true;
  }

  filterSnapshot():SpreadsheetSortFilterSnapshot {
    const sheet = this.workbook.getActiveSheet();
    const sheetId = sheet.getSheetId();
    const summary = this.adapterDocument().sheets.find(item => item.id === sheetId);
    const totalRows = Math.max(0, (summary?.rowCount ?? 0) - 1);
    const selected = this.workbook.getActiveRange() ?? this.workbook.getActiveCell();
    const selectedColumn = selected?.getRange()?.startColumn ?? 0;
    const columns = Array.from({ length:summary?.colCount ?? 0 }, (_, index) => ({
      index,
      label:this.columnLabel(sheet, index),
      width:sheet.getColumnWidth(index),
      filtered:this.sortFilter.isColumnFiltered(sheetId, index),
    }));
    const valuesByColumn = this.filterDisplayValues(sheetId);
    const hiddenCount = this.sortFilter.hiddenRows(sheetId, valuesByColumn, totalRows).length;

    return {
      enabled:this.sortFilter.isEnabled(sheetId),
      active:this.sortFilter.hasActiveFilter(sheetId),
      visibleRows:Math.max(0, totalRows - hiddenCount),
      totalRows,
      selectedColumn,
      selectedColumnLabel:this.columnLabel(sheet, selectedColumn),
      selectedColumnNumeric:this.isNumericColumn(selectedColumn),
      columns,
    };
  }

  isNumericColumn(column:number):boolean {
    const sheetId = this.workbook.getActiveSheet().getSheetId();
    const summary = this.document.sheets.find(item => item.id === sheetId);
    let numeric = false;

    if (!summary || column < 0 || column >= summary.colCount) return false;
    for (let row = 1; row < summary.rowCount; row++) {
      const value = this.document.readCell(sheetId, { row, col:column }).value;

      if (value.kind === 'empty' || (value.kind === 'text' && value.text === '')) continue;
      if (value.kind !== 'number' && value.kind !== 'date') return false;
      numeric = true;
    }

    return numeric;
  }

  undo():boolean {
    return this.runHistoryCommand('undo');
  }

  redo():boolean {
    return this.runHistoryCommand('redo');
  }

  dispose():void {
    if (this.disposed) return;
    this.disposed = true;
    this.changeSubscription.dispose();
    this.commandSubscription.dispose();
    this.container.ownerDocument.removeEventListener('pointerup', this.onPointerUp, true);
    this.container.ownerDocument.removeEventListener('pointercancel', this.onPointerUp, true);
    this.univer.dispose();
  }

  private onCommandExecuted(command:Readonly<ICommandInfo>):void {
    if (this.disposed || this.restoring) return;
    const params = command.params as {
      unitId?:string;
      subUnitId?:string;
      direction?:Direction;
      anchorCol?:number;
      value?:number;
      range?:{ startRow?:number; startColumn?:number; endRow?:number; endColumn?:number };
      ranges?:readonly { startRow?:number; startColumn?:number; endRow?:number; endColumn?:number }[];
    } | undefined;

    if (command.id === DeltaColumnWidthCommand.id) {
      if (Number.isInteger(params?.anchorCol) && (params?.anchorCol as number) >= 0) this.pendingColumnWidthChanges.add(params?.anchorCol as number);
      return;
    }
    const sheet = this.workbook.getActiveSheet();
    const sheetId = params?.subUnitId ?? sheet.getSheetId();

    if (!params || params.unitId && params.unitId !== this.workbook.getId() || sheetId !== sheet.getSheetId()) return;
    if (command.id === SetColWidthCommand.id || command.id === SetWorksheetColAutoWidthCommand.id) {
      const selected = this.workbook.getActiveRange() ?? this.workbook.getActiveCell();
      const selectedBounds = selected?.getRange();
      const ranges = params.ranges?.length ? params.ranges : selectedBounds ? [selectedBounds] : [];
      const columns = new Set<number>();

      for (const range of ranges) {
        if (!Number.isInteger(range.startColumn) || !Number.isInteger(range.endColumn)) continue;
        const startColumn = range.startColumn as number;
        const endColumn = range.endColumn as number;

        for (let column = startColumn; column <= endColumn; column++) columns.add(column);
      }
      this.persistColumnWidths(sheetId, [...columns]);
      return;
    }
    if (![InsertRowCommand.id, InsertColCommand.id, RemoveRowCommand.id, RemoveColCommand.id].includes(command.id)) return;
    const range = params.range;

    if (!range || !this.isValidNativeRange(range)) return;
    const isRow = command.id === InsertRowCommand.id || command.id === RemoveRowCommand.id;
    const isInsert = command.id === InsertRowCommand.id || command.id === InsertColCommand.id;
    const ranges = isInsert ? [range] : (params.ranges?.length ? params.ranges : [range]);
    const edits = ranges
      .filter((candidate):candidate is typeof range => this.isValidNativeRange(candidate))
      .map(candidate => {
        const start = isRow ? candidate.startRow as number : candidate.startColumn as number;
        const end = isRow ? candidate.endRow as number : candidate.endColumn as number;
        const after = isInsert && (isRow ? params.direction === Direction.DOWN : params.direction === Direction.RIGHT);

        return { op:isRow ? (isInsert ? 'insert-rows' : 'delete-rows') : (isInsert ? 'insert-cols' : 'delete-cols'), sheetId, index:after ? end + 1 : start, count:end - start + 1 } as SpreadsheetEdit & { index:number; count:number };
      })
      .sort((left, right) => isInsert ? left.index - right.index : right.index - left.index);

    if (!edits.length) return;
    this.applyEdits(edits);
    this.refreshGrid(sheetId);
  }

  private isValidNativeRange(range:{ startRow?:number; startColumn?:number; endRow?:number; endColumn?:number }):boolean {
    return Number.isInteger(range.startRow) && Number.isInteger(range.startColumn)
      && Number.isInteger(range.endRow) && Number.isInteger(range.endColumn)
      && (range.startRow as number) >= 0 && (range.startColumn as number) >= 0
      && (range.endRow as number) >= (range.startRow as number)
      && (range.endColumn as number) >= (range.startColumn as number);
  }

  private persistPendingColumnWidths():void {
    if (this.disposed || !this.pendingColumnWidthChanges.size) return;
    const columns = [...this.pendingColumnWidthChanges];

    this.pendingColumnWidthChanges.clear();
    this.persistColumnWidths(this.workbook.getActiveSheet().getSheetId(), columns);
  }

  private persistColumnWidths(sheetId:string, columns:readonly number[]):void {
    const sheet = this.workbook.getSheetBySheetId(sheetId);
    const summary = this.document.sheets.find(item => item.id === sheetId);

    if (!sheet || !summary) return;
    const originalWidths = new Map((this.document.getColumnWidths?.(sheetId) ?? []).map(item => [item.col, item.width]));
    const edits = columns.map(col => ({ col, width:sheet.getColumnWidth(col) }))
      .filter(item => Number.isInteger(item.col) && item.col >= 0 && Math.abs(item.width - (originalWidths.get(item.col) ?? 100)) >= 0.01)
      .map(item => this.adapter.columnWidthEdit(sheetId, item.col, item.width));

    if (!edits.length || this.applyEdits(edits) || this.disposed) return;
    this.restoring = true;
    try {
      for (const col of columns) sheet.setColumnWidth(col, originalWidths.get(col) ?? 100);
    }
    finally {
      this.restoring = false;
    }
  }

  private onSheetValueChanged(event:ISheetValueChangedEventParams):void {
    if (this.disposed || this.restoring || event.payload.id !== SheetValueChangeType.SET_RANGE_VALUES) return;
    const sheetId = event.payload.params.subUnitId;

    if (event.payload.params.unitId !== this.workbook.getId()) return;
    if (this.historyIntent && event.effectedRanges.length === 1) {
      const range = event.effectedRanges[0];
      const bounds = range?.getRange();

      if (bounds) {
        const cellRange:CellRange = {
          start:{ row:bounds.startRow, col:bounds.startColumn },
          end:{ row:bounds.endRow, col:bounds.endColumn },
        };
        const values = range.getCellDataGrid().map(row => row.map(cell => cell ?? null));
        const replay = this.sortFilter.sortReplay(this.historyIntent, sheetId, cellRange, values);

        if (this.sortFilter.hasTrackedReplayRange(this.historyIntent, sheetId, cellRange)) {
          if (replay && this.commitSortReplay(replay, sheetId, event)) return;
          this.reportError('The sort undo history no longer matches this grid state. Reload the spreadsheet before editing again.');
          this.restoreValueChange(sheetId, event);
          return;
        }
      }
    }
    const sheet = this.workbook.getSheetBySheetId(sheetId);
    const edits = this.adapter.editsFrom(event, (row, col) => sheet?.getRange(row, col).getCellStyleData()?.n?.pattern);

    if (!edits.length) return;
    if (!this.historyIntent) this.sortFilter.invalidateRedoHistory();
    let restore = false;

    try {
      restore = !this.applyEdits(edits);
    }
    catch (error) {
      this.reportError(this.errorMessage(error));
      restore = true;
    }
    if (!restore) {
      if (this.sortFilter.hasActiveFilter(sheetId)) this.applyFilterRows(sheetId);
      return;
    }

    this.restoreValueChange(sheetId, event);
  }

  private restoreValueChange(sheetId:string, event:ISheetValueChangedEventParams):void {
    this.restoring = true;
    try {
      this.adapter.restoreRanges(this.workbook, sheetId, event);
    }
    catch (error) {
      this.reportError(this.errorMessage(error));
    }
    finally {
      this.restoring = false;
    }
  }

  private commitSortReplay(replay:SpreadsheetSortReplay, sheetId:string, event:ISheetValueChangedEventParams):boolean {
    if (!this.applyEdits([replay.edit])) {
      this.restoreValueChange(sheetId, event);
      return false;
    }

    this.sortFilter.acceptSortReplay(replay);
    if (this.sortFilter.hasActiveFilter(sheetId)) this.applyFilterRows(sheetId);
    return true;
  }

  private runHistoryCommand(intent:'undo' | 'redo'):boolean {
    if (this.disposed) return false;
    this.historyIntent = intent;
    try {
      if (intent === 'undo') this.workbook.undo();
      else this.workbook.redo();
      this.syncMergedRanges();
      return true;
    }
    catch (error) {
      this.reportError(this.errorMessage(error));
      return false;
    }
    finally {
      this.historyIntent = undefined;
    }
  }

  private changeMerge(operation:'merge' | 'unmerge'):boolean {
    if (this.disposed) return false;
    const sheet = this.workbook.getActiveSheet();
    const selected = this.workbook.getActiveRange() ?? this.workbook.getActiveCell();
    const bounds = selected?.getRange();

    if (!selected || !bounds) {
      this.reportError('Select a cell or range before changing merged cells.');
      return false;
    }
    const edit = this.adapter.mergeEdit(sheet.getSheetId(), bounds, operation);
    const refusal = this.document.check(edit);

    if (refusal) {
      this.reportError(refusal.reason);
      return false;
    }
    try {
      if (operation === 'merge') selected.merge({ defaultMerge:true });
      else selected.breakApart();
      if (operation === 'merge' && !selected.isMerged()) {
        this.reportError('Univer did not apply the selected merge.');
        return false;
      }
      return this.applyEdits([edit]);
    }
    catch (error) {
      this.reportError(this.errorMessage(error));
      return false;
    }
  }

  private syncMergedRanges():void {
    const edits:SpreadsheetEdit[] = [];

    for (const summary of this.document.sheets) {
      const sheet = this.workbook.getSheetBySheetId(summary.id);

      if (!sheet) continue;
      const sheetId = summary.id;
      const current:readonly CellRange[] = this.document.getMergedRanges?.(sheetId) ?? [];
      const actual:CellRange[] = (sheet.getMergedRanges() as UniverMergedRangeHandle[]).map((range:UniverMergedRangeHandle):CellRange => {
        const bounds = range.getRange();

        return {
          start:{ row:bounds.startRow, col:bounds.startColumn },
          end:{ row:bounds.endRow, col:bounds.endColumn },
        };
      });

      edits.push(
        ...current.filter((range:CellRange) => !actual.some((candidate:CellRange) => this.sameRange(range, candidate)))
          .map((range:CellRange) => ({ op:'unmerge' as const, sheetId, range })),
        ...actual.filter((range:CellRange) => !current.some((candidate:CellRange) => this.sameRange(range, candidate)))
          .map((range:CellRange) => ({ op:'merge' as const, sheetId, range })),
      );
    }

    if (edits.length) this.applyEdits(edits);
  }

  private rangesIntersect(
    left:{ startRow:number; startColumn:number; endRow:number; endColumn:number },
    right:{ start:{ row:number; col:number }; end:{ row:number; col:number } },
  ):boolean {
    return left.startRow <= right.end.row && left.endRow >= right.start.row
      && left.startColumn <= right.end.col && left.endColumn >= right.start.col;
  }

  private sameRange(
    left:{ start:{ row:number; col:number }; end:{ row:number; col:number } },
    right:{ start:{ row:number; col:number }; end:{ row:number; col:number } },
  ):boolean {
    return left.start.row === right.start.row && left.start.col === right.start.col
      && left.end.row === right.end.row && left.end.col === right.end.col;
  }

  private filterDisplayValues(sheetId:string):ReadonlyMap<number, readonly string[]> {
    const sheet = this.workbook.getSheetBySheetId(sheetId);
    const summary = this.adapterDocument().sheets.find(item => item.id === sheetId);
    const displayValues = new Map<number, readonly string[]>();

    if (!sheet || !summary || summary.rowCount <= 1) return displayValues;
    for (const column of this.sortFilter.selectedColumns(sheetId).keys()) {
      displayValues.set(column, sheet.getRange(1, column, summary.rowCount - 1, 1).getDisplayValues().map((row:readonly string[]) => row[0] ?? ''));
    }

    return displayValues;
  }

  private applyFilterRows(sheetId:string, restoreAllWhenCleared = false):void {
    const sheet = this.workbook.getSheetBySheetId(sheetId);
    const summary = this.adapterDocument().sheets.find(item => item.id === sheetId);

    if (!sheet || !summary) return;
    const rowCount = Math.max(0, summary.rowCount - 1);

    if (!rowCount) return;
    if (!this.sortFilter.hasActiveFilter(sheetId)) {
      if (restoreAllWhenCleared) this.setRowsVisible(sheetId, 1, rowCount);
      return;
    }
    this.setRowsVisible(sheetId, 1, rowCount);
    const valuesByColumn = this.filterDisplayValues(sheetId);
    const hidden = this.sortFilter.hiddenRows(sheetId, valuesByColumn, rowCount);
    let start:number | undefined;
    let previous:number | undefined;

    for (const row of hidden) {
      if (start === undefined) {
        start = row;
        previous = row;
      } else if (row === (previous ?? row) + 1) previous = row;
      else {
        this.setRowsHidden(sheetId, start, (previous ?? start) - start + 1);
        start = row;
        previous = row;
      }
    }
    if (start !== undefined) this.setRowsHidden(sheetId, start, (previous ?? start) - start + 1);
  }

  private setRowsVisible(sheetId:string, startRow:number, count:number):void {
    const endRow = startRow + count - 1;
    const sheet = this.workbook.getSheetBySheetId(sheetId);

    if (!sheet) return;

    this.commandService.syncExecuteCommand(SetRowVisibleMutation.id, {
      unitId:this.workbook.getId(),
      subUnitId:sheetId,
      ranges:[{ startRow, endRow, startColumn:0, endColumn:Math.max(0, sheet.getMaxColumns() - 1) }],
    });
  }

  private setRowsHidden(sheetId:string, startRow:number, count:number):void {
    const endRow = startRow + count - 1;
    const sheet = this.workbook.getSheetBySheetId(sheetId);

    if (!sheet) return;

    this.commandService.syncExecuteCommand(SetRowHiddenMutation.id, {
      unitId:this.workbook.getId(),
      subUnitId:sheetId,
      ranges:[{ startRow, endRow, startColumn:0, endColumn:Math.max(0, sheet.getMaxColumns() - 1) }],
    });
  }

  private columnLabel(sheet:ReturnType<UniverWorkbook['getActiveSheet']>, column:number):string {
    const label = sheet.getRange(0, column).getDisplayValue();

    return label || `Column ${ this.columnName(column) }`;
  }

  private columnName(column:number):string {
    let value = column + 1;
    let result = '';

    while (value > 0) {
      result = String.fromCharCode(65 + ((value - 1) % 26)) + result;
      value = Math.floor((value - 1) / 26);
    }

    return result;
  }

  private adapterDocument():SpreadsheetDocument {
    return this.document;
  }

  private errorMessage(error:unknown):string {
    return error instanceof Error ? error.message : String(error);
  }

  private captureScrollPositions():SpreadsheetGridViewportSnapshot['scrollPositions'] {
    const positions: { childPath:number[]; top:number; left:number }[] = [];
    const elements = [this.container, ...Array.from(this.container.querySelectorAll<HTMLElement>('*'))];

    for (const element of elements) {
      if (!element.scrollTop && !element.scrollLeft) continue;
      const childPath:number[] = [];
      let current:HTMLElement = element;

      while (current !== this.container) {
        const parent = current.parentElement;
        if (!parent) break;
        childPath.unshift(Array.prototype.indexOf.call(parent.children, current) as number);
        current = parent;
      }
      if (current === this.container) positions.push({ childPath, top:element.scrollTop, left:element.scrollLeft });
    }
    return positions;
  }

  private restoreScrollPositions(positions:SpreadsheetGridViewportSnapshot['scrollPositions']):void {
    for (const position of positions) {
      let target = this.container;
      let valid = true;

      for (const childIndex of position.childPath) {
        const child = target.children.item(childIndex);
        if (!(child instanceof HTMLElement)) {
          valid = false;
          break;
        }
        target = child;
      }
      if (!valid) continue;
      target.scrollTop = position.top;
      target.scrollLeft = position.left;
    }
  }

  private changeStructure(operation:'insert-rows' | 'delete-rows' | 'insert-cols' | 'delete-cols'):boolean {
    if (this.disposed) return false;
    const sheet = this.workbook.getActiveSheet();
    const selected = this.workbook.getActiveRange() ?? this.workbook.getActiveCell();
    const bounds = selected?.getRange();

    if (!bounds) {
      this.reportError('Select a cell, row, or column before changing the grid structure.');
      return false;
    }
    const activeSheetId = sheet.getSheetId();
    const edit = this.adapter.structureEdit(activeSheetId, operation, bounds);

    if (!this.applyEdits([edit])) return false;
    this.refreshGrid(activeSheetId);
    return true;
  }
}
