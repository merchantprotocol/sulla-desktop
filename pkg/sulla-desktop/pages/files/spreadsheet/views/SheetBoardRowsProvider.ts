// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type {
  SheetDatabase,
  SheetDbColumn,
  SheetDbRow,
  SheetDbStatusOption,
  SheetDbView,
} from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

import { SheetViewColumnPolicy } from './SheetViewColumnPolicy';

export interface SheetBoardLaneRows {
  option:SheetDbStatusOption;
  rows:readonly SheetDbRow[];
}

export interface SheetBoardRowsSnapshot {
  statusColumn:SheetDbColumn | undefined;
  valueColumn:SheetDbColumn | undefined;
  lanes:readonly SheetBoardLaneRows[];
  unassigned:readonly SheetDbRow[];
}

/** Groups the filtered list client-side until SheetDatabase adds server-side lane paging. */
export class SheetBoardRowsProvider {
  private readonly columnPolicy = new SheetViewColumnPolicy();

  load(database:SheetDatabase, sheetId:string, view:SheetDbView):SheetBoardRowsSnapshot {
    const table = database.schema().tables.find(candidate => candidate.sheetId === sheetId);
    const columns = this.columnPolicy.visible(table?.columns ?? []);
    const statusColumn = columns.find(column => column.id === view.groupByColumnId && column.type === 'status')
      ?? columns.find(column => column.type === 'status');
    const valueColumn = columns.find(column => column.type === 'currency' && /price|value|amount|total/i.test(column.name))
      ?? columns.find(column => column.type === 'currency');
    if (!statusColumn) return { statusColumn:undefined, valueColumn, lanes:[], unassigned:[] };

    const rows = database.listRows(sheetId, { viewId:view.id, filters:view.filters });
    const lanes = (statusColumn.options.statusOptions ?? []).map(option => ({ option, rows:[] as SheetDbRow[] }));
    const laneById = new Map(lanes.map(lane => [lane.option.id, lane] as const));
    const unassigned:SheetDbRow[] = [];
    for (const row of rows) {
      const value = row.values[statusColumn.id];
      const lane = value?.type === 'status' ? laneById.get(value.optionId) : undefined;
      if (lane) lane.rows.push(row);
      else unassigned.push(row);
    }
    return { statusColumn, valueColumn, lanes, unassigned };
  }
}
