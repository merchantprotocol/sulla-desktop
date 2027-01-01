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
}
