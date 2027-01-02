<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <section class="sheet-timeline" aria-label="Timeline view">
    <header class="sheet-timeline-toolbar">
      <div class="sheet-timeline-heading"><h2>{{ windowLabel }}</h2><span>one lane per {{ groupLabel }}</span></div>
      <nav class="sheet-timeline-nav" aria-label="Timeline window">
        <button type="button" aria-label="Previous timeline window" @click="shiftWindow(-1)">‹ Prev</button>
        <button type="button" @click="showToday">Today</button>
        <button type="button" aria-label="Next timeline window" @click="shiftWindow(1)">Next ›</button>
      </nav>
      <details ref="optionsMenu" class="sheet-timeline-options">
        <summary>Options</summary>
        <div class="sheet-timeline-options-panel">
          <label><span>Start date</span><select :value="snapshot.startColumn?.id || ''" aria-label="Timeline start date field" @change="changeStartColumn"><option value="">Choose a date…</option><option v-for="column in snapshot.dateColumns" :key="column.id" :value="column.id">{{ column.name }}</option></select></label>
          <label><span>End date</span><select :value="snapshot.endColumn?.id || ''" :disabled="snapshot.dateColumns.length === 1" aria-label="Timeline end date field" @change="changeEndColumn"><option value="">Choose an end date…</option><option v-for="column in endDateColumns" :key="column.id" :value="column.id">{{ column.name }}</option></select></label>
          <label><span>Group by</span><select :value="snapshot.groupByColumn?.id || ''" aria-label="Timeline group by" @change="changeGroupColumn"><option value="">Automatic</option><option v-for="column in snapshot.groupColumns" :key="column.id" :value="column.id">{{ column.name }}</option></select></label>
        </div>
      </details>
    </header>
    <div v-if="snapshot.dateColumns.length === 0" class="sheet-timeline-empty" role="status">
      <p>Add a Date column to show items on the timeline.</p>
      <button type="button" class="sheet-timeline-empty-action" @click="addDateColumn">＋ Add Date column</button>
    </div>
    <p v-else-if="!snapshot.startColumn || !snapshot.endColumn" class="sheet-timeline-empty" role="status">Choose the start and end date fields for this timeline.</p>
    <p v-else-if="itemCount === 0 && undatedRows.length === 0" class="sheet-timeline-empty" role="status">No filtered records have a valid date in this window.</p>
    <div v-else class="sheet-timeline-scroll" aria-label="Timeline chart">
      <div class="sheet-timeline-chart" :style="{ '--timeline-width':`${chartWidth}px` }">
        <header class="sheet-timeline-axis">
          <div class="sheet-timeline-axis-label" aria-hidden="true" />
          <div class="sheet-timeline-axis-days">
            <button
              v-for="(day, index) in snapshot.axisDays"
              :key="day"
              :class="{ today:day === snapshot.todayDay }"
              type="button"
              :title="fullDayLabel(day)"
              @dragover.prevent
              @drop.prevent="dropOnDay($event, day)"
            >{{ dayLabels[index] }}</button>
          </div>
        </header>
        <section v-for="group in snapshot.groups" :key="group.id" class="sheet-timeline-group">
          <div class="sheet-timeline-row" :style="{ height:`${Math.max(44, group.stackCount * 32 + 8)}px` }">
            <div class="sheet-timeline-row-title">
              <span class="sheet-timeline-lane-avatar" :class="`kind-${group.kind}`" :style="{ '--timeline-lane-color':group.color || 'var(--accent-primary)' }">{{ group.kind === 'person' ? initials(group.label) : '' }}</span>
              <span>{{ group.label }}</span>
            </div>
            <div
              class="sheet-timeline-track"
              :class="{ 'drag-over':dragOverTrack?.groupId === group.id }"
              :style="{ width:`${chartWidth}px`, '--timeline-drop-index':dragOverTrack?.groupId === group.id ? dragOverTrack.index : -1 }"
              @dragenter.prevent="setTrackDropTarget($event, group.id)"
              @dragover.prevent="setTrackDropTarget($event, group.id)"
              @dragleave="clearTrackDropTarget($event, group.id)"
              @drop.prevent.stop="dropOnTrack($event)"
            >
              <div
                v-for="item in group.items"
                :key="item.row.rowId"
                class="sheet-timeline-bar"
                :class="{ resizing:resizeState?.rowId === item.row.rowId }"
                :style="barStyle(item)"
                :title="`${rowTitle(item.row)} · ${fullDayLabel(item.startDay)} → ${fullDayLabel(item.endDay)}`"
                role="button"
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
        <section v-if="snapshot.groups.length === 0 && undatedRows.length" class="sheet-timeline-group" aria-label="Unassigned lane">
          <div class="sheet-timeline-row">
            <div class="sheet-timeline-row-title">
              <span class="sheet-timeline-lane-avatar kind-unassigned" aria-hidden="true" />
              <span>Unassigned</span>
            </div>
            <div
              class="sheet-timeline-track"
              :class="{ 'drag-over':dragOverTrack?.groupId === 'undated' }"
              :style="{ width:`${chartWidth}px`, '--timeline-drop-index':dragOverTrack?.groupId === 'undated' ? dragOverTrack.index : -1 }"
              @dragenter.prevent="setTrackDropTarget($event, 'undated')"
              @dragover.prevent="setTrackDropTarget($event, 'undated')"
              @dragleave="clearTrackDropTarget($event, 'undated')"
              @drop.prevent.stop="dropOnTrack($event)"
            />
          </div>
        </section>
      </div>
    </div>
    <section v-if="undatedRows.length && snapshot.startColumn && snapshot.endColumn" class="sheet-timeline-undated" aria-label="Undated rows">
      <button type="button" class="sheet-timeline-undated-toggle" :aria-expanded="undatedExpanded" @click="undatedExpanded = !undatedExpanded">
        <span aria-hidden="true">{{ undatedExpanded ? '▾' : '▸' }}</span>
        {{ undatedRows.length }} {{ undatedRows.length === 1 ? 'row has' : 'rows have' }} no date
      </button>
      <div v-if="undatedExpanded" class="sheet-timeline-undated-rows">
        <button v-for="row in undatedRows" :key="row.rowId" type="button" class="sheet-timeline-undated-row" draggable="true" @dragstart="startDrag($event, row.rowId)" @click="emit('open-row', sheetId, row.rowId)">{{ rowTitle(row) }}</button>
      </div>
    </section>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, toRaw } from 'vue';

