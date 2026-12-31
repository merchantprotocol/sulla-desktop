<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <section class="sheet-timeline" aria-label="Timeline view">
    <header class="sheet-timeline-toolbar">
      <label><span>Start date</span><select :value="snapshot.startColumn?.id || ''" aria-label="Timeline start date field" @change="changeStartColumn"><option value="">Choose a date…</option><option v-for="column in snapshot.dateColumns" :key="column.id" :value="column.id">{{ column.name }}</option></select></label>
      <label><span>End date</span><select :value="snapshot.endColumn?.id || ''" :disabled="snapshot.dateColumns.length === 1" aria-label="Timeline end date field" @change="changeEndColumn"><option value="">Choose an end date…</option><option v-for="column in endDateColumns" :key="column.id" :value="column.id">{{ column.name }}</option></select></label>
      <label><span>Group by</span><select :value="snapshot.statusColumn?.id || ''" aria-label="Timeline group by status" @change="changeGroupColumn"><option value="">No grouping</option><option v-for="column in statusColumns" :key="column.id" :value="column.id">{{ column.name }}</option></select></label>
      <span class="sheet-timeline-count">{{ itemCount }} {{ itemCount === 1 ? 'record' : 'records' }}</span>
    </header>
    <p v-if="snapshot.dateColumns.length === 0" class="sheet-timeline-empty" role="status">Add a Date column to show items on the timeline.</p>
    <p v-else-if="!snapshot.startColumn || !snapshot.endColumn" class="sheet-timeline-empty" role="status">Choose the start and end date fields for this timeline.</p>
    <p v-else-if="itemCount === 0" class="sheet-timeline-empty" role="status">No filtered records have a valid date in the selected field or fields.</p>
    <div v-else class="sheet-timeline-scroll" aria-label="Timeline chart">
      <div class="sheet-timeline-chart" :style="{ '--timeline-width':`${chartWidth}px` }">
        <header class="sheet-timeline-axis">
          <strong>Record</strong>
          <div class="sheet-timeline-axis-days">
            <button
              v-for="(day, index) in snapshot.axisDays"
              :key="day"
              type="button"
              :title="fullDayLabel(day)"
              @dragover.prevent
              @drop.prevent="dropOnDay($event, day)"
            >{{ dayLabels[index] }}</button>
          </div>
        </header>
        <section v-for="group in snapshot.groups" :key="group.id" class="sheet-timeline-group">
          <h3 v-if="snapshot.statusColumn">{{ group.label }} <span>{{ group.items.length }}</span></h3>
          <div v-for="item in group.items" :key="item.row.rowId" class="sheet-timeline-row">
            <button type="button" class="sheet-timeline-row-title" @click="emit('open-row', sheetId, item.row.rowId)">{{ rowTitle(item.row) }}</button>
            <div class="sheet-timeline-track" :style="{ width:`${chartWidth}px` }">
              <div
                class="sheet-timeline-bar"
                :class="{ resizing:resizeState?.rowId === item.row.rowId }"
                :style="barStyle(item)"
                :title="`${rowTitle(item.row)} · ${fullDayLabel(item.startDay)} → ${fullDayLabel(item.endDay)}`"
                role="group"
                tabindex="0"
                :aria-label="`${rowTitle(item.row)} · ${fullDayLabel(item.startDay)} to ${fullDayLabel(item.endDay)}`"
                draggable="true"
                @dragstart="startDrag($event, item.row.rowId)"
                @click="emit('open-row', sheetId, item.row.rowId)"
                @keydown.enter.self="emit('open-row', sheetId, item.row.rowId)"
              >
                <button v-if="snapshot.startColumn?.id !== snapshot.endColumn?.id" type="button" class="sheet-timeline-resize-handle start" :aria-label="`Resize start of ${rowTitle(item.row)}`" @pointerdown.stop.prevent="beginResize($event, item.row.rowId, 'start')" @keydown.left.prevent="resizeByKey(item.row.rowId, 'start', -1)" @keydown.right.prevent="resizeByKey(item.row.rowId, 'start', 1)" @click="stopControlClick"></button>
                <span class="sheet-timeline-bar-label">{{ rowTitle(item.row) }}</span>
                <button v-if="snapshot.startColumn?.id !== snapshot.endColumn?.id" type="button" class="sheet-timeline-resize-handle end" :aria-label="`Resize end of ${rowTitle(item.row)}`" @pointerdown.stop.prevent="beginResize($event, item.row.rowId, 'end')" @keydown.left.prevent="resizeByKey(item.row.rowId, 'end', -1)" @keydown.right.prevent="resizeByKey(item.row.rowId, 'end', 1)" @click="stopControlClick"></button>
              </div>
            </div>
          </div>
        </section>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue';

import { SheetDatabaseCellPresenter } from '../../database/SheetDatabaseCellPresenter';
import { SheetDateViewController } from '../SheetDateViewController';
import { SheetTimelineRowsProvider, type SheetTimelineItem } from '../SheetTimelineRowsProvider';

