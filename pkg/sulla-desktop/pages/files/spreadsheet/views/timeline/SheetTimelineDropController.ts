// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SheetDatabase, SheetDbColumn } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

import { SheetDateValue } from '../SheetDateValue';
import { SheetDateViewController } from '../SheetDateViewController';
import type { SheetViewOperationRunner } from '../SheetViewRegistry';

/** Reschedules dated and undated rows dropped directly onto a timeline lane. */
export class SheetTimelineDropController {
  private readonly dates = new SheetDateValue();

  constructor(
    private readonly database:SheetDatabase,
    private readonly sheetId:string,
    private readonly run:SheetViewOperationRunner,
  ) {}

  drop(rowId:string, start:SheetDbColumn, end:SheetDbColumn, targetDay:string):boolean {
    const row = this.database.getRow(this.sheetId, rowId);
    if (!row || start.type !== 'date' || end.type !== 'date' || !this.isValidDay(targetDay)) return false;
    const startValue = row.values[start.id];
    const endValue = row.values[end.id];
    if (startValue?.type === 'date' && endValue?.type === 'date') {
      return new SheetDateViewController(this.database, this.sheetId, this.run).moveIntervalToDay(rowId, start, end, targetDay);
    }
    const nextStart = this.dates.isoOnDay(targetDay, startValue?.type === 'date' ? startValue.iso : this.defaultIso(targetDay), start.options.withTime);
    const nextEnd = this.dates.isoOnDay(targetDay, endValue?.type === 'date' ? endValue.iso : this.defaultIso(targetDay), end.options.withTime);
    if (!nextStart || !nextEnd) return false;
    const values:Record<string, string> = { [start.id]:nextStart };
    if (end.id !== start.id) values[end.id] = nextEnd;
    return this.run([{ op:'update-row', sheetId:this.sheetId, rowId, values }]);
  }

  private isValidDay(value:string):boolean {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }

  private defaultIso(day:string):string {
    const [year, month, date] = day.split('-').map(Number);
    return new Date(year, month - 1, date, 12, 0, 0, 0).toISOString();
  }
}
