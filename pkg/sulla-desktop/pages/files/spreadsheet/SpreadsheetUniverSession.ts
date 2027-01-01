// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
/// <reference path="./UniverLocaleTypes.d.ts" />

import { SheetValueChangeType } from '@univerjs/preset-sheets-core';
import { CustomCommandExecutionError, EDITOR_ACTIVATED, IContextService, ICommandService, Direction } from '@univerjs/core';
import {
  ClearSelectionAllCommand, ClearSelectionContentCommand, ClearSelectionFormatCommand, DeltaColumnWidthCommand, DeleteRangeMoveLeftCommand, DeleteRangeMoveUpCommand,
  InsertColBeforeCommand, InsertColCommand, InsertRowBeforeCommand, InsertRowCommand, InsertRangeMoveDownCommand, InsertRangeMoveRightCommand,
  RemoveColCommand, RemoveRowCommand,
  SetColHiddenCommand, SetColWidthCommand, SetRowHiddenCommand, SetRowHeightCommand, SetRowHiddenMutation, SetRowVisibleMutation,
  SetSelectedColsVisibleCommand, SetSelectedRowsVisibleCommand, TextToNumberCommand, CancelFrozenCommand,
} from '@univerjs/sheets';
import {
  AddRangeProtectionFromContextMenuCommand, DeleteRangeMoveLeftConfirmCommand, DeleteRangeMoveUpConfirmCommand, DeleteRangeProtectionFromContextMenuCommand,
  HideColConfirmCommand, HideRowConfirmCommand,
  InsertRangeMoveDownConfirmCommand, InsertRangeMoveRightConfirmCommand, SetWorksheetColAutoWidthCommand,
  RemoveColConfirmCommand, RemoveRowConfirmCommand, SetFirstColumnFrozenCommand, SetFirstRowFrozenCommand, SetColumnFrozenCommand,
  SetRowFrozenCommand, SetSelectionFrozenCommand, SetRangeProtectionFromContextMenuCommand, SheetCopyCommand, SheetCutCommand,
  SheetPasteBesidesBorderCommand, SheetPasteColWidthCommand, SheetPasteCommand, SheetPasteFormatCommand, SheetPasteShortKeyCommand,
  SheetPasteValueCommand, ViewSheetPermissionFromContextMenuCommand, PREDEFINED_HOOK_NAME_PASTE,
} from '@univerjs/sheets-ui';
import type { ICommandInfo } from '@univerjs/core';
import type { ISheetValueChangedEventParams } from '@univerjs/sheets/lib/types/facade/f-event';
import { createUniver, LocaleType } from '@univerjs/presets';
import SheetsCoreEnUS from '@univerjs/preset-sheets-core/lib/locales/en-US'; // package 1.7's public lib export resolves with this project's Node module resolution
import '@univerjs/preset-sheets-core/lib/index.css';

import { UniverSheetsCorePreset } from '@univerjs/preset-sheets-core';

import { SpreadsheetDocumentUniverAdapter } from './SpreadsheetDocumentUniverAdapter';
import {
  SpreadsheetSortFilterController,
  type SpreadsheetFilterValue,
  type SpreadsheetFilterHistorySnapshot,
  type SpreadsheetSortDirection,
  type SpreadsheetSortFilterSnapshot,
} from './SpreadsheetSortFilterController';