import type { SheetDbColumn, SheetDbRow } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { SheetViewComponentProps } from '../SheetViewRegistry';

const props = defineProps<SheetViewComponentProps>();
const emit = defineEmits<{ 'open-row':[sheetId:string, rowId:string] }>();
const dayWidth = 38;
const presenter = new SheetDatabaseCellPresenter();
const rowsProvider = new SheetTimelineRowsProvider();
const dateController = new SheetDateViewController(props.database, props.sheetId, props.applyOperations);
const draggedRowId = ref('');
const resizeState = ref<{ rowId:string; edge:'start' | 'end'; originX:number; deltaDays:number } | null>(null);
const snapshot = computed(() => { void props.revision; return rowsProvider.load(props.database, props.sheetId, props.view); });
const chartWidth = computed(() => snapshot.value.axisDays.length * dayWidth);
const dayLabels = computed(() => snapshot.value.axisDays.map(day => new Date(`${day}T00:00:00`).toLocaleDateString(undefined, { weekday:'short', day:'numeric' })));
const statusColumns = computed(() => snapshot.value.columns.filter(column => column.type === 'status'));
const endDateColumns = computed(() => snapshot.value.dateColumns.length === 1
  ? snapshot.value.dateColumns
  : snapshot.value.dateColumns.filter(column => column.id !== snapshot.value.startColumn?.id));
const itemCount = computed(() => snapshot.value.groups.reduce((total, group) => total + group.items.length, 0));

function changeStartColumn(event:Event):void {
  const dateColumnId = (event.target as HTMLSelectElement).value;
  if (!dateColumnId || dateColumnId === props.view.dateColumnId) return;
  const endDateColumnId = props.view.endDateColumnId === dateColumnId
    ? snapshot.value.dateColumns.find(column => column.id !== dateColumnId)?.id
    : props.view.endDateColumnId ?? snapshot.value.dateColumns.find(column => column.id !== dateColumnId)?.id;
  dateController.saveView({ ...props.view, dateColumnId, endDateColumnId });
}

function changeEndColumn(event:Event):void {
  const endDateColumnId = (event.target as HTMLSelectElement).value;
  if (endDateColumnId && endDateColumnId !== props.view.endDateColumnId) dateController.saveView({ ...props.view, endDateColumnId });
}

function changeGroupColumn(event:Event):void {
  const groupByColumnId = (event.target as HTMLSelectElement).value || undefined;
  if (groupByColumnId !== props.view.groupByColumnId) dateController.saveView({ ...props.view, groupByColumnId });
}

function startDrag(event:DragEvent, rowId:string):void {
  draggedRowId.value = rowId;
  if (!event.dataTransfer) return;
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', rowId);
}

function dropOnDay(event:DragEvent, targetDay:string):void {
  const rowId = event.dataTransfer?.getData('text/plain') || draggedRowId.value;
  const start = snapshot.value.startColumn;
  const end = snapshot.value.endColumn;
  draggedRowId.value = '';
  if (rowId && start && end) dateController.moveIntervalToDay(rowId, start, end, targetDay);
}

function beginResize(event:PointerEvent, rowId:string, edge:'start' | 'end'):void {
  resizeState.value = { rowId, edge, originX:event.clientX, deltaDays:0 };
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', finishResize, { once:true });
  window.addEventListener('pointercancel', finishResize, { once:true });
}

function onPointerMove(event:PointerEvent):void {
  if (resizeState.value) resizeState.value.deltaDays = Math.round((event.clientX - resizeState.value.originX) / dayWidth);
}

function finishResize():void {
  window.removeEventListener('pointermove', onPointerMove);
  window.removeEventListener('pointerup', finishResize);
  window.removeEventListener('pointercancel', finishResize);
  const resize = resizeState.value;
  const start = snapshot.value.startColumn;
  const end = snapshot.value.endColumn;
  resizeState.value = null;
  if (resize && resize.deltaDays && start && end) dateController.resizeInterval(resize.rowId, start, end, resize.edge, resize.deltaDays);
}

function resizeByKey(rowId:string, edge:'start' | 'end', amount:number):void {
  const start = snapshot.value.startColumn;
  const end = snapshot.value.endColumn;
  if (start && end) dateController.resizeInterval(rowId, start, end, edge, amount);
}

function stopControlClick(event:MouseEvent):void { event.stopPropagation(); }

function barStyle(item:SheetTimelineItem):Record<string, string> {
  return {
    left:`${item.startOffset * dayWidth}px`,
    width:`${Math.max(dayWidth - 3, item.duration * dayWidth - 3)}px`,
  };
}

function rowTitle(row:SheetDbRow):string {
  const column = snapshot.value.columns.find(candidate => candidate.primary) ?? snapshot.value.columns[0];
  const value = column ? row.values[column.id] : undefined;
  return column && value ? presenter.text(value, column) || `Row ${row.rowIndex + 1}` : `Row ${row.rowIndex + 1}`;
}

