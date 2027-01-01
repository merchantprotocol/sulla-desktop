// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SheetDatabase, SheetDbColumn, SheetDbRow, SheetDbView } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

import { SheetDateValue } from './SheetDateValue';
import { SheetViewColumnPolicy } from './SheetViewColumnPolicy';

export interface SheetTimelineItem {
  row:SheetDbRow;
  startIso:string;
  endIso:string;
  startDay:string;
  endDay:string;
  startOffset:number;
  duration:number;
}

export interface SheetTimelineGroup {
  id:string;
  label:string;
  items:readonly SheetTimelineItem[];
}

export interface SheetTimelineSnapshot {
  columns:readonly SheetDbColumn[];
  dateColumns:readonly SheetDbColumn[];
  startColumn:SheetDbColumn | undefined;
  endColumn:SheetDbColumn | undefined;
  statusColumn:SheetDbColumn | undefined;
  axisStart:string;
  axisDays:readonly string[];
  groups:readonly SheetTimelineGroup[];
}

/** Reads filtered rows and projects date intervals into a compact, scrollable time axis. */
export class SheetTimelineRowsProvider {
  private readonly columnPolicy = new SheetViewColumnPolicy();
  private readonly dates = new SheetDateValue();

  load(database:SheetDatabase, sheetId:string, view:SheetDbView):SheetTimelineSnapshot {
    const hidden = new Set(view.hiddenColumnIds ?? []);
    const columns = this.columnPolicy.visible(database.schema().tables.find(table => table.sheetId === sheetId)?.columns ?? [])
      .filter(column => !hidden.has(column.id));
    const dateColumns = columns.filter(column => column.type === 'date');
    const startColumn = dateColumns.find(column => column.id === view.dateColumnId) ?? dateColumns[0];
    const endColumn = dateColumns.find(column => column.id === view.endDateColumnId && (dateColumns.length === 1 || column.id !== startColumn?.id))
      ?? dateColumns.find(column => column.id !== startColumn?.id)
      ?? (dateColumns.length === 1 ? startColumn : undefined);
    const statusColumn = columns.find(column => column.id === view.groupByColumnId && column.type === 'status');
    const raw = startColumn && endColumn
      ? database.listRows(sheetId, { viewId:view.id, filters:view.filters }).flatMap(row => this.item(row, startColumn, endColumn))
      : [];
    const firstItem = raw[0];
    const axisStart = firstItem ? raw.reduce((lowest, item) => item.startDay < lowest ? item.startDay : lowest, firstItem.startDay) : this.todayKey();
    const axisEnd = firstItem ? raw.reduce((highest, item) => item.endDay > highest ? item.endDay : highest, firstItem.endDay) : this.dates.addDays(axisStart, 13);
    const axisDays = Array.from({ length:Math.max(1, this.dates.daysBetween(axisStart, axisEnd) + 1) }, (_value, index) => this.dates.addDays(axisStart, index));
    const groups = this.groups(statusColumn, raw, axisStart);
    return { columns, dateColumns, startColumn, endColumn, statusColumn, axisStart, axisDays, groups };
  }

  private item(row:SheetDbRow, start:SheetDbColumn, end:SheetDbColumn):SheetTimelineItem[] {
    const startValue = row.values[start.id];
    const endValue = row.values[end.id];
    if (startValue?.type !== 'date' || endValue?.type !== 'date') return [];
    const startDay = this.dates.dayKey(startValue.iso, start.options.withTime);
    const endDay = this.dates.dayKey(endValue.iso, end.options.withTime);
    if (!startDay || !endDay || endDay < startDay) return [];
    return [{ row, startIso:startValue.iso, endIso:endValue.iso, startDay, endDay, startOffset:0, duration:Math.max(1, this.dates.daysBetween(startDay, endDay) + 1) }];
  }

  private groups(status:SheetDbColumn | undefined, items:readonly SheetTimelineItem[], axisStart:string):SheetTimelineGroup[] {
    const positioned = items.map(item => ({ ...item, startOffset:this.dates.daysBetween(axisStart, item.startDay) }));
    if (!status) return [{ id:'all', label:'Timeline', items:positioned }];
    const options = status.options.statusOptions ?? [];
    const groups = options.map(option => ({ id:option.id, label:option.label, items:[] as SheetTimelineItem[] }));
    const byId = new Map(groups.map(group => [group.id, group] as const));
    const unassigned:SheetTimelineItem[] = [];
    for (const item of positioned) {
      const value = item.row.values[status.id];
      const group = value?.type === 'status' ? byId.get(value.optionId) : undefined;
      if (group) group.items.push(item);
      else unassigned.push(item);
    }
    if (unassigned.length) groups.push({ id:'unassigned', label:'No status', items:unassigned });
    return groups;
  }

  private todayKey():string {
    const today = new Date();
    return `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  }
}
