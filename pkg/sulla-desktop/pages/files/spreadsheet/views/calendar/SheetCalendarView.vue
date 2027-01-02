<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <section class="sheet-calendar" aria-label="Calendar view">
    <header class="sheet-calendar-toolbar">
      <div class="sheet-calendar-nav">
        <button type="button" aria-label="Previous period" @click="navigate(-1)">‹</button>
        <h2>{{ periodLabel }}</h2>
        <button type="button" aria-label="Next period" @click="navigate(1)">›</button>
        <button type="button" class="sheet-calendar-today" @click="anchor = new Date()">Today</button>
      </div>
      <div class="sheet-calendar-options">
        <label><span>Date field</span><select :value="snapshot.dateColumn?.id || ''" aria-label="Calendar date field" @change="changeDateColumn"><option value="">Choose a date…</option><option v-for="column in snapshot.dateColumns" :key="column.id" :value="column.id">{{ column.name }}</option></select></label>
        <div class="sheet-calendar-mode" role="group" aria-label="Calendar display">
          <button type="button" :aria-pressed="mode === 'month'" @click="mode = 'month'">Month</button>
          <button type="button" :aria-pressed="mode === 'week'" @click="mode = 'week'">Week</button>
        </div>
      </div>
    </header>
    <div v-if="snapshot.dateColumns.length === 0" class="sheet-calendar-empty" role="status">
      <p>Add a Date column to place records on the calendar.</p>
      <button type="button" class="sheet-calendar-empty-action" @click="addDateColumn">＋ Add Date column</button>
    </div>
    <p v-else-if="!snapshot.dateColumn" class="sheet-calendar-empty" role="status">Choose the date field that places records on this calendar.</p>
    <div v-else class="sheet-calendar-grid" :class="`mode-${mode}`">
      <div v-for="weekday in weekdays" :key="weekday" class="sheet-calendar-weekday">{{ weekday }}</div>
      <section
        v-for="day in days"
        :key="day.key"
        class="sheet-calendar-day"
        :class="{ 'outside-month':!day.inMonth, today:day.today, 'drag-over':dragOverDay === day.key }"
        :aria-label="day.label"
        @dragenter.prevent="setDragOverDay($event, day.key)"
        @dragover.prevent="setDragOverDay($event, day.key)"
        @dragleave="clearDragOverDay($event, day.key)"
        @drop.prevent="dropOnDay($event, day.key)"
      >
        <header>
          <span>{{ day.date.getDate() }}</span>
          <button type="button" class="sheet-calendar-add-row" :aria-label="`Add row on ${day.label}`" title="Add row" @click.stop="addRowOnDay(day.key)">＋</button>
        </header>
        <div class="sheet-calendar-day-rows">
          <button
            v-for="row in day.rows"
            :key="row.rowId"
            type="button"
            class="sheet-calendar-row"
            :style="{ '--sheet-calendar-event-color':statusColor(row) }"
            draggable="true"
            :title="rowTitle(row)"
            @dragstart="startDrag($event, row.rowId)"
            @click="emit('open-row', sheetId, row.rowId)"
          ><span class="sheet-calendar-event-dot" aria-hidden="true"></span><span>{{ rowTitle(row) }}</span></button>
        </div>
      </section>
    </div>
    <section v-if="undatedRows.length" class="sheet-calendar-undated" aria-label="Undated rows">
      <button type="button" class="sheet-calendar-undated-toggle" :aria-expanded="undatedExpanded" @click="undatedExpanded = !undatedExpanded">
        <span aria-hidden="true">{{ undatedExpanded ? '▾' : '▸' }}</span>
        {{ undatedRows.length }} {{ undatedRows.length === 1 ? 'row has' : 'rows have' }} no date
      </button>
      <div v-if="undatedExpanded" class="sheet-calendar-undated-rows">
        <button v-for="row in undatedRows" :key="row.rowId" type="button" class="sheet-calendar-undated-row" draggable="true" @dragstart="startDrag($event, row.rowId)" @click="emit('open-row', sheetId, row.rowId)">{{ rowTitle(row) }}</button>
      </div>
    </section>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, toRaw } from 'vue';

