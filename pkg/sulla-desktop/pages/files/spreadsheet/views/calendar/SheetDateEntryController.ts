// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SheetDatabase, SheetDbActor, SheetDbColumn } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

import { SheetDatabaseUiController } from '../../database/SheetDatabaseUiController';
import type { SheetViewOperationRunner } from '../SheetViewRegistry';

/** Creates date-oriented database entries through the editor's existing operation path. */
export class SheetDateEntryController {
  constructor(
    private readonly database:SheetDatabase,
    private readonly sheetId:string,
    private readonly actor:SheetDbActor,
    private readonly run:SheetViewOperationRunner,
  ) {}

  addDateColumn():boolean {
    const table = this.database.schema().tables.find(candidate => candidate.sheetId === this.sheetId);
    if (!table) return false;
    const name = this.uniqueColumnName(table.columns.map(column => column.name), 'Date');
    return new SheetDatabaseUiController(this.database, this.sheetId, this.actor, this.run).addColumn({
      name,
      type:'date',
      options:{ withTime:false },
    });
  }

  addRowOnDay(column:SheetDbColumn | undefined, day:string):string | undefined {
    const table = this.database.schema().tables.find(candidate => candidate.sheetId === this.sheetId);
    if (!column || column.type !== 'date' || column.readOnly || !table?.columns.some(candidate => candidate.id === column.id) || !this.isValidDay(day)) return undefined;
    const existingIds = new Set(this.database.listRows(this.sheetId).map(row => row.rowId));
    if (!this.run([{ op:'add-row', sheetId:this.sheetId, values:{ [column.id]:day } }])) return undefined;
    return this.database.listRows(this.sheetId).find(row => !existingIds.has(row.rowId))?.rowId;
  }

  private uniqueColumnName(existingNames:readonly string[], baseName:string):string {
    const used = new Set(existingNames.map(name => name.toLocaleLowerCase('en-US')));
    if (!used.has(baseName.toLocaleLowerCase('en-US'))) return baseName;
    let suffix = 2;
    while (used.has(`${baseName} ${suffix}`.toLocaleLowerCase('en-US'))) suffix += 1;
    return `${baseName} ${suffix}`;
  }

  private isValidDay(value:string):boolean {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }
}
