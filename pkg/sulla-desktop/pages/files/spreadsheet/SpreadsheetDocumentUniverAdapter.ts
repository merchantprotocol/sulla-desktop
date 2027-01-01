// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  BooleanNumber, BorderStyleTypes, CellValueType, HorizontalAlign, VerticalAlign, WorksheetHiddenState, WrapStrategy,
  type ICellData, type IWorkbookData, type IWorksheetData,
} from '@univerjs/core';
import { SheetValueChangeType } from '@univerjs/sheets';

import type {
  CellRange, CellValue, SpreadsheetCell, SpreadsheetCellStyle, SpreadsheetDocument, SpreadsheetEdit,
  SpreadsheetStylePatch, SheetSummary,
} from '@pkg/shared/spreadsheet/SpreadsheetContracts';
import { SpreadsheetChartModelBuilder, type SpreadsheetChartType } from '@pkg/shared/spreadsheet/SpreadsheetChartModelBuilder';
import { SpreadsheetTextValuePolicy } from '@pkg/shared/spreadsheet/SpreadsheetTextValuePolicy';
import type { ISheetValueChangedEventParams } from '@univerjs/sheets/lib/types/facade/f-event';

/** Converts the byte-preserving spreadsheet document into a UI-only Univer snapshot and edit stream. */
export class SpreadsheetDocumentUniverAdapter {
  private static readonly RANGE_CELL_LIMIT = 250_000;
  private static readonly WORKBOOK_CELL_LIMIT = 2_000_000;
  private static readonly GRID_MIN_ROWS = 1_000;
  private static readonly GRID_MIN_COLUMNS = 26;

  constructor(
    private readonly document:SpreadsheetDocument,
    private readonly editMapper = new SpreadsheetDocumentUniverEditMapper(),
    private readonly textValuePolicy = new SpreadsheetTextValuePolicy(),
  ) {}

  styleEdit(sheetId:string, bounds:UniverRangeBounds, style:SpreadsheetStylePatch):SpreadsheetEdit {
    return this.editMapper.style(sheetId, bounds, style);
  }

  columnWidthEdit(sheetId:string, col:number, width:number):SpreadsheetEdit {
    return this.editMapper.columnWidth(sheetId, col, width);
  }

  freezeEdit(sheetId:string, rows:number, cols:number):SpreadsheetEdit {
    return this.editMapper.freeze(sheetId, rows, cols);
  }

  mergeEdit(sheetId:string, bounds:UniverRangeBounds, operation:'merge' | 'unmerge'):SpreadsheetEdit {
    return this.editMapper.merge(sheetId, bounds, operation);
  }

  structureEdit(
    sheetId:string,
    operation:'insert-rows' | 'delete-rows' | 'insert-cols' | 'delete-cols',
    bounds:UniverRangeBounds,
  ):SpreadsheetEdit {
    const rows = operation.endsWith('rows');
    const start = rows ? bounds.startRow : bounds.startColumn;
    const end = rows ? bounds.endRow : bounds.endColumn;

    return { op:operation, sheetId, index:start, count:end - start + 1 };
  }

  chartEdit(sheetId:string, bounds:UniverRangeBounds, type:SpreadsheetChartType, title:string):SpreadsheetEdit {
    const range:CellRange = {
      start:{ row:bounds.startRow, col:bounds.startColumn },
      end:{ row:bounds.endRow, col:bounds.endColumn },
    };
    const chart = new SpreadsheetChartModelBuilder(this.document).fromRange(sheetId, range, type, title);

    return { op:'add-chart', sheetId, chart };
  }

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

