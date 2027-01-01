// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SheetDatabase, SheetDbColumn, SheetDbRow, SheetDbView } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

import { SheetDateValue } from './SheetDateValue';
import { SheetViewColumnPolicy } from './SheetViewColumnPolicy';

export interface SheetCalendarSnapshot {
  columns:readonly SheetDbColumn[];
  dateColumns:readonly SheetDbColumn[];
  dateColumn:SheetDbColumn | undefined;
  statusColumn:SheetDbColumn | undefined;
  undatedCount:number;
  rowsByDay:ReadonlyMap<string, readonly SheetDbRow[]>;
}

/** Reads the active view's filtered rows and groups typed date cells for Calendar. */
export class SheetCalendarRowsProvider {
  private readonly columnPolicy = new SheetViewColumnPolicy();
  private readonly dates = new SheetDateValue();

  load(database:SheetDatabase, sheetId:string, view:SheetDbView):SheetCalendarSnapshot {
    const hidden = new Set(view.hiddenColumnIds ?? []);
    const columns = this.columnPolicy.visible(database.schema().tables.find(table => table.sheetId === sheetId)?.columns ?? [])
      .filter(column => !hidden.has(column.id));
    const dateColumns = columns.filter(column => column.type === 'date');
    const dateColumn = dateColumns.find(column => column.id === view.dateColumnId) ?? dateColumns[0];
    const statusColumn = columns.find(column => column.type === 'status');
    const rowsByDay = new Map<string, SheetDbRow[]>();
    if (!dateColumn) return { columns, dateColumns, dateColumn, statusColumn, undatedCount:0, rowsByDay };
    let undatedCount = 0;
    for (const row of database.listRows(sheetId, { viewId:view.id, filters:view.filters })) {
      const value = row.values[dateColumn.id];
      if (value?.type !== 'date') {
        undatedCount += 1;
        continue;
      }
      const key = this.dates.dayKey(value.iso, dateColumn.options.withTime);
      if (!key) {
        undatedCount += 1;
        continue;
      }
      const rows = rowsByDay.get(key) ?? [];
      rows.push(row);
      rowsByDay.set(key, rows);
    }
    return { columns, dateColumns, dateColumn, statusColumn, undatedCount, rowsByDay };
  }
}