import { SheetDatabaseCellPresenter } from '../../database/SheetDatabaseCellPresenter';
import { SheetCalendarLayout, type SheetCalendarMode } from '../SheetCalendarLayout';
import { SheetCalendarRowsProvider } from '../SheetCalendarRowsProvider';
import { SheetDateViewController } from '../SheetDateViewController';
import { SheetDateValue } from '../SheetDateValue';
import { SheetViewColumnPolicy } from '../SheetViewColumnPolicy';
import { SheetDatabaseStatusColorResolver } from '../../chrome/SheetDatabaseStatusColorResolver';
import { SheetDateEntryController } from './SheetDateEntryController';

import type { SheetDbRow } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { SheetViewComponentProps } from '../SheetViewRegistry';

const props = defineProps<SheetViewComponentProps>();
const emit = defineEmits<{ 'open-row':[sheetId:string, rowId:string] }>();
const layout = new SheetCalendarLayout();
const rowsProvider = new SheetCalendarRowsProvider();
const columnPolicy = new SheetViewColumnPolicy();
const presenter = new SheetDatabaseCellPresenter();
const dateController = computed(() => { void props.revision; return new SheetDateViewController(toRaw(props.database), props.sheetId, props.applyOperations); });
const dateEntryController = computed(() => { void props.revision; return new SheetDateEntryController(toRaw(props.database), props.sheetId, props.actor, props.applyOperations); });
const dates = new SheetDateValue();
const statusColors = new SheetDatabaseStatusColorResolver();
const anchor = ref(new Date());
const mode = ref<SheetCalendarMode>('month');
const draggedRowId = ref('');
const dragOverDay = ref('');
const undatedExpanded = ref(false);
const snapshot = computed(() => { void props.revision; return rowsProvider.load(props.database, props.sheetId, props.view); });
const undatedRows = computed(() => {
  void props.revision;
  const dateColumn = snapshot.value.dateColumn;
  if (!dateColumn) return [];
  return props.database.listRows(props.sheetId, { viewId:props.view.id, filters:props.view.filters }).filter(row => {
    const value = row.values[dateColumn.id];
    return value?.type !== 'date' || !dates.dayKey(value.iso, dateColumn.options.withTime);
  });
});
const periodLabel = computed(() => new Intl.DateTimeFormat(undefined, mode.value === 'month' ? { month:'long', year:'numeric' } : { dateStyle:'medium' }).format(anchor.value));
const weekdays = computed(() => {
  const sunday = new Date(2026, 7, 2);
  return Array.from({ length:7 }, (_value, index) => new Intl.DateTimeFormat(undefined, { weekday:'short' }).format(new Date(sunday.getFullYear(), sunday.getMonth(), sunday.getDate() + index)));
});
const days = computed(() => layout.days(anchor.value, mode.value).map(date => {
  const key = layout.dateKey(date);
  return {
    date,
    key,
    label:new Intl.DateTimeFormat(undefined, { dateStyle:'full' }).format(date),
    inMonth:date.getMonth() === anchor.value.getMonth(),
    today:key === layout.dateKey(new Date()),
    rows:snapshot.value.rowsByDay.get(key) ?? [],
  };
}));

function navigate(direction:number):void { anchor.value = layout.navigate(anchor.value, mode.value, direction); }

function changeDateColumn(event:Event):void {
  const dateColumnId = (event.target as HTMLSelectElement).value;
  if (dateColumnId && dateColumnId !== props.view.dateColumnId) dateController.value.saveView({ ...props.view, dateColumnId });
}

function addDateColumn():void { dateEntryController.value.addDateColumn(); }

function addRowOnDay(day:string):void {
  const rowId = dateEntryController.value.addRowOnDay(snapshot.value.dateColumn, day);
  if (rowId) emit('open-row', props.sheetId, rowId);
}

