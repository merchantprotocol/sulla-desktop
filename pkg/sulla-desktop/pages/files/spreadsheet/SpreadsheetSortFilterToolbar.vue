<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div class="spreadsheet-sort-filter-toolbar" role="toolbar" aria-label="Sort and filter">
    <div class="spreadsheet-sort-menu-anchor">
      <button type="button" class="spreadsheet-sort-filter-button" aria-label="Sort" :aria-expanded="sortMenuOpen" :disabled="disabled" @click="toggleSortMenu">
        <span class="spreadsheet-toolbar-icon" aria-hidden="true">↕</span><span class="spreadsheet-toolbar-label">Sort</span><span class="spreadsheet-sort-caret" aria-hidden="true">▾</span>
      </button>
      <div v-if="sortMenuOpen" class="spreadsheet-sort-menu" role="menu" aria-label="Sort selected column" @keydown.esc="sortMenuOpen = false">
        <strong>Sort by {{ state.selectedColumnLabel }}</strong>
        <button type="button" role="menuitem" @click="sort('ascending')">A → Z <small v-if="state.selectedColumnNumeric">Smallest first</small></button>
        <button type="button" role="menuitem" @click="sort('descending')">Z → A <small v-if="state.selectedColumnNumeric">Largest first</small></button>
      </div>
    </div>
    <button type="button" class="spreadsheet-sort-filter-button" aria-label="Filter" :aria-pressed="state.enabled" :disabled="disabled" @click="emit('toggle-filter')">
      <span class="spreadsheet-toolbar-icon" aria-hidden="true">⏷</span><span class="spreadsheet-toolbar-label">Filter</span>
    </button>
    <span v-if="state.active" class="spreadsheet-filter-count" role="status">
      Showing {{ state.visibleRows }} of {{ state.totalRows }} rows
    </span>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue';

import type { SpreadsheetSortDirection, SpreadsheetSortFilterSnapshot } from './SpreadsheetSortFilterController';

defineProps<{ state:SpreadsheetSortFilterSnapshot; disabled:boolean }>();
const emit = defineEmits<{
  sort:[direction:SpreadsheetSortDirection];
  'toggle-filter':[];
  refresh:[];
}>();
const sortMenuOpen = ref(false);

function toggleSortMenu():void {
  if (!sortMenuOpen.value) emit('refresh');
  sortMenuOpen.value = !sortMenuOpen.value;
}

function sort(direction:SpreadsheetSortDirection):void {
  sortMenuOpen.value = false;
  emit('sort', direction);
}
</script>

<style scoped>
.spreadsheet-sort-filter-toolbar {
  position: relative;
  z-index: 20;
  display: flex;
  min-height: 36px;
  flex: 0 0 auto;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  overflow: visible;
  border-bottom: 1px solid var(--border-default);
  padding: 4px 10px;
  white-space: nowrap;
}

.spreadsheet-sort-menu-anchor {
  position: relative;
}

.spreadsheet-sort-filter-button {
  display: inline-flex;
  min-height: 27px;
  align-items: center;
  gap: 6px;
  border: 1px solid var(--border-default);
  border-radius: 6px;
  padding: 4px 9px;
  color: var(--text-primary);
  background: var(--bg-surface);
  font-size: 12px;
}

.spreadsheet-sort-filter-button:hover,
.spreadsheet-sort-filter-button[aria-pressed="true"] {
  border-color: var(--border-focus);
  background: var(--bg-surface-hover);
}

.spreadsheet-sort-filter-button:disabled {
  cursor: not-allowed;
  opacity: .55;
}

.spreadsheet-toolbar-icon {
  color: var(--text-secondary);
  font-size: 15px;
  line-height: 1;
}

.spreadsheet-sort-caret {
  color: var(--text-secondary);
  font-size: 10px;
}

.spreadsheet-filter-count {
  padding-left: 4px;
  color: var(--text-secondary);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.spreadsheet-sort-menu {
  position: absolute;
  z-index: 10;
  top: calc(100% + 5px);
  left: 0;
  display: flex;
  width: 230px;
  flex-direction: column;
  border: 1px solid var(--border-default);
  border-radius: 8px;
  padding: 6px;
  color: var(--text-primary);
  background: var(--bg-surface);
  box-shadow: var(--shadow-md, 0 8px 24px rgb(15 23 42 / 15%));
  font-size: 12px;
}

.spreadsheet-sort-menu strong {
  overflow: hidden;
  padding: 6px 8px 8px;
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.spreadsheet-sort-menu button {
  display: flex;
  min-height: 31px;
  align-items: center;
  border: 0;
  border-radius: 5px;
  padding: 5px 8px;
  color: var(--text-primary);
  background: transparent;
  text-align: left;
  font-size: 12px;
}

.spreadsheet-sort-menu button:hover {
  background: var(--bg-surface-hover);
}

.spreadsheet-sort-menu small {
  margin-left: auto;
  color: var(--text-secondary);
  font-size: 10px;
}

@media (max-width: 560px) {
  .spreadsheet-sort-filter-toolbar {
    min-height: 34px;
    gap: 4px;
    padding-right: 6px;
    padding-left: 6px;
  }

  .spreadsheet-sort-filter-button {
    min-height: 26px;
    gap: 4px;
    padding: 4px 7px;
  }

  .spreadsheet-toolbar-label {
    display: none;
  }

  .spreadsheet-filter-count {
    font-size: 10px;
  }
}
</style>
