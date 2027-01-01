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
          @open="emit('open', $event)"
          @move="forwardMove"
        />
      </div>
      <div :style="{ height:`${visible.after}px` }" aria-hidden="true" />
      <p v-if="rows.length === 0" class="sheet-board-lane-empty">Nothing here for this view</p>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';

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
}>();
const emit = defineEmits<{
  open:[rowId:string];
  move:[rowId:string, option:SheetDbStatusOption];
}>();
const virtualizer = new SheetBoardVirtualizer();
const scrollRoot = ref<HTMLElement | null>(null);
const scrollTop = ref(0);
const viewportHeight = ref(620);
let resizeObserver:ResizeObserver | undefined;
const visible = computed(() => virtualizer.window(scrollTop.value, viewportHeight.value, props.rows.length));
const visibleRows = computed(() => props.rows.slice(visible.value.start, visible.value.end));
const statusStyle = computed(() => ({ '--lane-color':props.option.color || 'var(--accent-primary)' }));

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

onMounted(() => {
  refreshWindow();
  if (scrollRoot.value) {
    resizeObserver = new ResizeObserver(() => refreshWindow());
    resizeObserver.observe(scrollRoot.value);
  }
});
onBeforeUnmount(() => resizeObserver?.disconnect());
watch(() => props.rows.length, () => {
  if (scrollRoot.value) scrollRoot.value.scrollTop = 0;
  refreshWindow();
});
</script>

<style scoped>
.sheet-board-lane{display:flex;flex:0 0 206px;min-width:0;height:100%;flex-direction:column;border:1px solid var(--border-default);border-radius:10px;background:color-mix(in srgb,var(--bg-surface-hover) 52%,var(--bg-surface))}
.sheet-board-lane-header{display:flex;flex:0 0 auto;align-items:center;gap:9px;padding:10px 11px}
.sheet-board-status-pill{display:inline-flex;max-width:calc(100% - 45px);align-items:center;gap:6px;overflow:hidden;border-radius:999px;padding:4px 9px;color:var(--text-primary);background:color-mix(in srgb,var(--lane-color) 14%,var(--bg-surface));font-size:12px;font-weight:600;text-overflow:ellipsis;white-space:nowrap}
.sheet-board-status-pill span{width:7px;height:7px;flex:0 0 auto;border-radius:50%;background:var(--lane-color)}
.sheet-board-lane-count{color:var(--text-secondary);font-size:11px;font-variant-numeric:tabular-nums}
.sheet-board-lane-scroll{min-height:0;flex:1;overflow-y:auto;overscroll-behavior:contain;padding:2px 8px 8px}
.sheet-board-virtual-item{height:244px;box-sizing:border-box;padding-bottom:8px}
.sheet-board-lane-empty{margin:20px 4px;color:var(--text-secondary);font-size:12px;text-align:center}
@media(max-width:600px){.sheet-board-lane{flex-basis:min(84vw,340px);scroll-snap-align:start}}
</style>
