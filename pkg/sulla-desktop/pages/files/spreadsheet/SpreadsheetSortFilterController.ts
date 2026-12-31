// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ICellData } from '@univerjs/core';

import type { CellRange, CellValue, SpreadsheetDocument, SpreadsheetEdit } from '@pkg/shared/spreadsheet/SpreadsheetContracts';

export type SpreadsheetSortDirection = 'ascending' | 'descending';

export interface SpreadsheetFilterValue {
  value:string;
  count:number;
}

export interface SpreadsheetFilterColumnSnapshot {
  index:number;
  label:string;
  width:number;
  filtered:boolean;
}

export interface SpreadsheetSortFilterSnapshot {
  enabled:boolean;
  active:boolean;
  visibleRows:number;
  totalRows:number;
  selectedColumn:number;
  selectedColumnLabel:string;
  selectedColumnNumeric:boolean;
  columns:readonly SpreadsheetFilterColumnSnapshot[];
}

interface SheetFilterState {
  enabled:boolean;
  columns:Map<number, Set<string>>;
}

interface SortHistoryEntry {
  edit:Extract<SpreadsheetEdit, { op:'sort-rows' }>;
  before:string;
  after:string;
}

export interface SpreadsheetSortReplay {
  edit:Extract<SpreadsheetEdit, { op:'sort-rows' }>;
  cursor:number;
}