import { SheetDatabaseCellPresenter } from '../../database/SheetDatabaseCellPresenter';
import { SheetDateViewController } from '../SheetDateViewController';
import { SheetDateValue } from '../SheetDateValue';
import { SheetTimelineRowsProvider, type SheetTimelineItem } from '../SheetTimelineRowsProvider';
import { SheetDateEntryController } from '../calendar/SheetDateEntryController';
import { SheetTimelineDropController } from './SheetTimelineDropController';

import type { SheetDbColumn, SheetDbRow } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { SheetViewComponentProps } from '../SheetViewRegistry';

const props = defineProps<SheetViewComponentProps>();
const emit = defineEmits<{ 'open-row':[sheetId:string, rowId:string] }>();
const dayWidth = 60;
const presenter = new SheetDatabaseCellPresenter();
const rowsProvider = new SheetTimelineRowsProvider();
const dateController = computed(() => { void props.revision; return new SheetDateViewController(toRaw(props.database), props.sheetId, props.applyOperations); });
const dateEntryController = computed(() => { void props.revision; return new SheetDateEntryController(toRaw(props.database), props.sheetId, props.actor, props.applyOperations); });
const dropController = computed(() => { void props.revision; return new SheetTimelineDropController(toRaw(props.database), props.sheetId, props.applyOperations); });
const dates = new SheetDateValue();
const optionsMenu = ref<HTMLDetailsElement | null>(null);
const draggedRowId = ref('');
const windowStart = ref('');
const undatedExpanded = ref(false);
const dragOverTrack = ref<{ groupId:string; index:number } | null>(null);
const resizeState = ref<{ rowId:string; edge:'start' | 'end'; originX:number; deltaDays:number } | null>(null);
const snapshot = computed(() => { void props.revision; return rowsProvider.load(props.database, props.sheetId, props.view, windowStart.value || undefined); });
const chartWidth = computed(() => snapshot.value.axisDays.length * dayWidth);
const dayLabels = computed(() => snapshot.value.axisDays.map(day => new Date(`${day}T00:00:00`).toLocaleDateString(undefined, { weekday:'short', day:'numeric' })));
const windowLabel = computed(() => {
  const start = snapshot.value.axisStart;
  const end = snapshot.value.axisEnd;
  const startDate = new Date(`${start}T00:00:00`);
  const endDate = new Date(`${end}T00:00:00`);
  const format = (date:Date) => new Intl.DateTimeFormat(undefined, { month:'short', day:'numeric' }).format(date);
  return `${format(startDate)} – ${format(endDate)}`;
});
const groupLabel = computed(() => snapshot.value.groupByColumn?.name || 'record');
const endDateColumns = computed(() => snapshot.value.dateColumns.length === 1
  ? snapshot.value.dateColumns
  : snapshot.value.dateColumns.filter(column => column.id !== snapshot.value.startColumn?.id));
