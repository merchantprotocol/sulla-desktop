// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SheetDatabase, SheetDbColumn, SheetDbOperation, SheetDbView } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

import type { SheetViewOperationRunner } from './SheetViewRegistry';
import { SheetDateValue } from './SheetDateValue';

/** Keeps Calendar and Timeline writes on the typed-row operation/scheduler path. */
export class SheetDateViewController {
  private readonly dates = new SheetDateValue();

  constructor(
    private readonly database:SheetDatabase,
    private readonly sheetId:string,
    private readonly run:SheetViewOperationRunner,
  ) {}

  saveView(view:SheetDbView):boolean {
    return this.run([{ op:'save-view', view:{ ...view, sheetId:this.sheetId } }]);
  }

  moveDate(rowId:string, column:SheetDbColumn, targetDay:string):boolean {
    const row = this.database.getRow(this.sheetId, rowId);
    const current = row?.values[column.id];
    if (!row || current?.type !== 'date' || column.type !== 'date') return false;
    if (this.dates.dayKey(current.iso, column.options.withTime) === targetDay) return false;
    const next = this.dates.isoOnDay(targetDay, current.iso, column.options.withTime);
    return next ? this.update(rowId, { [column.id]:next }) : false;
  }

  moveIntervalToDay(rowId:string, start:SheetDbColumn, end:SheetDbColumn, targetDay:string):boolean {
    const row = this.database.getRow(this.sheetId, rowId);
    const startValue = row?.values[start.id];
    const endValue = row?.values[end.id];
    if (!row || start.type !== 'date' || end.type !== 'date' || startValue?.type !== 'date' || endValue?.type !== 'date') return false;
    const currentStartDay = this.dates.dayKey(startValue.iso, start.options.withTime);
    if (!currentStartDay) return false;
    if (currentStartDay === targetDay) return false;
    const delta = this.dates.daysBetween(currentStartDay, targetDay);
    return this.shiftInterval(rowId, start, end, startValue.iso, endValue.iso, delta);
  }

  resizeInterval(rowId:string, start:SheetDbColumn, end:SheetDbColumn, edge:'start' | 'end', deltaDays:number):boolean {
    const row = this.database.getRow(this.sheetId, rowId);
    const startValue = row?.values[start.id];
    const endValue = row?.values[end.id];
    if (!row || start.type !== 'date' || end.type !== 'date' || startValue?.type !== 'date' || endValue?.type !== 'date') return false;
    const startDay = this.dates.dayKey(startValue.iso, start.options.withTime);
    const endDay = this.dates.dayKey(endValue.iso, end.options.withTime);
    if (!startDay || !endDay) return false;
    const targetDay = this.dates.addDays(edge === 'start' ? startDay : endDay, deltaDays);
    if (edge === 'start' && targetDay > endDay) return false;
    if (edge === 'end' && targetDay < startDay) return false;
    const nextStart = edge === 'start' ? this.dates.isoOnDay(targetDay, startValue.iso, start.options.withTime) : startValue.iso;
    const nextEnd = edge === 'end' ? this.dates.isoOnDay(targetDay, endValue.iso, end.options.withTime) : endValue.iso;
    return nextStart && nextEnd ? this.update(rowId, { [start.id]:nextStart, [end.id]:nextEnd }) : false;
  }

  private shiftInterval(rowId:string, start:SheetDbColumn, end:SheetDbColumn, startIso:string, endIso:string, deltaDays:number):boolean {
    const startDay = this.dates.dayKey(startIso, start.options.withTime);
    const endDay = this.dates.dayKey(endIso, end.options.withTime);
    if (!startDay || !endDay) return false;
    const nextStart = this.dates.isoOnDay(this.dates.addDays(startDay, deltaDays), startIso, start.options.withTime);
    const nextEnd = this.dates.isoOnDay(this.dates.addDays(endDay, deltaDays), endIso, end.options.withTime);
    return nextStart && nextEnd ? this.update(rowId, { [start.id]:nextStart, [end.id]:nextEnd }) : false;
  }

  private update(rowId:string, values:Record<string, unknown>):boolean {
    const operation:SheetDbOperation = { op:'update-row', sheetId:this.sheetId, rowId, values };
    return this.run([operation]);
  }
}
