// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SpreadsheetDatabaseSelection } from '../SpreadsheetEditorController';
import type { SheetDatabase, SheetDbCellValue, SheetDbColumn, SheetDbRow } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

/** Presents the active typed cell in the spreadsheet name/formula bar. */
export class SpreadsheetDatabaseSelectionPresenter {
  present(row:SheetDbRow, column:SheetDbColumn, database?:SheetDatabase, sheetId?:string):SpreadsheetDatabaseSelection {
    const colIndex = column.lastKnownIndex ?? 0;
    const rawCell = database && sheetId ? database.document.readCell(sheetId, { row:row.rowIndex, col:colIndex }) : undefined;
    return {
      address:`${this.columnLetter(colIndex)}${row.rowIndex + 1}`,
      value:this.valueText(row.values[column.id], column, database),
      columnName:column.name,
      typeHint:this.typeHint(column),
      rowId:row.rowId,
      columnId:column.id,
      rowIndex:row.rowIndex,
      colIndex,
      readOnly:Boolean(column.readOnly || column.type === 'rollup'),
      rawFormula:rawCell?.formula,
    };
  }

  presentAddress(database:SheetDatabase | undefined, sheetId:string, address:string):SpreadsheetDatabaseSelection | null {
    const match = /^([A-Z]+)([1-9]\d*)$/i.exec(address.trim());
    if (!database || !match) return null;
    const coordinates = this.coordinates(match[1], Number(match[2]));
    const table = database.schema().tables.find(candidate => candidate.sheetId === sheetId);
    const column = table?.columns.find(candidate => candidate.lastKnownIndex === coordinates.col) ?? table?.columns[coordinates.col];
    const row = database.listRows(sheetId).find(candidate => candidate.rowIndex === coordinates.row);
    return row && column ? this.present(row, column, database, sheetId) : null;
  }

  private typeHint(column:SheetDbColumn):string {
    if (column.type === 'status') return `one of ${column.options.statusOptions?.length ?? 0} options`;
    if (column.type === 'currency') return column.options.currency ?? 'Currency';
    return column.type.replace(/^./, character => character.toLocaleUpperCase('en-US'));
  }

  private valueText(value:SheetDbCellValue | undefined, column:SheetDbColumn, database?:SheetDatabase):string {
    if (!value || value.type === 'empty') return '';
    if (value.type === 'text' || value.type === 'person' || value.type === 'url' || value.type === 'contact') return value.text;
    if (value.type === 'status') return value.label;
    if (value.type === 'number') return String(value.value);
    if (value.type === 'currency') {
      try {
        return new Intl.NumberFormat('en-US', { style:'currency', currency:column.options.currency ?? 'USD', minimumFractionDigits:2 }).format(value.value);
      }
      catch { return String(value.value); }
    }
    if (value.type === 'date') return value.iso;
    if (value.type === 'checkbox') return value.checked ? 'TRUE' : 'FALSE';
    if (value.type === 'link') return this.linkText(value, column, database);
    if (value.type === 'rollup') return value.value === null ? '' : String(value.value);
    if (value.type === 'files') return value.paths.join(', ');
    return '';
  }

  private linkText(value:Extract<SheetDbCellValue, { type:'link' }>, column:SheetDbColumn, database?:SheetDatabase):string {
    const cachedLabels = value.labels.map(label => label.trim());
    if (column.type !== 'link' || !database || !column.options.linkTargetSheetId) return cachedLabels.filter(Boolean).join(', ');

    const targetSheetId = column.options.linkTargetSheetId;
    const targetTable = database.schema().tables.find(table => table.sheetId === targetSheetId);
    const labelColumn = targetTable?.columns.find(candidate => candidate.primary) ?? targetTable?.columns[0];
    if (!labelColumn) return cachedLabels.filter(Boolean).join(', ');

    const targetRows = new Map(database.listRows(targetSheetId).map(row => [row.rowId, row] as const));
    const labels = value.rowIds.map((rowId, index) => {
      const targetRow = targetRows.get(rowId);
      return targetRow ? this.valueText(targetRow.values[labelColumn.id], labelColumn).trim() : cachedLabels[index] ?? '';
    });
    return labels.filter(Boolean).join(', ');
  }

  private columnLetter(column:number):string {
    let value = column + 1;
    let result = '';
    while (value > 0) {
      result = String.fromCharCode(65 + ((value - 1) % 26)) + result;
      value = Math.floor((value - 1) / 26);
    }
    return result;
  }

  private coordinates(columnName:string, rowNumber:number):{ row:number; col:number } {
    let col = 0;
    for (const character of columnName.toLocaleUpperCase('en-US')) col = col * 26 + character.charCodeAt(0) - 64;
    return { row:rowNumber - 1, col:col - 1 };
  }
}
