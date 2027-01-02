<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <section class="sheet-board-lane" :aria-label="`${option.label}, ${rows.length} rows`" @dragover.prevent @drop="dropRow">
    <header class="sheet-board-lane-header">
      <span class="sheet-board-status-pill" :style="statusStyle"><span />{{ option.label }}</span>
      <span class="sheet-board-lane-count">{{ rows.length }}</span>
      <span v-if="formattedTotal" class="sheet-board-lane-total">{{ formattedTotal }}</span>
    </header>
    <div ref="scrollRoot" class="sheet-board-lane-scroll" @scroll.passive="refreshWindow">
      <div :style="{ height:`${visible.before}px` }" aria-hidden="true" />
      <div v-for="row in visibleRows" :key="row.rowId" class="sheet-board-virtual-item">
        <SheetBoardCard
          :row="row"
          :columns="columns"
          :status-column-id="statusColumnId"
          :status-options="allOptions"
          :hidden-column-ids="hiddenColumnIds"
          :focus-title="focusRowId === row.rowId"
          @open="emit('open', $event)"
          @open-linked-row="forwardLinkedRow"
          @move="forwardMove"
          @rename="forwardRename"
          @delete-row="emit('delete-row', $event)"
        />
      </div>
      <div :style="{ height:`${visible.after}px` }" aria-hidden="true" />
      <p v-if="rows.length === 0" class="sheet-board-lane-empty">Nothing here for this view</p>
      <button v-if="option.id" type="button" class="sheet-board-lane-add" @click="emit('add-row', option)">＋ New row</button>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';

import { SheetDatabaseStatusColorResolver } from '../chrome/SheetDatabaseStatusColorResolver';
import SheetBoardCard from './SheetBoardCard.vue';
import { SheetBoardVirtualizer } from './SheetBoardVirtualizer';

import type { SheetDbColumn, SheetDbRow, SheetDbStatusOption } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

const props = defineProps<{
  option:SheetDbStatusOption;
  rows:readonly SheetDbRow[];
  columns:readonly SheetDbColumn[];
  statusColumnId:string;
  allOptions:readonly SheetDbStatusOption[];
  hiddenColumnIds:readonly string[];
  valueColumn?:SheetDbColumn;
  focusRowId?:string;
}>();
const emit = defineEmits<{
  open:[rowId:string];
  'open-linked-row':[sheetId:string, rowId:string];
  move:[rowId:string, option:SheetDbStatusOption];
  rename:[rowId:string, columnId:string, title:string];
  'delete-row':[rowId:string];
  'add-row':[option:SheetDbStatusOption];
}>();
const virtualizer = new SheetBoardVirtualizer(126);
const statusColors = new SheetDatabaseStatusColorResolver();
const scrollRoot = ref<HTMLElement | null>(null);
const scrollTop = ref(0);
const viewportHeight = ref(620);
let resizeObserver:ResizeObserver | undefined;
const visible = computed(() => virtualizer.window(scrollTop.value, viewportHeight.value, props.rows.length));
const visibleRows = computed(() => props.rows.slice(visible.value.start, visible.value.end));
const statusStyle = computed(() => ({ '--lane-color':statusColors.resolve(props.option.color) }));
const totalValue = computed(() => props.rows.reduce((total, row) => {
  const value = props.valueColumn ? row.values[props.valueColumn.id] : undefined;
  return total + (value?.type === 'currency' || value?.type === 'number' ? value.value : 0);
}, 0));
const formattedTotal = computed(() => {
  if (!props.valueColumn || props.rows.length === 0 || totalValue.value <= 0) return '';
  if (props.valueColumn.type === 'number') {
    return new Intl.NumberFormat(undefined, { maximumFractionDigits:props.valueColumn.options.decimals ?? 2 }).format(totalValue.value);
  }
  try {
    return new Intl.NumberFormat('en-US', { style:'currency', currency:props.valueColumn.options.currency || 'USD', maximumFractionDigits:0 }).format(totalValue.value);
  }
  catch {
    return `$${Math.round(totalValue.value).toLocaleString('en-US')}`;
  }
});

function refreshWindow(event?:Event):void {
  const root = scrollRoot.value ?? (event?.target as HTMLElement | undefined);
  if (!root) return;
  scrollTop.value = root.scrollTop;
  viewportHeight.value = root.clientHeight;
}

function dropRow(event:DragEvent):void {
  if (!props.option.id) return;
  const rowId = event.dataTransfer?.getData('text/plain');
  if (rowId) emit('move', rowId, props.option);
}

function forwardMove(rowId:string, option:SheetDbStatusOption):void {
  emit('move', rowId, option);
}

function forwardLinkedRow(sheetId:string, rowId:string):void {
  emit('open-linked-row', sheetId, rowId);
}

function forwardRename(rowId:string, columnId:string, title:string):void {
  emit('rename', rowId, columnId, title);
}

onMounted(() => {
  refreshWindow();
  if (scrollRoot.value) {
    resizeObserver = new ResizeObserver(() => refreshWindow());
    resizeObserver.observe(scrollRoot.value);
  }
});
onBeforeUnmount(() => resizeObserver?.disconnect());
watch([() => props.focusRowId, () => props.rows.length], ([focusRowId]) => {
  const root = scrollRoot.value;
  if (!root) return;
  if (focusRowId && props.rows.some(row => row.rowId === focusRowId)) {
    void nextTick(() => {
      root.scrollTop = root.scrollHeight;
      refreshWindow();
    });
    return;
  }
  refreshWindow();
});
</script>

<style scoped>
.sheet-board-lane{display:flex;flex:1 1 206px;min-width:186px;max-width:280px;height:100%;flex-direction:column;border:1px solid var(--border-default);border-radius:14px;padding:5px 6px 8px;background:color-mix(in srgb,var(--bg-surface-hover) 52%,var(--bg-surface))}
.sheet-board-lane-header{display:flex;flex:0 0 auto;align-items:center;gap:8px;padding:6px 6px 10px}
.sheet-board-status-pill{display:inline-flex;max-width:calc(100% - 75px);align-items:center;gap:6px;overflow:hidden;border-radius:999px;padding:4px 9px;color:var(--text-primary);background:color-mix(in srgb,var(--lane-color) 14%,var(--bg-surface));font-size:12px;font-weight:600;text-overflow:ellipsis;white-space:nowrap}
.sheet-board-status-pill span{width:7px;height:7px;flex:0 0 auto;border-radius:50%;background:var(--lane-color)}
.sheet-board-lane-count{color:var(--text-secondary);font-size:12px;font-variant-numeric:tabular-nums}
.sheet-board-lane-total{margin-left:auto;color:var(--text-secondary);font-size:11.5px;font-variant-numeric:tabular-nums;white-space:nowrap}
.sheet-board-lane-scroll{min-height:0;flex:1;overflow-y:auto;overscroll-behavior:contain;padding:0 0 4px}
.sheet-board-virtual-item{height:126px;box-sizing:border-box;padding-bottom:8px}
.sheet-board-lane-empty{margin:14px 3px 6px;color:var(--text-secondary);font-size:12px;text-align:center}
.sheet-board-lane-add{display:flex;width:100%;height:30px;align-items:center;gap:6px;margin-top:6px;border:0;border-radius:8px;padding:0 8px;color:var(--text-secondary);background:transparent;text-align:left;font-size:12.5px;cursor:pointer}
.sheet-board-lane-add:hover{color:var(--text-primary);background:var(--bg-surface-hover)}
@media(max-width:600px){.sheet-board-lane{flex:0 0 min(84vw,340px);scroll-snap-align:start}}
</style>
