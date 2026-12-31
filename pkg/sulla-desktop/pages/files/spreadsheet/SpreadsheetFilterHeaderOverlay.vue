<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div v-if="enabled" class="spreadsheet-filter-headers" :style="{ top:`${ headerTop ?? 0 }px` }" aria-label="Column filters">
    <div class="spreadsheet-filter-header-viewport">
      <div class="spreadsheet-filter-header-track" :style="{ transform:`translateX(-${ scrollLeft }px)` }">
        <div v-for="column in columns" :key="column.index" class="spreadsheet-filter-header-cell" :style="{ width:`${ column.width }px` }">
          <button
            type="button"
            class="spreadsheet-filter-header-button"
            :class="{ active:column.filtered }"
            :aria-label="`Filter ${ column.label }`"
            :aria-expanded="menuColumn === column.index"
            @click.stop="toggleMenu(column.index)"
          >
            <svg aria-hidden="true" viewBox="0 0 16 16"><path d="M2.4 3.2h11.2L9.1 8.1v3.7l-2.2 1V8.1L2.4 3.2Z" /></svg>
          </button>
        </div>
      </div>
    </div>
    <SpreadsheetFilterMenu
      v-if="menuColumn !== null"
      :column-label="columnLabel"
      :values="values"
      :selected="selected"
      :numeric="controller.isNumericColumn(menuColumn)"
      :style="{ left:`${ menuLeft }px` }"
      @sort="sort"
      @apply="apply"
      @clear="clear"
      @close="menuColumn = null"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';

import type { SpreadsheetEditorController } from './SpreadsheetEditorController';
import SpreadsheetFilterMenu from './SpreadsheetFilterMenu.vue';

import type { SpreadsheetFilterColumnSnapshot, SpreadsheetSortDirection } from './SpreadsheetSortFilterController';

const props = defineProps<{
  enabled:boolean;
  columns:readonly SpreadsheetFilterColumnSnapshot[];
  controller:SpreadsheetEditorController;
  gridWidth:number;
  scrollLeft:number;
  headerTop?:number;
}>();
const emit = defineEmits<{
  sort:[column:number, direction:SpreadsheetSortDirection];
  apply:[column:number, values:string[]];
  clear:[column:number];
}>();
const menuColumn = ref<number | null>(null);
const columnLabel = computed(() => props.columns.find(item => item.index === menuColumn.value)?.label ?? 'Column');
const values = computed(() => menuColumn.value === null ? [] : props.controller.filterValues(menuColumn.value));
const selected = computed(() => menuColumn.value === null ? [] : props.controller.filterSelection(menuColumn.value));
const menuLeft = computed(() => {
  const column = menuColumn.value;

  if (column === null) return 8;
  const left = 46 + props.columns.filter(item => item.index < column).reduce((width, item) => width + item.width, 0) - props.scrollLeft;
  const maxLeft = Math.max(8, props.gridWidth - 288);

  return Math.min(maxLeft, Math.max(8, left));
});

watch(() => props.enabled, enabled => {
  if (!enabled) menuColumn.value = null;
});

function toggleMenu(column:number):void {
  menuColumn.value = menuColumn.value === column ? null : column;
}

function sort(direction:SpreadsheetSortDirection):void {
  if (menuColumn.value === null) return;
  const column = menuColumn.value;

  menuColumn.value = null;
  emit('sort', column, direction);
}

function apply(values:string[]):void {
  if (menuColumn.value === null) return;
  const column = menuColumn.value;

  menuColumn.value = null;
  emit('apply', column, values);
}

function clear():void {
  if (menuColumn.value === null) return;
  const column = menuColumn.value;

  menuColumn.value = null;
  emit('clear', column);
}
</script>

<style scoped>
.spreadsheet-filter-headers {
  position: absolute;
  z-index: 20;
  right: 0;
  bottom: 0;
  left: 0;
  overflow: visible;
  pointer-events: none;
}

.spreadsheet-filter-header-viewport {
  position: absolute;
  top: 0;
  right: 0;
  left: 46px;
  height: 20px;
  overflow: hidden;
  pointer-events: none;
}

.spreadsheet-filter-header-track {
  display: flex;
  width: max-content;
  height: 20px;
}

.spreadsheet-filter-header-cell {
  display: flex;
  height: 20px;
  flex: 0 0 auto;
  align-items: center;
  justify-content: flex-end;
  box-sizing: border-box;
  padding-right: 2px;
}

.spreadsheet-filter-header-button {
  display: grid;
  width: 18px;
  height: 18px;
  flex: none;
  place-items: center;
  border: 0;
  border-radius: 4px;
  padding: 2px;
  color: var(--text-secondary);
  background: transparent;
  pointer-events: auto;
}

.spreadsheet-filter-header-button:hover,
.spreadsheet-filter-header-button.active {
  color: #fff;
  background: var(--accent-primary);
}

.spreadsheet-filter-header-button svg {
  width: 12px;
  height: 12px;
  fill: currentColor;
}
</style>
