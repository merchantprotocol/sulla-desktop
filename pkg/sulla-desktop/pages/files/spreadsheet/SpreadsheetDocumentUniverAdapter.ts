// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BooleanNumber, CellValueType, WorksheetHiddenState, type ICellData, type IWorkbookData, type IWorksheetData } from '@univerjs/presets';

import type { CellValue, SpreadsheetCell, SpreadsheetDocument, SpreadsheetEdit, SheetSummary } from '@pkg/shared/spreadsheet/SpreadsheetContracts';
import type { ISheetValueChangedEventParams } from '@univerjs/preset-sheets-core';

/** Converts the byte-preserving spreadsheet document into a UI-only Univer snapshot and edit stream. */
export class SpreadsheetDocumentUniverAdapter {
  private static readonly RANGE_CELL_LIMIT = 250_000;
  private static readonly WORKBOOK_CELL_LIMIT = 2_000_000;
  private static readonly GRID_MIN_ROWS = 1_000;
  private static readonly GRID_MIN_COLUMNS = 26;

  constructor(private readonly document:SpreadsheetDocument) {}

  workbookData(fileName:string):Partial<IWorkbookData> {
    this.assertWorkbookSize();
    const sheets:IWorkbookData['sheets'] = {};
    const sheetOrder:string[] = [];

    for (const summary of this.document.sheets) {
      sheetOrder.push(summary.id);
      sheets[summary.id] = this.sheetData(summary);
    }

    return {
      id:`files-${ globalThis.crypto.randomUUID() }`,
      name:fileName,
      appVersion:'1.7.0',
      locale:'en-US',
      styles:{},
      sheetOrder,
      sheets,
    };
  }

  editsFrom(event:ISheetValueChangedEventParams):SpreadsheetEdit[] {
    const sheetId = event.payload.params.subUnitId;
    const pending = new Map<string, SpreadsheetEdit>();

    for (const range of event.effectedRanges) {
      const bounds = range.getRange();
      const values = range.getCellDataGrid();

      for (let rowOffset = 0; rowOffset < values.length; rowOffset++) {
        const row = values[rowOffset] ?? [];

        for (let colOffset = 0; colOffset < row.length; colOffset++) {
          const address = { row:bounds.startRow + rowOffset, col:bounds.startColumn + colOffset };
          const cell = row[colOffset] ?? null;
          const input = this.inputFrom(cell);
          const previous = this.document.readCell(sheetId, address);

          // Effect ranges may contain unchanged cells. Do not re-encode them: their original
          // lexical type and bytes belong to the codec, not to the UI snapshot.
          if (this.isUnchanged(previous, cell, input)) continue;
          pending.set(`${ address.row }:${ address.col }`, { op:'set-cell', sheetId, address, input });
        }
      }
    }

    return [...pending.values()];
  }

  restoreRanges(workbook:UniverWorkbook, sheetId:string, event:ISheetValueChangedEventParams):void {
    const worksheet = workbook.getSheetBySheetId(sheetId);

    if (!worksheet) return;
    for (const range of event.effectedRanges) {
      const bounds = range.getRange();
      const rows = this.document.readRange(sheetId, {
        start:{ row:bounds.startRow, col:bounds.startColumn },
        end:{ row:bounds.endRow, col:bounds.endColumn },
      });
      const grid = rows.map(row => row.map(cell => this.cellData(cell) ?? { v:null, f:null }));

      if (grid.length && grid[0]?.length) {
        worksheet.getRange(bounds.startRow, bounds.startColumn, grid.length, grid[0].length).setValues(grid);
      }
    }
  }