/** Keeps grid-only filter state and translates sort/undo choices into document edits. */
export class SpreadsheetSortFilterController {
  /** CSV cells are always text; plain decimal numbers in them sort numerically. */
  private static readonly NUMERIC_TEXT = /^\s*[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?\s*$/;

  private readonly filters = new Map<string, SheetFilterState>();
  private readonly sortHistory:SortHistoryEntry[] = [];
  private historyCursor = 0;

  createSortEdit(
    document:SpreadsheetDocument,
    sheetId:string,
    column:number,
    direction:SpreadsheetSortDirection,
  ):Extract<SpreadsheetEdit, { op:'sort-rows' }> | null {
    const sheet = document.sheets.find(item => item.id === sheetId);

    if (!sheet || !Number.isInteger(column) || column < 0 || column >= sheet.colCount || sheet.rowCount < 2) return null;
    const rows = Array.from({ length:sheet.rowCount - 1 }, (_, offset) => ({
      row:offset + 1,
      cell:document.readCell(sheetId, { row:offset + 1, col:column }),
    }));
    const factor = direction === 'ascending' ? 1 : -1;
    const order = rows.sort((left, right) => this.compareCells(left.cell.value, right.cell.value, factor) || left.row - right.row)
      .map(item => item.row);

    if (order.every((row, index) => row === index + 1)) return null;

    return {
      op:'sort-rows',
      sheetId,
      range:{ start:{ row:1, col:0 }, end:{ row:sheet.rowCount - 1, col:Math.max(0, sheet.colCount - 1) } },
      order,
    };
  }

  uniqueValues(displayValues:readonly string[]):SpreadsheetFilterValue[] {
    const counts = new Map<string, number>();

    for (const displayed of displayValues) {
      const value = displayed ? displayed : '(Blank)';

      counts.set(value, (counts.get(value) ?? 0) + 1);
    }

    return [...counts.entries()]
      .map(([value, count]) => ({ value, count }))
      .sort((left, right) => left.value.localeCompare(right.value));
  }

  setEnabled(sheetId:string, enabled:boolean):void {
    const state = this.stateFor(sheetId);

    state.enabled = enabled;
    if (!enabled) state.columns.clear();
  }

  isEnabled(sheetId:string):boolean {
    return this.filters.get(sheetId)?.enabled ?? false;
  }

  isColumnFiltered(sheetId:string, column:number):boolean {
    return this.filters.get(sheetId)?.columns.has(column) ?? false;
  }

  selectedValues(sheetId:string, column:number, allValues:readonly SpreadsheetFilterValue[]):string[] {
    const selected = this.filters.get(sheetId)?.columns.get(column);

    return selected ? [...selected] : allValues.map(item => item.value);
  }

  setSelectedValues(sheetId:string, column:number, values:readonly string[], allValues:readonly SpreadsheetFilterValue[]):void {
    const state = this.stateFor(sheetId);
    const selected = new Set(values);
    const all = allValues.map(item => item.value);

    if (all.every(value => selected.has(value))) state.columns.delete(column);
    else state.columns.set(column, selected);
  }

  clearColumn(sheetId:string, column:number):void {
    this.filters.get(sheetId)?.columns.delete(column);
  }

  clearSheet(sheetId:string):void {
    const state = this.filters.get(sheetId);

    if (!state) return;
    state.enabled = false;
    state.columns.clear();
  }

  selectedColumns(sheetId:string):ReadonlyMap<number, ReadonlySet<string>> {
    return this.filters.get(sheetId)?.columns ?? new Map<number, Set<string>>();
  }

  hiddenRows(sheetId:string, valuesByColumn:ReadonlyMap<number, readonly string[]>, totalRows:number):number[] {
    const columns = this.filters.get(sheetId)?.columns;

    if (!columns?.size) return [];
    const hidden:number[] = [];

    for (let row = 0; row < totalRows; row++) {
      for (const [column, selected] of columns) {
        const displayed = valuesByColumn.get(column)?.[row] ?? '';
        const value = displayed ? displayed : '(Blank)';

        if (!selected.has(value)) {
          hidden.push(row + 1);
          break;
        }
      }
    }

    return hidden;
  }

  hasActiveFilter(sheetId:string):boolean {
    return (this.filters.get(sheetId)?.columns.size ?? 0) > 0;
  }

  recordSort(edit:Extract<SpreadsheetEdit, { op:'sort-rows' }>, before:ICellData[][], after:ICellData[][]):void {
    this.sortHistory.splice(this.historyCursor);
    this.sortHistory.push({ edit:this.cloneSortEdit(edit), before:this.snapshotKey(before), after:this.snapshotKey(after) });
    this.historyCursor = this.sortHistory.length;
  }

  sortReplay(
    intent:'undo' | 'redo',
    sheetId:string,
    range:CellRange,
    values:readonly (ICellData | null)[][],
  ):SpreadsheetSortReplay | null {
    const key = this.snapshotKey(values);

    if (intent === 'undo') {
      const entry = this.sortHistory[this.historyCursor - 1];

      if (!entry || entry.edit.sheetId !== sheetId || !this.sameRange(entry.edit.range, range) || entry.before !== key) return null;
      return { edit:this.inverseSortEdit(entry.edit), cursor:this.historyCursor - 1 };
    }

    const entry = this.sortHistory[this.historyCursor];

    if (!entry || entry.edit.sheetId !== sheetId || !this.sameRange(entry.edit.range, range) || entry.after !== key) return null;
    return { edit:this.cloneSortEdit(entry.edit), cursor:this.historyCursor + 1 };
  }

  acceptSortReplay(replay:SpreadsheetSortReplay):void {
    this.historyCursor = replay.cursor;
  }

  hasTrackedReplayRange(intent:'undo' | 'redo', sheetId:string, range:CellRange):boolean {
    const entry = intent === 'undo' ? this.sortHistory[this.historyCursor - 1] : this.sortHistory[this.historyCursor];

    return !!entry && entry.edit.sheetId === sheetId && this.sameRange(entry.edit.range, range);
  }

  inverseEdit(edit:Extract<SpreadsheetEdit, { op:'sort-rows' }>):Extract<SpreadsheetEdit, { op:'sort-rows' }> {
    return this.inverseSortEdit(edit);
  }

  invalidateRedoHistory():void {
    if (this.historyCursor < this.sortHistory.length) this.sortHistory.splice(this.historyCursor);
  }

  private stateFor(sheetId:string):SheetFilterState {
    let state = this.filters.get(sheetId);

    if (!state) {
      state = { enabled:false, columns:new Map() };
      this.filters.set(sheetId, state);
    }

    return state;
  }

  private compareCells(left:CellValue, right:CellValue, factor:number):number {
    const leftBlank = this.isBlank(left);
    const rightBlank = this.isBlank(right);

    if (leftBlank !== rightBlank) return leftBlank ? 1 : -1;
    if (leftBlank) return 0;
    const leftNumeric = this.numericValue(left);
    const rightNumeric = this.numericValue(right);

    if (leftNumeric !== null && rightNumeric !== null) return (leftNumeric - rightNumeric) * factor;
    if (leftNumeric !== null) return -factor;
    if (rightNumeric !== null) return factor;

    return this.sortText(left).localeCompare(this.sortText(right)) * factor;
  }

  private isBlank(value:CellValue):boolean {
    return value.kind === 'empty' || (value.kind === 'text' && value.text === '');
  }

  private numericValue(value:CellValue):number | null {
    if (value.kind === 'number') return value.value;
    if (value.kind === 'date') return value.serial;
    if (value.kind === 'text' && SpreadsheetSortFilterController.NUMERIC_TEXT.test(value.text)) return Number(value.text.trim());

    return null;
  }

  private sortText(value:CellValue):string {
    if (value.kind === 'text') return value.text;
    if (value.kind === 'number') return value.raw ?? String(value.value);
    if (value.kind === 'date') return value.raw ?? String(value.serial);
    if (value.kind === 'boolean') return value.value ? 'TRUE' : 'FALSE';
    if (value.kind === 'error') return value.code;

    return '';
  }

  private snapshotKey(values:readonly (ICellData | null)[][]):string {
    return JSON.stringify(values.map(row => row.map(cell => cell ? {
      v:cell.v, f:cell.f, t:cell.t, s:cell.s,
    } : null)));
  }

  private inverseSortEdit(edit:Extract<SpreadsheetEdit, { op:'sort-rows' }>):Extract<SpreadsheetEdit, { op:'sort-rows' }> {
    const inverse = new Array<number>(edit.order.length);

    for (let destination = 0; destination < edit.order.length; destination++) {
      const source = edit.order[destination] - edit.range.start.row;

      inverse[source] = edit.range.start.row + destination;
    }

    return { ...this.cloneSortEdit(edit), order:inverse };
  }

  private cloneSortEdit(edit:Extract<SpreadsheetEdit, { op:'sort-rows' }>):Extract<SpreadsheetEdit, { op:'sort-rows' }> {
    return { ...edit, range:{ start:{ ...edit.range.start }, end:{ ...edit.range.end } }, order:[...edit.order] };
  }

  private sameRange(left:CellRange, right:CellRange):boolean {
    return left.start.row === right.start.row && left.start.col === right.start.col
      && left.end.row === right.end.row && left.end.col === right.end.col;
  }
}