import type { SpreadsheetDocument, SpreadsheetEdit, SpreadsheetStylePatch } from '@pkg/shared/spreadsheet/SpreadsheetContracts';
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
  private static readonly MAX_CLEAR_CELL_COUNT = 250_000;
  /** Visible context-menu commands bridged to document edits or value-change persistence. */
  static readonly ALLOWED_CONTEXT_MENU_COMMAND_IDS:readonly string[] = Object.freeze([
    SheetCopyCommand.id,
    SheetPasteValueCommand.id,
    InsertRowBeforeCommand.id,
    InsertColBeforeCommand.id,
    RemoveRowConfirmCommand.id,
    RemoveColConfirmCommand.id,
    InsertRowCommand.id,
    InsertColCommand.id,
    RemoveRowCommand.id,
    RemoveColCommand.id,
    ClearSelectionContentCommand.id,
    TextToNumberCommand.id,
    DeltaColumnWidthCommand.id,
    SetColWidthCommand.id,
    SetWorksheetColAutoWidthCommand.id,
  ]);
  private static readonly HIDDEN_CONTEXT_MENU_ITEMS = Object.freeze({
    [SheetPasteCommand.name]:{ hidden:true },
    [InsertRangeMoveDownConfirmCommand.id]:{ hidden:true },
    [InsertRangeMoveRightConfirmCommand.id]:{ hidden:true },
    [DeleteRangeMoveUpConfirmCommand.id]:{ hidden:true },
    [DeleteRangeMoveLeftConfirmCommand.id]:{ hidden:true },
    [HideRowConfirmCommand.id]:{ hidden:true },
    [HideColConfirmCommand.id]:{ hidden:true },
    [SetSelectedRowsVisibleCommand.id]:{ hidden:true },
    [SetSelectedColsVisibleCommand.id]:{ hidden:true },
    [SetRowHeightCommand.id]:{ hidden:true },
    [SheetPasteFormatCommand.id]:{ hidden:true },
    [SheetPasteColWidthCommand.id]:{ hidden:true },
    [SheetPasteBesidesBorderCommand.id]:{ hidden:true },
    [SheetCutCommand.name]:{ hidden:true },
    [ClearSelectionFormatCommand.id]:{ hidden:true },
    [ClearSelectionAllCommand.id]:{ hidden:true },
    [SetSelectionFrozenCommand.id]:{ hidden:true },
    [SetRowFrozenCommand.id]:{ hidden:true },
    [SetColumnFrozenCommand.id]:{ hidden:true },
    [SetFirstRowFrozenCommand.id]:{ hidden:true },
    [SetFirstColumnFrozenCommand.id]:{ hidden:true },
    [CancelFrozenCommand.id]:{ hidden:true },
    [AddRangeProtectionFromContextMenuCommand.id]:{ hidden:true },
    [SetRangeProtectionFromContextMenuCommand.id]:{ hidden:true },
    [DeleteRangeProtectionFromContextMenuCommand.id]:{ hidden:true },
    [ViewSheetPermissionFromContextMenuCommand.id]:{ hidden:true },
  });
  private static readonly BLOCKED_CONTEXT_MENU_COMMAND_IDS:readonly string[] = Object.freeze([
    InsertRangeMoveDownConfirmCommand.id,
    InsertRangeMoveRightConfirmCommand.id,
    DeleteRangeMoveUpConfirmCommand.id,
    DeleteRangeMoveLeftConfirmCommand.id,
    HideRowConfirmCommand.id,
    HideColConfirmCommand.id,
    SetSelectedRowsVisibleCommand.id,
    SetSelectedColsVisibleCommand.id,
    SetRowHeightCommand.id,
    SheetPasteFormatCommand.id,
    SheetPasteColWidthCommand.id,
    SheetPasteBesidesBorderCommand.id,
    SheetCutCommand.id,
    InsertRangeMoveDownCommand.id,
    InsertRangeMoveRightCommand.id,
    DeleteRangeMoveUpCommand.id,
    DeleteRangeMoveLeftCommand.id,
    SetRowHiddenCommand.id,
    SetColHiddenCommand.id,
    ClearSelectionFormatCommand.id,
    ClearSelectionAllCommand.id,
    SetSelectionFrozenCommand.id,
    SetRowFrozenCommand.id,
    SetColumnFrozenCommand.id,
    SetFirstRowFrozenCommand.id,
    SetFirstColumnFrozenCommand.id,
    AddRangeProtectionFromContextMenuCommand.id,
    SetRangeProtectionFromContextMenuCommand.id,
    DeleteRangeProtectionFromContextMenuCommand.id,
    ViewSheetPermissionFromContextMenuCommand.id,
  ]);
  private readonly univer:ReturnType<typeof createUniver>['univer'];
  private readonly univerAPI:ReturnType<typeof createUniver>['univerAPI'];
  private readonly workbook:UniverWorkbook;
  private readonly adapter:SpreadsheetDocumentUniverAdapter;
  private readonly commandService:ICommandService;
  private readonly contextService:IContextService;
  private readonly sortFilter = new SpreadsheetSortFilterController();
  private readonly changeSubscription:{ dispose():void };
  private readonly commandSubscription:{ dispose():void };
  private readonly beforeCommandSubscription:{ dispose():void };
  private readonly pendingColumnWidthChanges = new Set<number>();
  private readonly pendingProgrammaticValueChanges = new Map<string, Set<number>>();
  private valueChangeSuppressionId = 0;
  private readonly onPointerUp = ():void => { void Promise.resolve().then(() => this.persistPendingColumnWidths()); };
  private restoring = false;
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
      presets:[UniverSheetsCorePreset({
        container,
        header:true,
        toolbar:false,
        footer:false,
        formulaBar:true,
        contextMenu:true,
        menu:SpreadsheetUniverSession.HIDDEN_CONTEXT_MENU_ITEMS,
      })],
    });
    this.univer = created.univer;
    this.univerAPI = created.univerAPI;
    const injector = this.univer.__getInjector();
    this.commandService = injector.get(ICommandService);
    this.contextService = injector.get(IContextService);
    this.workbook = this.univerAPI.createWorkbook(this.adapter.workbookData(fileName));
    const firstVisible = document.sheets.find(sheet => !sheet.hidden && !sheet.name.startsWith('_sulla_')) ?? document.sheets.find(sheet => !sheet.hidden) ?? document.sheets[0];

    if (firstVisible) this.workbook.setActiveSheet(firstVisible.id);
    this.changeSubscription = this.univerAPI.addEvent(this.univerAPI.Event.SheetValueChanged, (event:ISheetValueChangedEventParams) => this.onSheetValueChanged(event));
    this.commandSubscription = this.commandService.onCommandExecuted(command => this.onCommandExecuted(command));
    this.beforeCommandSubscription = this.commandService.beforeCommandExecuted(command => this.beforeCommandExecuted(command));
    container.ownerDocument.addEventListener('pointerup', this.onPointerUp, true);
    container.ownerDocument.addEventListener('pointercancel', this.onPointerUp, true);
  }

  activateSheet(sheetId:string):boolean {
    if (this.disposed) return false;
    const sheet = this.workbook.getSheetBySheetId(sheetId);
    const summary = this.document.sheets.find(candidate => candidate.id === sheetId);

    if (!sheet || !summary || summary.hidden || summary.name.startsWith('_sulla_')) return false;
    this.workbook.setActiveSheet(sheet);
    return true;
  }

  setDarkMode(isDark:boolean):void {
    if (this.disposed) return;
    this.univerAPI.toggleDarkMode(isDark);
  }

  hasUncommittedEdit():boolean {
    // Univer keeps a focused, hidden contenteditable around to capture keyboard input.
    // Focus therefore does not mean a cell has an in-progress draft; use its own edit
    // lifecycle flag so an open cell editor is protected without blocking live refreshes.
    return !this.disposed && this.contextService.getContextValue(EDITOR_ACTIVATED);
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

  applyStyle(style:SpreadsheetStylePatch, target?:{ row:number; col:number }):boolean {
    const sheet = this.workbook.getActiveSheet();
    const selected = target ? sheet.getRange(target.row, target.col) : this.workbook.getActiveRange() ?? this.workbook.getActiveCell();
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

  clearSelectedCells():boolean {
    if (this.disposed) return false;
    const sheet = this.workbook.getActiveSheet();
    const selected = this.workbook.getActiveRange() ?? this.workbook.getActiveCell();
    const bounds = selected?.getRange();

    if (!bounds) return false;
    const rowCount = bounds.endRow - bounds.startRow + 1;
    const columnCount = bounds.endColumn - bounds.startColumn + 1;

    if (rowCount * columnCount > SpreadsheetUniverSession.MAX_CLEAR_CELL_COUNT) {
      this.reportError('The selected range is too large to clear safely. Select up to 250,000 cells at a time.');
      return true;
    }
    const sheetId = sheet.getSheetId();
    const edits:SpreadsheetEdit[] = [];

    for (let row = bounds.startRow; row <= bounds.endRow; row++) {
      for (let col = bounds.startColumn; col <= bounds.endColumn; col++) {
        const address = { row, col };
        const current = this.document.readCell(sheetId, address);

        if (current.value.kind !== 'empty' || current.formula !== undefined) edits.push({ op:'set-cell', sheetId, address, input:'' });
      }
    }
    if (!edits.length) return true;
    if (!this.applyEdits(edits)) return true;

    try {
      const values = this.adapter.rangeData(sheetId, {
        start:{ row:bounds.startRow, col:bounds.startColumn },
        end:{ row:bounds.endRow, col:bounds.endColumn },
      });

      this.restoring = true;
      this.suppressProgrammaticValueChanges(sheetId, [bounds]);
      sheet.getRange(bounds.startRow, bounds.startColumn, rowCount, columnCount).setValues(values);
    }
    catch (error) {
      this.reportError(`Cells were cleared, but the grid could not refresh: ${ this.errorMessage(error) }`);
      this.refreshGrid(sheetId);
    }
    finally {
      this.restoring = false;
    }
    return true;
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
    if (!this.applyEdits([edit])) return false;
    const after = this.adapter.rangeData(edit.sheetId, edit.range);
    const rowCount = edit.range.end.row - edit.range.start.row + 1;
    const columnCount = edit.range.end.col - edit.range.start.col + 1;

    try {
      this.restoring = true;
      this.suppressProgrammaticValueChanges(edit.sheetId, [{
        startRow:edit.range.start.row,
        startColumn:edit.range.start.col,
        endRow:edit.range.end.row,
        endColumn:edit.range.end.col,
      }]);
      sheet.getRange(edit.range.start.row, edit.range.start.col, rowCount, columnCount).setValues(after);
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

  filterHistorySnapshot():SpreadsheetFilterHistorySnapshot {
    return this.sortFilter.filterHistorySnapshot(this.workbook.getActiveSheet().getSheetId());
  }

  filterHistorySnapshots():readonly SpreadsheetFilterHistorySnapshot[] {
    return this.document.sheets.map(sheet => this.sortFilter.filterHistorySnapshot(sheet.id));
  }

  restoreFilterHistory(snapshot:SpreadsheetFilterHistorySnapshot):boolean {
    if (this.disposed || !this.workbook.getSheetBySheetId(snapshot.sheetId)) return false;

    this.sortFilter.restoreFilterHistory(snapshot);
    this.applyFilterRows(snapshot.sheetId, !this.sortFilter.hasActiveFilter(snapshot.sheetId));
    return true;
  }

  restoreFilterHistorySnapshots(snapshots:readonly SpreadsheetFilterHistorySnapshot[]):boolean {
    if (this.disposed) return false;
    for (const snapshot of snapshots) {
      if (!this.workbook.getSheetBySheetId(snapshot.sheetId)) continue;
      this.sortFilter.restoreFilterHistory(snapshot);
      if (this.sortFilter.hasActiveFilter(snapshot.sheetId)) this.applyFilterRows(snapshot.sheetId);
    }
    return true;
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

  computedNumberAt(sheetId:string, row:number, col:number):number | undefined {
    if (this.disposed) return undefined;
    const sheet = this.workbook.getSheetBySheetId(sheetId);
    const value = sheet?.getRange(row, col).getCellDataGrid()[0]?.[0]?.v;

    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  }

  dispose():void {
    if (this.disposed) return;
    this.disposed = true;
    this.changeSubscription.dispose();
    this.commandSubscription.dispose();
    this.beforeCommandSubscription.dispose();
    this.pendingProgrammaticValueChanges.clear();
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

  private beforeCommandExecuted(command:Readonly<ICommandInfo>):void {
    if (command.id === SheetPasteShortKeyCommand.id) {
      const params = command.params as { htmlContent?:unknown; files?:unknown } | undefined;

      if (!params?.htmlContent && (!Array.isArray(params?.files) || !params.files.length)) return;
      throw new CustomCommandExecutionError('Only plain values-only paste is persisted by the spreadsheet editor.');
    }
    if (command.id === SheetPasteCommand.id) {
      const params = command.params as { value?:unknown } | undefined;

      if (params?.value === PREDEFINED_HOOK_NAME_PASTE.SPECIAL_PASTE_VALUE) return;
      throw new CustomCommandExecutionError('Only values-only paste is persisted by the spreadsheet editor.');
    }
    if (!this.disposed && SpreadsheetUniverSession.BLOCKED_CONTEXT_MENU_COMMAND_IDS.includes(command.id)) {
      throw new CustomCommandExecutionError('This spreadsheet command is not persisted by the editor.');
    }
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
    if (event.payload.params.unitId !== this.workbook.getId()) return;
    if (this.ignoreProgrammaticValueChange(event)) return;

    // Univer may finish inferring a number format after emitting the value event. Read its final
    // live style in the next microtask so percentages, currencies, and dates join the saved edit.
    queueMicrotask(() => this.persistSheetValueChange(event));
  }

  private persistSheetValueChange(event:ISheetValueChangedEventParams):void {
    if (this.disposed || this.restoring || event.payload.id !== SheetValueChangeType.SET_RANGE_VALUES) return;
    if (event.payload.params.unitId !== this.workbook.getId()) return;
    const sheetId = event.payload.params.subUnitId;
    const sheet = this.workbook.getSheetBySheetId(sheetId);
    const edits = this.adapter.editsFrom(event, (row, col) => sheet?.getRange(row, col).getCellStyleData()?.n?.pattern);

    if (!edits.length) return;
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
      this.suppressProgrammaticValueChanges(sheetId, event.effectedRanges.map(range => range.getRange()));
      this.adapter.restoreRanges(this.workbook, sheetId, event);
    }
    catch (error) {
      this.reportError(this.errorMessage(error));
    }
    finally {
      this.restoring = false;
    }
  }

  private suppressProgrammaticValueChanges(
    sheetId:string,
    ranges:readonly { startRow:number; startColumn:number; endRow:number; endColumn:number }[],
  ):void {
    if (!ranges.length) return;
    const suppressionId = ++this.valueChangeSuppressionId;
    const signatures = ranges.map(range => this.valueChangeSignature(
      sheetId,
      range.startRow,
      range.startColumn,
      range.endRow,
      range.endColumn,
    ));

    for (const signature of signatures) {
      const ids = this.pendingProgrammaticValueChanges.get(signature) ?? new Set<number>();
      ids.add(suppressionId);
      this.pendingProgrammaticValueChanges.set(signature, ids);
    }

    // The value event can arrive after setValues returns; keep the suppression through its
    // deferred event turn, then release it if Univer emitted no echo.
    queueMicrotask(() => queueMicrotask(() => this.releaseProgrammaticValueChange(suppressionId, signatures)));
  }

  private ignoreProgrammaticValueChange(event:ISheetValueChangedEventParams):boolean {
    if (event.payload.id !== SheetValueChangeType.SET_RANGE_VALUES) return false;
    const sheetId = event.payload.params.subUnitId;

    for (const range of event.effectedRanges) {
      const bounds = range.getRange();
      const signature = this.valueChangeSignature(sheetId, bounds.startRow, bounds.startColumn, bounds.endRow, bounds.endColumn);
      const ids = this.pendingProgrammaticValueChanges.get(signature);
      const suppressionId = ids?.values().next().value;

      if (suppressionId === undefined) continue;
      this.releaseProgrammaticValueChange(suppressionId, [signature]);
      return true;
    }

    return false;
  }

  private releaseProgrammaticValueChange(suppressionId:number, signatures:readonly string[]):void {
    for (const signature of signatures) {
      const ids = this.pendingProgrammaticValueChanges.get(signature);

      if (!ids) continue;
      ids.delete(suppressionId);
      if (!ids.size) this.pendingProgrammaticValueChanges.delete(signature);
    }
  }

  private valueChangeSignature(sheetId:string, startRow:number, startColumn:number, endRow:number, endColumn:number):string {
    return `${ sheetId }:${ startRow }:${ startColumn }:${ endRow }:${ endColumn }`;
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

  private rangesIntersect(
    left:{ startRow:number; startColumn:number; endRow:number; endColumn:number },
    right:{ start:{ row:number; col:number }; end:{ row:number; col:number } },
  ):boolean {
    return left.startRow <= right.end.row && left.endRow >= right.start.row
      && left.startColumn <= right.end.col && left.endColumn >= right.start.col;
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
