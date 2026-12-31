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

export interface SheetBoardLaneRows {
  option:SheetDbStatusOption;
  rows:readonly SheetDbRow[];
}

export interface SheetBoardRowsSnapshot {
  statusColumn:SheetDbColumn | undefined;
  lanes:readonly SheetBoardLaneRows[];
  unassigned:readonly SheetDbRow[];
}

/** Groups the filtered list client-side until SheetDatabase adds server-side lane paging. */
export class SheetBoardRowsProvider {
  load(database:SheetDatabase, sheetId:string, view:SheetDbView):SheetBoardRowsSnapshot {
    const table = database.schema().tables.find(candidate => candidate.sheetId === sheetId);
    const statusColumn = table?.columns.find(column => column.id === view.groupByColumnId && column.type === 'status')
      ?? table?.columns.find(column => column.type === 'status');
    if (!statusColumn) return { statusColumn:undefined, lanes:[], unassigned:[] };

    const rows = database.listRows(sheetId, { viewId:view.id, filters:view.filters });
    const lanes = (statusColumn.options.statusOptions ?? []).map(option => ({ option, rows:[] as SheetDbRow[] }));
    const laneById = new Map(lanes.map(lane => [lane.option.id, lane]));
    const unassigned:SheetDbRow[] = [];
    for (const row of rows) {
      const value = row.values[statusColumn.id];
      const lane = value?.type === 'status' ? laneById.get(value.optionId) : undefined;
      if (lane) lane.rows.push(row);
      else unassigned.push(row);
    }
    return { statusColumn, lanes, unassigned };
  }
}