function startDrag(event:DragEvent, rowId:string):void {
  draggedRowId.value = rowId;
  if (!event.dataTransfer) return;
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', rowId);
}

function dropOnDay(event:DragEvent, targetDay:string):void {
  const rowId = event.dataTransfer?.getData('text/plain') || draggedRowId.value;
  const dateColumn = snapshot.value.dateColumn;
  draggedRowId.value = '';
  dragOverDay.value = '';
  if (rowId && dateColumn) dateController.value.moveDate(rowId, dateColumn, targetDay);
}

function setDragOverDay(_event:DragEvent, day:string):void { dragOverDay.value = day; }

function clearDragOverDay(event:DragEvent, day:string):void {
  const current = event.currentTarget as HTMLElement;
  if (event.relatedTarget instanceof Node && current.contains(event.relatedTarget)) return;
  if (dragOverDay.value === day) dragOverDay.value = '';
}

function rowTitle(row:SheetDbRow):string {
  const column = columnPolicy.visible(snapshot.value.columns).find(candidate => candidate.primary) ?? snapshot.value.columns[0];
  const value = column ? row.values[column.id] : undefined;
  return column && value ? presenter.text(value, column) || `Row ${row.rowIndex + 1}` : `Row ${row.rowIndex + 1}`;
}

function statusColor(row:SheetDbRow):string {
  const column = snapshot.value.statusColumn;
  const value = column ? row.values[column.id] : undefined;
  const option = column && value?.type === 'status'
    ? column.options.statusOptions?.find(candidate => candidate.id === value.optionId)
    : undefined;
  return statusColors.resolve(option?.color);
}
</script>