  private sheetData(summary:SheetSummary):Partial<IWorksheetData> {
    const rowCount = Math.max(summary.rowCount, SpreadsheetDocumentUniverAdapter.GRID_MIN_ROWS);
    const columnCount = Math.max(summary.colCount, SpreadsheetDocumentUniverAdapter.GRID_MIN_COLUMNS);
    const cellData:IWorksheetData['cellData'] = {};

    if (summary.rowCount > 0 && summary.colCount > 0) {
      const chunkRows = Math.max(1, Math.floor(SpreadsheetDocumentUniverAdapter.RANGE_CELL_LIMIT / summary.colCount));

      for (let startRow = 0; startRow < summary.rowCount; startRow += chunkRows) {
        const endRow = Math.min(summary.rowCount - 1, startRow + chunkRows - 1);
        const rows = this.document.readRange(summary.id, {
          start:{ row:startRow, col:0 },
          end:{ row:endRow, col:summary.colCount - 1 },
        });

        for (let rowOffset = 0; rowOffset < rows.length; rowOffset++) {
          for (let col = 0; col < (rows[rowOffset]?.length ?? 0); col++) {
            const cell = this.cellData(rows[rowOffset]?.[col] ?? { value:{ kind:'empty' } });

            if (!cell) continue;
            const rowIndex = startRow + rowOffset;
            cellData[rowIndex] ??= {};
            cellData[rowIndex][col] = cell;
          }
        }
      }
    }

    return {
      id:summary.id,
      name:summary.name,
      tabColor:'',
      hidden:summary.hidden ? WorksheetHiddenState.HIDDEN : WorksheetHiddenState.VISIBLE,
      freeze:{ xSplit:summary.frozen?.cols ?? 0, ySplit:summary.frozen?.rows ?? 0, startRow:summary.frozen?.rows ?? 0, startColumn:summary.frozen?.cols ?? 0 },
      rowCount,
      columnCount,
      zoomRatio:1,
      scrollTop:0,
      scrollLeft:0,
      defaultColumnWidth:100,
      defaultRowHeight:22,
      mergeData:[],
      cellData,
      rowData:{},
      columnData:{},
      rowHeader:{ width:46 },
      columnHeader:{ height:20 },
      showGridlines:BooleanNumber.TRUE,
      rightToLeft:BooleanNumber.FALSE,
    };
  }

  private cellData(cell:SpreadsheetCell):ICellData | undefined {
    const data = this.valueData(cell.value);

    if (cell.formula === undefined) return cell.value.kind === 'empty' ? undefined : data;
    return { ...data, f:cell.formula.startsWith('=') ? cell.formula : `=${ cell.formula }` };
  }

  private valueData(value:CellValue):ICellData {
    if (value.kind === 'empty') return { v:null };
    if (value.kind === 'text') return { v:value.text, t:CellValueType.FORCE_STRING };
    if (value.kind === 'number') return { v:value.value, t:CellValueType.NUMBER };
    if (value.kind === 'boolean') return { v:value.value, t:CellValueType.BOOLEAN };
    if (value.kind === 'date') return { v:value.serial, t:CellValueType.NUMBER };

    return { v:value.code, t:CellValueType.FORCE_STRING };
  }

  private inputFrom(cell:ICellData | null):string {
    if (typeof cell?.f === 'string' && cell.f) return cell.f.startsWith('=') ? cell.f : `=${ cell.f }`;
    if (cell?.v === null || cell?.v === undefined) return '';

    return String(cell.v);
  }

  private isUnchanged(previous:SpreadsheetCell, cell:ICellData | null, input:string):boolean {
    const formula = typeof cell?.f === 'string' && cell.f
      ? (cell.f.startsWith('=') ? cell.f.slice(1) : cell.f)
      : undefined;

    if (previous.formula !== undefined) return previous.formula === formula;
    if (formula !== undefined) return false;
    if (previous.value.kind === 'empty') return input === '';
    if (previous.value.kind === 'text') return typeof cell?.v === 'string' && previous.value.text === cell.v;
    if (previous.value.kind === 'number') return typeof cell?.v === 'number' && previous.value.value === cell.v;
    if (previous.value.kind === 'boolean') return typeof cell?.v === 'boolean' && previous.value.value === cell.v;
    if (previous.value.kind === 'date') return typeof cell?.v === 'number' && previous.value.serial === cell.v;

    return typeof cell?.v === 'string' && previous.value.code === cell.v;
  }

  private assertWorkbookSize():void {
    let totalCells = 0;

    for (const sheet of this.document.sheets) {
      const sheetCells = sheet.rowCount * sheet.colCount;

      if (!Number.isSafeInteger(sheetCells) || sheetCells > SpreadsheetDocumentUniverAdapter.WORKBOOK_CELL_LIMIT - totalCells) {
        throw new Error('This workbook is too large to load safely in the current editor. The original Files version is untouched.');
      }
      totalCells += sheetCells;
    }
  }
}

type UniverWorkbook = { getSheetBySheetId(sheetId:string):{ getRange(row:number, column:number, numRows:number, numColumns:number):{ setValues(values:ICellData[][]):unknown } } | null };
