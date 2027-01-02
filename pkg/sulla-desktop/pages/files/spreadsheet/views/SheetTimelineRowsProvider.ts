// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SheetDatabase, SheetDbColumn, SheetDbRow, SheetDbView } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

import { SheetDatabaseStatusColorResolver } from '../chrome/SheetDatabaseStatusColorResolver';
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
  stackIndex:number;
  statusColor:string;
}

export interface SheetTimelineGroup {
  id:string;
  label:string;
  items:readonly SheetTimelineItem[];
  stackCount:number;
  kind:'person' | 'status' | 'unassigned' | 'all';
  color?:string;
}

export interface SheetTimelineSnapshot {
  columns:readonly SheetDbColumn[];
  dateColumns:readonly SheetDbColumn[];
  startColumn:SheetDbColumn | undefined;
  endColumn:SheetDbColumn | undefined;
  statusColumn:SheetDbColumn | undefined;
  groupByColumn:SheetDbColumn | undefined;
  groupColumns:readonly SheetDbColumn[];
  axisStart:string;
  axisEnd:string;
  todayDay:string;
  axisDays:readonly string[];
  groups:readonly SheetTimelineGroup[];
}

/** Reads filtered rows and groups their date intervals in a stable window around today. */
export class SheetTimelineRowsProvider {
  private readonly minimumBarDays = 2;
  private readonly columnPolicy = new SheetViewColumnPolicy();
  private readonly dates = new SheetDateValue();
  private readonly statusColors = new SheetDatabaseStatusColorResolver();

  load(database:SheetDatabase, sheetId:string, view:SheetDbView, windowStart?:string):SheetTimelineSnapshot {
    const hidden = new Set(view.hiddenColumnIds ?? []);
    const columns = this.columnPolicy.visible(database.schema().tables.find(table => table.sheetId === sheetId)?.columns ?? [])
      .filter(column => !hidden.has(column.id));
    const dateColumns = columns.filter(column => column.type === 'date');
    const startColumn = dateColumns.find(column => column.id === view.dateColumnId) ?? dateColumns[0];
    const endColumn = dateColumns.find(column => column.id === view.endDateColumnId && (dateColumns.length === 1 || column.id !== startColumn?.id))
      ?? dateColumns.find(column => column.id !== startColumn?.id)
      ?? (dateColumns.length === 1 ? startColumn : undefined);
    const groupColumns = columns.filter(column => column.type === 'person' || column.type === 'status');
    const personColumns = groupColumns.filter(column => column.type === 'person');
    const statusColumn = columns.find(column => column.type === 'status');
    const groupByColumn = groupColumns.find(column => column.id === view.groupByColumnId)
      ?? personColumns.find(column => /owner/i.test(column.name))
      ?? personColumns[0]
      ?? statusColumn;
    const raw = startColumn && endColumn
      ? database.listRows(sheetId, { viewId:view.id, filters:view.filters }).flatMap(row => this.item(row, startColumn, endColumn, statusColumn))
      : [];
    const todayDay = this.todayKey();
    const defaultStart = this.dates.addDays(todayDay, -2);
    const axisStart = windowStart && this.isValidDay(windowStart) ? windowStart : defaultStart;
    const axisEnd = this.dates.addDays(axisStart, 16);
    const axisDays = Array.from({ length:17 }, (_value, index) => this.dates.addDays(axisStart, index));
    const groups = this.stackGroups(this.groups(groupByColumn, raw, axisStart, axisEnd));
    return { columns, dateColumns, startColumn, endColumn, statusColumn, groupByColumn, groupColumns, axisStart, axisEnd, todayDay, axisDays, groups };
  }

  private item(row:SheetDbRow, start:SheetDbColumn, end:SheetDbColumn, status:SheetDbColumn | undefined):SheetTimelineItem[] {
    const startValue = row.values[start.id];
    const endValue = row.values[end.id];
    if (startValue?.type !== 'date' || endValue?.type !== 'date') return [];
    const startDay = this.dates.dayKey(startValue.iso, start.options.withTime);
    const endDay = this.dates.dayKey(endValue.iso, end.options.withTime);
    if (!startDay || !endDay || endDay < startDay) return [];
    return [{
      row,
      startIso:startValue.iso,
      endIso:endValue.iso,
      startDay,
      endDay,
      startOffset:0,
      duration:Math.max(1, this.dates.daysBetween(startDay, endDay) + 1),
      stackIndex:0,
      statusColor:this.statusColor(row, status),
    }];
  }