<style scoped>
.sheet-calendar{display:flex;height:100%;min-height:0;flex-direction:column;background:var(--bg-surface)}
.sheet-calendar-toolbar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;border-bottom:1px solid var(--border-default);padding:8px 10px}
.sheet-calendar-nav,.sheet-calendar-options,.sheet-calendar-mode{display:flex;align-items:center;gap:6px}
.sheet-calendar-nav h2{min-width:125px;margin:0;text-align:center;font-size:15px;font-weight:600}
.sheet-calendar-nav button,.sheet-calendar-mode button{min-height:30px;border:1px solid var(--border-default);border-radius:7px;padding:5px 9px;color:var(--text-primary);background:var(--bg-surface);font:inherit}
.sheet-calendar-nav button:first-child,.sheet-calendar-nav button:nth-child(3){width:30px;padding:3px;font-size:18px}
.sheet-calendar-today{font-size:11px!important}
.sheet-calendar-mode button{font-size:11px}
.sheet-calendar-options{flex-wrap:wrap}
.sheet-calendar-options label{display:flex;align-items:center;gap:6px;color:var(--text-secondary);font-size:11px}
.sheet-calendar-options select{max-width:145px;border:1px solid var(--border-default);border-radius:6px;padding:6px;color:var(--text-primary);background:var(--bg-surface);font:inherit}
.sheet-calendar-mode button[aria-pressed="true"]{border-color:var(--accent-primary);color:var(--accent-primary);background:var(--bg-surface-hover)}
.sheet-calendar-grid{display:grid;min-height:0;flex:1;grid-template-columns:repeat(7,minmax(0,1fr));grid-template-rows:26px;grid-auto-rows:minmax(74px,1fr);overflow:auto}
.sheet-calendar-weekday{display:grid;place-items:center;border-bottom:1px solid var(--border-default);color:var(--text-secondary);font-size:10px;font-weight:600}
.sheet-calendar-day{min-width:0;min-height:74px;border-right:1px solid var(--border-default);border-bottom:1px solid var(--border-default);padding:4px;background:var(--bg-surface)}
.sheet-calendar-day.outside-month{background:var(--bg-surface-hover)}
.sheet-calendar-day.today>header span{display:grid;width:21px;height:21px;place-items:center;border-radius:50%;color:var(--text-on-accent,var(--bg-surface));background:var(--accent-primary)}
.sheet-calendar-day>header{display:flex;align-items:center;color:var(--text-secondary);font-size:12px}
.sheet-calendar-day-rows{display:flex;max-height:94px;flex-direction:column;gap:3px;overflow-y:auto;margin-top:3px}
.sheet-calendar-row{display:flex;min-width:0;min-height:22px;align-items:center;gap:5px;overflow:hidden;border:1px solid var(--border-default);border-radius:6px;padding:2px 6px;color:var(--text-primary);background:var(--bg-surface);font-size:11px;text-align:left;white-space:nowrap;cursor:grab}
.sheet-calendar-row:hover{border-color:var(--border-focus);background:var(--bg-surface-hover)}
.sheet-calendar-row>span:last-child{overflow:hidden;text-overflow:ellipsis}
.sheet-calendar-event-dot{width:6px;height:6px;flex:0 0 6px;border-radius:50%;background:var(--sheet-calendar-event-color,var(--accent-primary))}
.sheet-calendar-note{display:flex;align-items:center;margin:0;padding:10px 12px;color:var(--text-secondary);font-size:12px}
.sheet-calendar-empty{display:flex;min-height:220px;flex:1;flex-direction:column;align-items:center;justify-content:center;gap:14px;margin:0;padding:24px;color:var(--text-secondary);font-size:13px;text-align:center}
.sheet-calendar-empty p{margin:0}
.sheet-calendar-empty-action{min-height:34px;border:1px solid var(--accent-primary);border-radius:8px;padding:7px 12px;color:var(--text-on-accent,var(--bg-surface));background:var(--accent-primary);font:inherit;font-size:12px;font-weight:600;cursor:pointer}
.sheet-calendar-day.drag-over{background:color-mix(in srgb,var(--accent-primary) 12%,var(--bg-surface));box-shadow:inset 0 0 0 2px var(--accent-primary)}
.sheet-calendar-day>header{justify-content:space-between}
.sheet-calendar-add-row{display:grid;width:22px;height:22px;place-items:center;border:0;border-radius:5px;color:var(--text-secondary);background:transparent;font:inherit;font-size:15px;opacity:0;cursor:pointer}
.sheet-calendar-day:hover .sheet-calendar-add-row,.sheet-calendar-day:focus-within .sheet-calendar-add-row{opacity:1}
.sheet-calendar-add-row:hover{color:var(--accent-primary);background:var(--bg-surface-hover)}
.sheet-calendar-undated{display:flex;flex:0 0 auto;flex-direction:column;gap:6px;border-top:1px solid var(--border-default);padding:8px 12px;background:var(--bg-surface)}
.sheet-calendar-undated-toggle{align-self:flex-start;border:0;padding:3px 0;color:var(--text-secondary);background:transparent;font:inherit;font-size:11px;text-align:left;cursor:pointer}
.sheet-calendar-undated-rows{display:flex;flex-wrap:wrap;gap:6px;max-height:90px;overflow:auto}
.sheet-calendar-undated-row{max-width:240px;overflow:hidden;border:1px solid var(--border-default);border-radius:7px;padding:5px 8px;color:var(--text-primary);background:var(--bg-page);font:inherit;font-size:11px;text-overflow:ellipsis;white-space:nowrap;cursor:grab}
.sheet-calendar-grid.mode-week .sheet-calendar-day{min-height:150px}
@media(max-width:620px){.sheet-calendar-toolbar{align-items:flex-start}.sheet-calendar-nav{width:100%;justify-content:space-between}.sheet-calendar-nav h2{flex:1}.sheet-calendar-options{width:100%;justify-content:space-between}.sheet-calendar-options label{flex:1}.sheet-calendar-options select{max-width:165px}.sheet-calendar-day{min-height:62px;padding:3px 2px}.sheet-calendar-day-rows{max-height:90px}.sheet-calendar-row{font-size:9px;padding:3px 2px}.sheet-calendar-grid.mode-week .sheet-calendar-day{min-height:138px}}
</style>