  editsFrom(event:ISheetValueChangedEventParams, numberFormatAt:(row:number, col:number) => string | undefined = () => undefined):SpreadsheetEdit[] {
    if (event.payload.id !== SheetValueChangeType.SET_RANGE_VALUES) return [];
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
          const numberFormat = numberFormatAt(address.row, address.col) ?? this.numberFormatFrom(cell);
          const input = this.inputFrom(cell, numberFormat);
          const previous = this.document.readCell(sheetId, address);

          // Effect ranges may contain unchanged cells. Do not re-encode them: their original
          // lexical type and bytes belong to the codec, not to the UI snapshot.
          if (!this.isUnchanged(previous, cell, input)) {
            pending.set(`cell:${ address.row }:${ address.col }`, { op:'set-cell', sheetId, address, input });
          }
          // Univer stores styles in cell.s as an interned style id after edits. The raw event
          // snapshot can therefore omit the format pattern even though the live range has it.
          if (numberFormat && numberFormat !== previous.style?.numberFormat) {
            const styleEdit = this.styleEdit(sheetId, {
              startRow:address.row,
              startColumn:address.col,
              endRow:address.row,
              endColumn:address.col,
            }, { numberFormat });

            if (!this.document.check(styleEdit)) pending.set(`number-format:${ address.row }:${ address.col }`, styleEdit);
          }
        }
      }
    }

    return [...pending.values()];
  }

  rangeData(sheetId:string, range:CellRange):ICellData[][] {
    const rows = this.document.readRange(sheetId, range);

    return rows.map(row => row.map(cell => this.cellData(cell) ?? { v:null, f:null }));
  }

  restoreRanges(workbook:UniverWorkbook, sheetId:string, event:ISheetValueChangedEventParams):void {
    const worksheet = workbook.getSheetBySheetId(sheetId);

    if (!worksheet) return;
    for (const range of event.effectedRanges) {
      const bounds = range.getRange();
      const grid = this.rangeData(sheetId, {
        start:{ row:bounds.startRow, col:bounds.startColumn },
        end:{ row:bounds.endRow, col:bounds.endColumn },
      });

      if (grid.length && grid[0]?.length) {
        worksheet.getRange(bounds.startRow, bounds.startColumn, grid.length, grid[0].length).setValues(grid);
      }
    }
  }

  private sheetData(summary:SheetSummary):Partial<IWorksheetData> {
    const rowCount = Math.max(summary.rowCount, SpreadsheetDocumentUniverAdapter.GRID_MIN_ROWS);
    const columnCount = Math.max(summary.colCount, SpreadsheetDocumentUniverAdapter.GRID_MIN_COLUMNS);
    const cellData:IWorksheetData['cellData'] = {};
    const columnData:IWorksheetData['columnData'] = {};

    for (const item of this.document.getColumnWidths?.(summary.id) ?? []) columnData[item.col] = { w:item.width };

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
      mergeData:(this.document.getMergedRanges?.(summary.id) ?? []).map(range => ({
        startRow:range.start.row,
        startColumn:range.start.col,
        endRow:range.end.row,
        endColumn:range.end.col,
      })),
      cellData,
      rowData:{},
      columnData,
      rowHeader:{ width:46 },
      columnHeader:{ height:20 },
      showGridlines:BooleanNumber.TRUE,
      rightToLeft:BooleanNumber.FALSE,
    };
  }

  private cellData(cell:SpreadsheetCell):ICellData | undefined {
    const data = this.valueData(cell.value);
    const styleData = cell.style ? this.styleData(cell.style) : undefined;
    const style = styleData && Object.keys(styleData).length ? styleData : undefined;

    if (cell.formula === undefined) return cell.value.kind === 'empty' && !style ? undefined : { ...data, ...(style ? { s:style } : {}) };
    return { ...data, ...(style ? { s:style } : {}), f:cell.formula.startsWith('=') ? cell.formula : `=${ cell.formula }` };
  }

  private styleData(style:SpreadsheetCellStyle):NonNullable<Exclude<ICellData['s'], string>> {
    const data:NonNullable<Exclude<ICellData['s'], string>> = {};

    if (style.bold !== undefined) data.bl = style.bold ? BooleanNumber.TRUE : BooleanNumber.FALSE;
    if (style.italic !== undefined) data.it = style.italic ? BooleanNumber.TRUE : BooleanNumber.FALSE;
    if (style.underline !== undefined) data.ul = { s:style.underline ? BooleanNumber.TRUE : BooleanNumber.FALSE };
    if (style.fontColor) data.cl = { rgb:style.fontColor };
    if (style.fillColor) data.bg = { rgb:style.fillColor };
    if (style.numberFormat) data.n = { pattern:style.numberFormat };
    if (style.horizontalAlign) data.ht = style.horizontalAlign === 'left' ? HorizontalAlign.LEFT
      : style.horizontalAlign === 'center' ? HorizontalAlign.CENTER : HorizontalAlign.RIGHT;
    if (style.verticalAlign) data.vt = style.verticalAlign === 'top' ? VerticalAlign.TOP
      : style.verticalAlign === 'middle' ? VerticalAlign.MIDDLE : VerticalAlign.BOTTOM;
    if (style.wrap !== undefined) data.tb = style.wrap ? WrapStrategy.WRAP : WrapStrategy.CLIP;
    if (style.borderEdges) {
      data.bd = {
        ...(style.borderEdges.top ? { t:{ s:BorderStyleTypes.THIN, cl:{ rgb:style.borderColors?.top ?? '#000000' } } } : {}),
        ...(style.borderEdges.right ? { r:{ s:BorderStyleTypes.THIN, cl:{ rgb:style.borderColors?.right ?? '#000000' } } } : {}),
        ...(style.borderEdges.bottom ? { b:{ s:BorderStyleTypes.THIN, cl:{ rgb:style.borderColors?.bottom ?? '#000000' } } } : {}),
        ...(style.borderEdges.left ? { l:{ s:BorderStyleTypes.THIN, cl:{ rgb:style.borderColors?.left ?? '#000000' } } } : {}),
      };
    }

    return data;
  }

  private valueData(value:CellValue):ICellData {
    if (value.kind === 'empty') return { v:null };
    if (value.kind === 'text') return { v:value.text, t:this.textValuePolicy.needsQuotePrefix(value.text) ? CellValueType.FORCE_STRING : CellValueType.STRING };
    if (value.kind === 'number') return { v:value.value, t:CellValueType.NUMBER };
    if (value.kind === 'boolean') return { v:value.value, t:CellValueType.BOOLEAN };
    if (value.kind === 'date') return { v:value.serial, t:CellValueType.NUMBER };

    return { v:value.code, t:CellValueType.FORCE_STRING };
  }

  private inputFrom(cell:ICellData | null, numberFormat?:string):string {
    if (typeof cell?.f === 'string' && cell.f) return cell.f.startsWith('=') ? cell.f : `=${ cell.f }`;
    if (cell?.v === null || cell?.v === undefined) return '';
    if (this.document.format === 'csv' && typeof cell.v === 'number') {
      const decimals = this.csvDecimalPlaces(numberFormat);
      if (decimals !== undefined) return cell.v.toFixed(decimals);
    }

    return String(cell.v);
  }

  private csvDecimalPlaces(numberFormat?:string):number | undefined {
    if (!numberFormat) return undefined;
    const match = /^0(?:\.(0+))?$/.exec(numberFormat);

    return match ? match[1]?.length ?? 0 : undefined;
  }

  private numberFormatFrom(cell:ICellData | null):string | undefined {
    const style = cell?.s;

    if (!style || typeof style !== 'object') return undefined;
    const pattern = style.n?.pattern;

    return typeof pattern === 'string' && pattern ? pattern : undefined;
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

interface UniverRangeBounds { startRow:number; startColumn:number; endRow:number; endColumn:number }

/** Produces the shared-contract edits corresponding to a selected Univer range. */
export class SpreadsheetDocumentUniverEditMapper {
  style(sheetId:string, bounds:UniverRangeBounds, style:SpreadsheetStylePatch):SpreadsheetEdit {
    const range:CellRange = {
      start:{ row:bounds.startRow, col:bounds.startColumn },
      end:{ row:bounds.endRow, col:bounds.endColumn },
    };

    return { op:'set-style', sheetId, range, style };
  }

  columnWidth(sheetId:string, col:number, width:number):SpreadsheetEdit {
    return { op:'set-col-width', sheetId, col, width };
  }

  freeze(sheetId:string, rows:number, cols:number):SpreadsheetEdit {
    return { op:'set-freeze', sheetId, rows, cols };
  }

  merge(sheetId:string, bounds:UniverRangeBounds, operation:'merge' | 'unmerge'):SpreadsheetEdit {
    return {
      op:operation,
      sheetId,
      range:{
        start:{ row:bounds.startRow, col:bounds.startColumn },
        end:{ row:bounds.endRow, col:bounds.endColumn },
      },
    };
  }
}
