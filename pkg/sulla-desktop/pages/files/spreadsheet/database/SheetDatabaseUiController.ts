// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type {
  SheetDatabase,
  SheetDbActor,
  SheetDbCellValue,
  SheetDbColumn,
  SheetDbOperation,
  SheetDbRow,
} from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import { SheetViewColumnPolicy } from '../views/SheetViewColumnPolicy';
import type { SheetDatabaseCellEdit } from './SheetDatabaseCellEditHistory';

export type SheetDatabaseOperationRunner = (operations:readonly SheetDbOperation[]) => boolean;

/** Builds and applies UI database actions; persistence remains in SpreadsheetEditorController. */
export class SheetDatabaseUiController {
  private readonly columnPolicy = new SheetViewColumnPolicy();

  constructor(
    private readonly database:SheetDatabase,
    private readonly sheetId:string,
    readonly actor:SheetDbActor,
    private readonly run:SheetDatabaseOperationRunner,
    private readonly onCellEdit?:(edit:SheetDatabaseCellEdit) => void,
  ) {}

  columns():readonly SheetDbColumn[] {
    return this.columnPolicy.visible(this.database.schema().tables.find(table => table.sheetId === this.sheetId)?.columns ?? []);
  }

  rows():readonly SheetDbRow[] {
    return this.database.listRows(this.sheetId);
  }

  row(rowId:string):SheetDbRow | null {
    return this.database.getRow(this.sheetId, rowId);
  }

  targetRows(sheetId:string):readonly SheetDbRow[] {
    return this.database.listRows(sheetId);
  }

  makeTable():boolean {
    return this.apply([{ op:'make-table', sheetId:this.sheetId }]);
  }

  addColumn(column:Omit<SheetDbColumn, 'id'>):boolean {
    return this.apply([{ op:'add-column', sheetId:this.sheetId, column }]);
  }

  updateColumn(columnId:string, patch:Partial<Omit<SheetDbColumn, 'id'>>):boolean {
    return this.apply([{ op:'update-column', sheetId:this.sheetId, columnId, patch }]);
  }

  deleteColumn(columnId:string):boolean {
    return this.apply([{ op:'delete-column', sheetId:this.sheetId, columnId }]);
  }

  updateCell(rowId:string, column:SheetDbColumn, value:SheetDbCellValue):boolean {
    if (column.readOnly) return false;
    const previousValue = this.database.getRow(this.sheetId, rowId)?.values[column.id] ?? { type:'empty' as const };
    const redo = this.cellOperation(rowId, column, value);
    const undo = this.cellOperation(rowId, column, previousValue);

    if (!redo || !undo) return false;
    const saved = this.apply([redo]);
    if (saved && JSON.stringify(undo) !== JSON.stringify(redo)) this.onCellEdit?.({ undo, redo });
    return saved;
  }

  setLinks(rowId:string, column:SheetDbColumn, rowIds:readonly string[]):boolean {
    if (column.type !== 'link') return false;
    return this.apply([{ op:'set-links', sheetId:this.sheetId, columnId:column.id, rowId, toRowIds:[...rowIds] }]);
  }

  addRow():boolean {
    return this.apply([{ op:'add-row', sheetId:this.sheetId, values:{} }]);
  }

  deleteRow(rowId:string):boolean {
    if (!rowId) return false;
    return this.apply([{ op:'delete-row', sheetId:this.sheetId, rowId }]);
  }

  backlinkRows(rowId:string):readonly { sheetId:string; columnId:string; columnName:string; rows:readonly SheetDbRow[] }[] {
    return this.database.backLinks(this.sheetId, rowId).map(link => {
      const table = this.database.schema().tables.find(candidate => candidate.sheetId === link.sheetId);
      const column = table?.columns.find(candidate => candidate.id === link.columnId);
      return {
        sheetId:link.sheetId,
        columnId:link.columnId,
        columnName:column?.name ?? 'Linked records',
        rows:link.rowIds.map(linkedRowId => this.database.getRow(link.sheetId, linkedRowId)).filter((row): row is SheetDbRow => row !== null),
      };
    });
  }

  private apply(operations:readonly SheetDbOperation[]):boolean {
    return this.run(operations);
  }

  private inputValue(value:SheetDbCellValue):unknown {
    if (value.type === 'empty') return null;
    if (value.type === 'invalid') return value.raw;
    if (value.type === 'text' || value.type === 'url' || value.type === 'contact' || value.type === 'person') return value.text;
    if (value.type === 'number' || value.type === 'currency') return value.value;
    if (value.type === 'status') return value.optionId;
    if (value.type === 'date') return value.iso;
    if (value.type === 'checkbox') return value.checked;
    if (value.type === 'files') return value.paths;
    if (value.type === 'rollup') return value.value;
    return null;
  }

  private cellOperation(rowId:string, column:SheetDbColumn, value:SheetDbCellValue):SheetDbOperation | undefined {
    if (column.type === 'link') {
      if (value.type === 'link') return { op:'set-links', sheetId:this.sheetId, columnId:column.id, rowId, toRowIds:[...value.rowIds] };
      if (value.type === 'empty') return { op:'set-links', sheetId:this.sheetId, columnId:column.id, rowId, toRowIds:[] };
      return undefined;
    }
    if (column.type === 'rollup') return undefined;
    return { op:'update-row', sheetId:this.sheetId, rowId, values:{ [column.id]:this.inputValue(value) } };
  }
}