  private groups(column:SheetDbColumn | undefined, items:readonly SheetTimelineItem[], axisStart:string, axisEnd:string):SheetTimelineGroup[] {
    const positioned = items
      .filter(item => item.endDay >= axisStart && item.startDay <= axisEnd)
      .map(item => {
        const startDay = item.startDay < axisStart ? axisStart : item.startDay;
        const endDay = item.endDay > axisEnd ? axisEnd : item.endDay;
        return { ...item, startOffset:this.dates.daysBetween(axisStart, startDay), duration:Math.max(1, this.dates.daysBetween(startDay, endDay) + 1) };
      });
    if (column?.type === 'status') return this.statusGroups(column, positioned);
    if (column?.type === 'person') return this.personGroups(column, positioned);
    return [{ id:'all', label:'Timeline', items:positioned, stackCount:1, kind:'all' }];
  }

  private stackGroups(groups:readonly SheetTimelineGroup[]):SheetTimelineGroup[] {
    return groups.map(group => {
      const laneEnds:number[] = [];
      const items = [...group.items]
        .sort((left, right) => left.startOffset - right.startOffset || left.row.rowIndex - right.row.rowIndex || left.row.rowId.localeCompare(right.row.rowId))
        .map(item => {
          const visualDuration = Math.max(item.duration, this.minimumBarDays);
          let stackIndex = laneEnds.findIndex(endOffset => item.startOffset >= endOffset);
          if (stackIndex < 0) stackIndex = laneEnds.length;
          laneEnds[stackIndex] = item.startOffset + visualDuration;
          return { ...item, stackIndex };
        });
      return { ...group, items, stackCount:Math.max(1, laneEnds.length) };
    });
  }

  private statusGroups(column:SheetDbColumn, items:readonly SheetTimelineItem[]):SheetTimelineGroup[] {
    const groups = (column.options.statusOptions ?? []).map(option => ({ id:option.id, label:option.label, items:[] as SheetTimelineItem[], stackCount:1, kind:'status' as const, color:this.statusColors.resolve(option.color) }));
    const byId = new Map(groups.map(group => [group.id, group] as const));
    const unassigned:SheetTimelineItem[] = [];
    for (const item of items) {
      const value = item.row.values[column.id];
      const group = value?.type === 'status' ? byId.get(value.optionId) : undefined;
      if (group) group.items.push(item);
      else unassigned.push(item);
    }
    const used:SheetTimelineGroup[] = groups.filter(group => group.items.length > 0);
    if (unassigned.length) used.push({ id:'unassigned', label:'No status', items:unassigned, stackCount:1, kind:'unassigned' });
    return used;
  }

  private personGroups(column:SheetDbColumn, items:readonly SheetTimelineItem[]):SheetTimelineGroup[] {
    const groups = new Map<string, { id:string; label:string; items:SheetTimelineItem[]; stackCount:number; kind:'person' }>();
    const unassigned:SheetTimelineItem[] = [];
    for (const item of items) {
      const value = item.row.values[column.id];
      const person = value?.type === 'person' ? value.text.trim() : '';
      if (!person) {
        unassigned.push(item);
        continue;
      }
      const id = `person:${person}`;
      const group = groups.get(id) ?? { id, label:this.personLabel(person), items:[], stackCount:1, kind:'person' as const };
      group.items.push(item);
      groups.set(id, group);
    }
    const result:SheetTimelineGroup[] = [...groups.values()];
    if (unassigned.length) result.push({ id:'unassigned', label:'Unassigned', items:unassigned, stackCount:1, kind:'unassigned' });
    return result;
  }

  private personLabel(value:string):string {
    return value.replace(/^agent:/i, '').trim() || 'Sulla';
  }

  private statusColor(row:SheetDbRow, status:SheetDbColumn | undefined):string {
    const value = status ? row.values[status.id] : undefined;
    const option = status && value?.type === 'status'
      ? status.options.statusOptions?.find(candidate => candidate.id === value.optionId)
      : undefined;
    return this.statusColors.resolve(option?.color);
  }

  private isValidDay(value:string):boolean {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }

  private todayKey():string {
    const today = new Date();
    return `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  }
}