function fullDayLabel(day:string):string {
  const date = new Date(`${day}T00:00:00`);
  return new Intl.DateTimeFormat(undefined, { dateStyle:'medium' }).format(date);
}

onBeforeUnmount(() => {
  window.removeEventListener('pointermove', onPointerMove);
  window.removeEventListener('pointerup', finishResize);
  window.removeEventListener('pointercancel', finishResize);
});
</script>

<style scoped>
.sheet-timeline{display:flex;height:100%;min-height:0;flex-direction:column;background:var(--bg-surface)}
.sheet-timeline-toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:10px;border-bottom:1px solid var(--border-default);padding:8px 10px}
.sheet-timeline-toolbar label{display:flex;align-items:center;gap:6px;color:var(--text-secondary);font-size:11px}
.sheet-timeline-toolbar select{max-width:145px;border:1px solid var(--border-default);border-radius:6px;padding:6px;color:var(--text-primary);background:var(--bg-surface);font:inherit}
.sheet-timeline-count{margin-left:auto;color:var(--text-secondary);font-size:11px;font-variant-numeric:tabular-nums}
.sheet-timeline-empty{margin:18px;color:var(--text-secondary);font-size:13px}
.sheet-timeline-scroll{min-height:0;flex:1;overflow:auto;overscroll-behavior:contain}
.sheet-timeline-chart{min-width:100%;width:max-content}
.sheet-timeline-axis,.sheet-timeline-row{display:flex;min-width:100%;align-items:center}
.sheet-timeline-axis{position:sticky;z-index:2;top:0;height:42px;border-bottom:1px solid var(--border-default);background:var(--bg-surface)}
.sheet-timeline-axis>strong,.sheet-timeline-row-title{position:sticky;left:0;z-index:1;display:flex;width:156px;min-width:156px;align-items:center;box-sizing:border-box;border-right:1px solid var(--border-default);padding:0 10px;background:var(--bg-surface);font-size:11px}
.sheet-timeline-axis>strong{height:100%;color:var(--text-secondary)}
.sheet-timeline-axis-days{display:flex;flex:0 0 auto}
.sheet-timeline-axis-days button{display:flex;width:38px;height:42px;flex:0 0 38px;align-items:center;justify-content:center;border:0;border-right:1px solid var(--border-default);padding:0;color:var(--text-secondary);background:transparent;font-size:9px}
.sheet-timeline-axis-days button:hover{color:var(--accent-primary);background:var(--bg-surface-hover)}
.sheet-timeline-group h3{margin:0;border-bottom:1px solid var(--border-default);padding:8px 10px;color:var(--text-primary);background:var(--bg-surface-hover);font-size:11px}
.sheet-timeline-group h3 span{margin-left:5px;color:var(--text-secondary);font-weight:400}
.sheet-timeline-row{height:42px;border-bottom:1px solid var(--border-default)}
.sheet-timeline-row-title{height:100%;overflow:hidden;border:0;border-right:1px solid var(--border-default);color:var(--text-primary);text-align:left;text-overflow:ellipsis;white-space:nowrap;cursor:pointer}
.sheet-timeline-row-title:hover{color:var(--accent-primary);background:var(--bg-surface-hover)}
.sheet-timeline-track{position:relative;height:100%;flex:0 0 auto;background:repeating-linear-gradient(90deg,transparent 0,transparent 37px,var(--border-default) 37px,var(--border-default) 38px)}
.sheet-timeline-bar{position:absolute;top:9px;display:flex;height:24px;min-width:35px;align-items:center;justify-content:space-between;overflow:hidden;border:1px solid var(--accent-primary);border-radius:7px;padding:0;color:var(--text-on-accent,var(--bg-surface));background:var(--accent-primary);cursor:grab;touch-action:none}
.sheet-timeline-bar.resizing{opacity:.72}
.sheet-timeline-bar-label{min-width:0;overflow:hidden;padding:0 3px;font-size:10px;text-overflow:ellipsis;white-space:nowrap}
.sheet-timeline-resize-handle{width:8px;height:100%;flex:0 0 8px;border:0;padding:0;background:rgb(0 0 0 / 12%);cursor:ew-resize}
.sheet-timeline-resize-handle:focus-visible{outline:2px solid var(--text-primary);outline-offset:-2px}
@media(max-width:620px){.sheet-timeline-toolbar{gap:7px}.sheet-timeline-toolbar label{width:100%;justify-content:space-between}.sheet-timeline-toolbar select{flex:1;max-width:210px}.sheet-timeline-count{width:100%;margin:0}.sheet-timeline-axis>strong,.sheet-timeline-row-title{width:128px;min-width:128px}.sheet-timeline-axis-days button{font-size:8px}}
</style>