const itemCount = computed(() => snapshot.value.groups.reduce((total, group) => total + group.items.length, 0));
const undatedRows = computed(() => {
  void props.revision;
  const start = snapshot.value.startColumn;
  const end = snapshot.value.endColumn;
  if (!start || !end) return [];
  return props.database.listRows(props.sheetId, { viewId:props.view.id, filters:props.view.filters }).filter(row => {
    const startValue = row.values[start.id];
    const endValue = row.values[end.id];
    return startValue?.type !== 'date' || endValue?.type !== 'date'
      || !dates.dayKey(startValue.iso, start.options.withTime) || !dates.dayKey(endValue.iso, end.options.withTime);
  });
});

function changeStartColumn(event:Event):void {
  const dateColumnId = (event.target as HTMLSelectElement).value;
  if (!dateColumnId || dateColumnId === props.view.dateColumnId) return;
  const endDateColumnId = props.view.endDateColumnId === dateColumnId
    ? snapshot.value.dateColumns.find(column => column.id !== dateColumnId)?.id
    : props.view.endDateColumnId ?? snapshot.value.dateColumns.find(column => column.id !== dateColumnId)?.id;
  dateController.value.saveView({ ...props.view, dateColumnId, endDateColumnId });
}

function changeEndColumn(event:Event):void {
  const endDateColumnId = (event.target as HTMLSelectElement).value;
  if (endDateColumnId && endDateColumnId !== props.view.endDateColumnId) dateController.value.saveView({ ...props.view, endDateColumnId });
}

function changeGroupColumn(event:Event):void {
  const groupByColumnId = (event.target as HTMLSelectElement).value || undefined;
  if (groupByColumnId !== props.view.groupByColumnId) dateController.value.saveView({ ...props.view, groupByColumnId });
}

function addDateColumn():void { dateEntryController.value.addDateColumn(); }

function shiftWindow(direction:-1 | 1):void {
  windowStart.value = dates.addDays(snapshot.value.axisStart, direction * 14);
}

function showToday():void { windowStart.value = ''; }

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
  dragOverTrack.value = null;
  if (rowId && start && end) dropController.value.drop(rowId, start, end, targetDay);
}

function setTrackDropTarget(event:DragEvent, groupId:string):void {
  const track = event.currentTarget as HTMLElement;
  const index = Math.max(0, Math.min(snapshot.value.axisDays.length - 1, Math.floor((event.clientX - track.getBoundingClientRect().left) / dayWidth)));
  dragOverTrack.value = { groupId, index };
}

function clearTrackDropTarget(event:DragEvent, groupId:string):void {
  const track = event.currentTarget as HTMLElement;
  if (event.relatedTarget instanceof Node && track.contains(event.relatedTarget)) return;
  if (dragOverTrack.value?.groupId === groupId) dragOverTrack.value = null;
}

function dropOnTrack(event:DragEvent):void {
  const rowId = event.dataTransfer?.getData('text/plain') || draggedRowId.value;
  const track = event.currentTarget as HTMLElement;
  const dayIndex = Math.max(0, Math.min(snapshot.value.axisDays.length - 1, Math.floor((event.clientX - track.getBoundingClientRect().left) / dayWidth)));
  const targetDay = snapshot.value.axisDays[dayIndex];
  const start = snapshot.value.startColumn;
  const end = snapshot.value.endColumn;
  draggedRowId.value = '';
  dragOverTrack.value = null;
  if (rowId && start && end && targetDay) dropController.value.drop(rowId, start, end, targetDay);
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
  if (resize && resize.deltaDays && start && end) dateController.value.resizeInterval(resize.rowId, start, end, resize.edge, resize.deltaDays);
}

function resizeByKey(rowId:string, edge:'start' | 'end', amount:number):void {
  const start = snapshot.value.startColumn;
  const end = snapshot.value.endColumn;
  if (start && end) dateController.value.resizeInterval(rowId, start, end, edge, amount);
}

function stopControlClick(event:MouseEvent):void { event.stopPropagation(); }

function barStyle(item:SheetTimelineItem):Record<string, string> {
  return {
    left:`${item.startOffset * dayWidth}px`,
    top:`${9 + item.stackIndex * 32}px`,
    width:`${Math.max(120, item.duration * dayWidth - 3)}px`,
    '--sheet-timeline-status-color':item.statusColor || 'var(--accent-primary)',
  };
}

