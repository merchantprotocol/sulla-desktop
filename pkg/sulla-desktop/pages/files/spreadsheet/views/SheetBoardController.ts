// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SheetDatabase, SheetDbOperation, SheetDbStatusOption } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

import type { SheetViewOperationRunner } from './SheetViewRegistry';

/** Routes every Board move through update-row and the editor's save scheduler. */
export class SheetBoardController {
  constructor(
    private readonly database:SheetDatabase,
    private readonly sheetId:string,
    private readonly statusColumnId:string,
    private readonly run:SheetViewOperationRunner,
  ) {}

  addRow(destination:SheetDbStatusOption):boolean {
    const table = this.database.schema().tables.find(candidate => candidate.sheetId === this.sheetId);
    const statusColumn = table?.columns.find(column => column.id === this.statusColumnId && column.type === 'status');
    if (!statusColumn || !statusColumn.options.statusOptions?.some(option => option.id === destination.id)) return false;
    return this.run([{ op:'add-row', sheetId:this.sheetId, values:{ [this.statusColumnId]:destination.id } }]);
  }

  addStatusColumn():boolean {
    const table = this.database.schema().tables.find(candidate => candidate.sheetId === this.sheetId);
    if (!table) return false;
    const name = this.uniqueColumnName(table.columns.map(column => column.name), 'Status');
    return this.run([{
      op:'add-column',
      sheetId:this.sheetId,
      column:{
        name,
        type:'status',
        options:{
          statusOptions:[
            { id:'not-started', label:'Not started', color:'#3b82f6' },
            { id:'in-progress', label:'In progress', color:'#8b5cf6' },
            { id:'done', label:'Done', color:'#22c55e' },
            { id:'on-hold', label:'On hold', color:'#64748b' },
          ],
        },
      },
    }]);
  }

  move(rowId:string, destination:SheetDbStatusOption):boolean {
    if (!rowId || !this.statusColumnId) return false;
    const row = this.database.getRow(this.sheetId, rowId);
    if (!row) return false;
    const current = row.values[this.statusColumnId];
    if (current?.type === 'status' && current.optionId === destination.id) return false;
    const operation:SheetDbOperation = {
      op:'update-row',
      sheetId:this.sheetId,
      rowId,
      values:{ [this.statusColumnId]:destination.id },
    };
    return this.run([operation]);
  }

  renameRow(rowId:string, columnId:string, title:string):boolean {
    const column = this.database.schema().tables.find(candidate => candidate.sheetId === this.sheetId)
      ?.columns.find(candidate => candidate.id === columnId && candidate.type === 'text' && !candidate.readOnly);
    if (!column || !this.database.getRow(this.sheetId, rowId)) return false;
    return this.run([{ op:'update-row', sheetId:this.sheetId, rowId, values:{ [column.id]:title.trim() } }]);
  }

  deleteRow(rowId:string):boolean {
    if (!rowId || !this.database.getRow(this.sheetId, rowId)) return false;
    return this.run([{ op:'delete-row', sheetId:this.sheetId, rowId }]);
  }

  private uniqueColumnName(existingNames:readonly string[], baseName:string):string {
    const used = new Set(existingNames.map(name => name.toLocaleLowerCase('en-US')));
    if (!used.has(baseName.toLocaleLowerCase('en-US'))) return baseName;
    let suffix = 2;
    while (used.has(`${baseName} ${suffix}`.toLocaleLowerCase('en-US'))) suffix += 1;
    return `${baseName} ${suffix}`;
  }
}