function initials(label:string):string {
  return label.split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0]?.toLocaleUpperCase() ?? '').join('');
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

function closeOptionsOnOutside(event:MouseEvent):void {
  if (event.target instanceof Node && !optionsMenu.value?.contains(event.target) && optionsMenu.value) optionsMenu.value.open = false;
}

function closeOptionsOnEscape(event:KeyboardEvent):void {
  if (event.key !== 'Escape' || !optionsMenu.value?.open) return;
  optionsMenu.value.open = false;
  event.stopPropagation();
}

onMounted(() => {
  document.addEventListener('click', closeOptionsOnOutside);
  document.addEventListener('keydown', closeOptionsOnEscape);
});

onBeforeUnmount(() => {
  document.removeEventListener('click', closeOptionsOnOutside);
  document.removeEventListener('keydown', closeOptionsOnEscape);
  window.removeEventListener('pointermove', onPointerMove);
  window.removeEventListener('pointerup', finishResize);
  window.removeEventListener('pointercancel', finishResize);
});
</script>

<style scoped>
.sheet-timeline{display:flex;height:100%;min-height:0;flex-direction:column;background:var(--bg-surface)}
.sheet-timeline-toolbar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;border-bottom:1px solid var(--border-default);padding:12px 14px}
.sheet-timeline-heading{display:flex;align-items:baseline;gap:8px;min-width:0}
.sheet-timeline-heading h2{margin:0;font-size:15px;font-weight:600;letter-spacing:-.01em}
.sheet-timeline-heading>span{color:var(--text-secondary);font-size:12px}
.sheet-timeline-nav{display:flex;align-items:center;gap:5px}
.sheet-timeline-nav button{min-height:30px;border:1px solid var(--border-default);border-radius:7px;padding:5px 8px;color:var(--text-primary);background:var(--bg-surface);font:inherit;font-size:11px;cursor:pointer}
.sheet-timeline-nav button:hover{background:var(--bg-surface-hover)}
.sheet-timeline-options{position:relative;flex:0 0 auto}
.sheet-timeline-options>summary{border:1px solid var(--border-default);border-radius:7px;padding:6px 9px;color:var(--text-secondary);background:var(--bg-surface);font-size:11px;cursor:pointer}
.sheet-timeline-options-panel{position:absolute;z-index:3;top:34px;right:0;display:flex;min-width:230px;flex-direction:column;gap:8px;border:1px solid var(--border-default);border-radius:9px;padding:10px;background:var(--bg-surface);box-shadow:var(--shadow-lg,0 12px 30px rgb(20 31 45 / 18%))}
.sheet-timeline-options-panel label{display:flex;align-items:center;justify-content:space-between;gap:8px;color:var(--text-secondary);font-size:11px}
.sheet-timeline-options-panel select{min-width:0;max-width:145px;border:1px solid var(--border-default);border-radius:6px;padding:6px;color:var(--text-primary);background:var(--bg-surface);font:inherit}
.sheet-timeline-empty{display:flex;min-height:220px;flex:1;flex-direction:column;align-items:center;justify-content:center;gap:14px;margin:0;padding:24px;color:var(--text-secondary);font-size:13px;text-align:center}
.sheet-timeline-empty p{margin:0}
.sheet-timeline-empty-action{min-height:34px;border:1px solid var(--accent-primary);border-radius:8px;padding:7px 12px;color:var(--text-on-accent,var(--bg-surface));background:var(--accent-primary);font:inherit;font-size:12px;font-weight:600;cursor:pointer}
.sheet-timeline-undated{display:flex;flex:0 0 auto;flex-direction:column;gap:6px;border-bottom:1px solid var(--border-default);padding:8px 12px;background:var(--bg-surface)}
.sheet-timeline-undated-toggle{align-self:flex-start;border:0;padding:3px 0;color:var(--text-secondary);background:transparent;font:inherit;font-size:11px;text-align:left;cursor:pointer}
.sheet-timeline-undated-rows{display:flex;flex-wrap:wrap;gap:6px;max-height:90px;overflow:auto}
.sheet-timeline-undated-row{max-width:240px;overflow:hidden;border:1px solid var(--border-default);border-radius:7px;padding:5px 8px;color:var(--text-primary);background:var(--bg-page);font:inherit;font-size:11px;text-overflow:ellipsis;white-space:nowrap;cursor:grab}
.sheet-timeline-scroll{min-height:0;flex:1;overflow:auto;overscroll-behavior:contain}
.sheet-timeline-chart{min-width:100%;width:max-content}
.sheet-timeline-axis,.sheet-timeline-row{display:flex;min-width:100%;align-items:center}
.sheet-timeline-axis{position:sticky;z-index:2;top:0;height:42px;border-bottom:1px solid var(--border-default);background:var(--bg-surface)}
.sheet-timeline-axis-label,.sheet-timeline-row-title{position:sticky;left:0;z-index:1;display:flex;width:150px;min-width:150px;align-items:center;box-sizing:border-box;border-right:1px solid var(--border-default);padding:0 10px;background:var(--bg-surface);font-size:11px}
.sheet-timeline-axis-label{height:100%}
.sheet-timeline-axis-days{display:flex;flex:0 0 auto}
.sheet-timeline-axis-days button{display:flex;width:60px;height:30px;flex:0 0 60px;align-items:center;justify-content:center;border:0;border-right:1px solid var(--border-default);padding:0;color:var(--text-secondary);background:transparent;font-size:10px}
.sheet-timeline-axis-days button:hover{color:var(--accent-primary);background:var(--bg-surface-hover)}
.sheet-timeline-axis-days button.today{color:var(--accent-primary);font-weight:600}
.sheet-timeline-row{display:flex;height:44px;min-width:100%;align-items:center;border-bottom:1px solid var(--border-default)}
.sheet-timeline-row-title{height:100%;gap:8px;overflow:hidden;border:0;border-right:1px solid var(--border-default);color:var(--text-primary);text-align:left;text-overflow:ellipsis;white-space:nowrap}
.sheet-timeline-row-title>span:last-child{overflow:hidden;text-overflow:ellipsis}
.sheet-timeline-lane-avatar{display:grid;width:22px;height:22px;flex:0 0 22px;place-items:center;border-radius:50%;color:var(--text-primary);background:var(--bg-surface-hover);font-size:9px;font-weight:600}
.sheet-timeline-lane-avatar.kind-status{width:8px;height:8px;flex-basis:8px;background:var(--timeline-lane-color,var(--accent-primary))}
.sheet-timeline-lane-avatar.kind-unassigned{width:8px;height:8px;flex-basis:8px;background:var(--border-strong)}
.sheet-timeline-track{position:relative;height:100%;flex:0 0 auto;background:repeating-linear-gradient(90deg,transparent 0,transparent 59px,var(--border-default) 59px,var(--border-default) 60px)}
.sheet-timeline-track::before{content:"";position:absolute;top:0;bottom:0;left:-60px;width:60px;pointer-events:none}
.sheet-timeline-track.drag-over::before{left:calc(var(--timeline-drop-index,0) * 60px);background:color-mix(in srgb,var(--accent-primary) 12%,transparent);box-shadow:inset 0 0 0 1px var(--accent-primary)}
.sheet-timeline-bar{position:absolute;z-index:1;display:flex;height:26px;min-width:120px;align-items:center;justify-content:space-between;overflow:hidden;border:0;border-radius:7px;padding:0;color:var(--text-primary);background:color-mix(in srgb,var(--sheet-timeline-status-color,var(--accent-primary)) 14%,var(--bg-surface));box-shadow:inset 3px 0 0 var(--sheet-timeline-status-color,var(--accent-primary));cursor:grab;touch-action:none}
.sheet-timeline-bar.resizing{opacity:.72}
.sheet-timeline-bar-label{min-width:0;overflow:hidden;padding:0 3px;font-size:10px;text-overflow:ellipsis;white-space:nowrap}
.sheet-timeline-resize-handle{width:8px;height:100%;flex:0 0 8px;border:0;padding:0;background:rgb(0 0 0 / 12%);cursor:ew-resize}
.sheet-timeline-resize-handle:focus-visible{outline:2px solid var(--text-primary);outline-offset:-2px}
@media(max-width:620px){.sheet-timeline-toolbar{gap:7px}.sheet-timeline-heading{width:100%;align-items:flex-start;flex-direction:column;gap:3px}.sheet-timeline-nav{flex:1}.sheet-timeline-nav button{flex:1}.sheet-timeline-options-panel{position:fixed;top:auto;right:12px}.sheet-timeline-options-panel label{justify-content:space-between}.sheet-timeline-options-panel select{flex:1;max-width:210px}.sheet-timeline-axis-label,.sheet-timeline-row-title{width:128px;min-width:128px}.sheet-timeline-axis-days button{font-size:8px}}
</style>
