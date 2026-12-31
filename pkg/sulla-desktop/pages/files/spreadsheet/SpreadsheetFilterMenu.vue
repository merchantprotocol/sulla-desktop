<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <section class="spreadsheet-filter-menu" role="dialog" :aria-label="`Filter ${ columnLabel }`" @keydown.esc="emit('close')">
    <header class="spreadsheet-filter-menu-heading">{{ columnLabel }}</header>
    <div class="spreadsheet-filter-menu-sorts">
      <button type="button" @click="emit('sort', 'ascending')">
        <span aria-hidden="true">↟</span>Sort A → Z
        <small v-if="numeric">Smallest first</small>
      </button>
      <button type="button" @click="emit('sort', 'descending')">
        <span aria-hidden="true">↡</span>Sort Z → A
        <small v-if="numeric">Largest first</small>
      </button>
    </div>
    <label class="spreadsheet-filter-search">
      <span aria-hidden="true">⌕</span>
      <input v-model="search" type="search" :aria-label="`Search ${ columnLabel } values`" :placeholder="`Search ${ columnLabel.toLocaleLowerCase('en-US') }`" />
    </label>
    <label class="spreadsheet-filter-select-all">
      <input type="checkbox" :checked="allSelected" :indeterminate="someSelected" @change="toggleAll" />
      <span>Select all</span>
      <small>{{ values.length }}</small>
    </label>
    <div class="spreadsheet-filter-values">
      <label v-for="item in filteredValues" :key="item.value" class="spreadsheet-filter-value">
        <input type="checkbox" :checked="selected.includes(item.value)" @change="toggleValue(item.value)" />
        <span :title="item.value">{{ item.value }}</span>
        <small>{{ item.count }}</small>
      </label>
      <p v-if="!filteredValues.length" class="spreadsheet-filter-empty">No matching values</p>
    </div>
    <footer class="spreadsheet-filter-menu-footer">
      <button type="button" @click="emit('clear')">Clear</button>
      <button type="button" class="primary" :disabled="!selected.length" @click="emit('apply', selected)">Apply</button>
    </footer>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';

import type { SpreadsheetFilterValue, SpreadsheetSortDirection } from './SpreadsheetSortFilterController';

const props = defineProps<{
  columnLabel:string;
  values:readonly SpreadsheetFilterValue[];
  selected:readonly string[];
  numeric:boolean;
}>();
const emit = defineEmits<{
  sort:[direction:SpreadsheetSortDirection];
  apply:[values:string[]];
  clear:[];
  close:[];
}>();
const search = ref('');
const selected = ref<string[]>([...props.selected]);
const filteredValues = computed(() => {
  const query = search.value.toLocaleLowerCase('en-US');

  return query ? props.values.filter(item => item.value.toLocaleLowerCase('en-US').includes(query)) : props.values;
});
const allSelected = computed(() => props.values.length > 0 && selected.value.length === props.values.length);
const someSelected = computed(() => selected.value.length > 0 && !allSelected.value);

watch(() => props.selected, values => { selected.value = [...values]; }, { immediate:true });

function toggleAll(event:Event):void {
  const checked = (event.currentTarget as HTMLInputElement).checked;

  selected.value = checked ? props.values.map(item => item.value) : [];
}

function toggleValue(value:string):void {
  selected.value = selected.value.includes(value)
    ? selected.value.filter(item => item !== value)
    : [...selected.value, value];
}
</script>

<style scoped>
.spreadsheet-filter-menu {
  position: absolute;
  z-index: 30;
  pointer-events: auto;
  top: 24px;
  display: flex;
  width: 280px;
  max-width: calc(100vw - 24px);
  max-height: min(430px, calc(100% - 32px));
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--border-default);
  border-radius: 9px;
  color: var(--text-primary);
  background: var(--bg-surface);
  box-shadow: var(--shadow-md, 0 10px 26px rgb(15 23 42 / 16%));
  font-size: 12px;
}

.spreadsheet-filter-menu-heading {
  overflow: hidden;
  border-bottom: 1px solid var(--border-default);
  padding: 10px 12px;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.spreadsheet-filter-menu-sorts {
  display: flex;
  flex-direction: column;
  border-bottom: 1px solid var(--border-default);
  padding: 4px;
}

.spreadsheet-filter-menu-sorts button,
.spreadsheet-filter-menu-footer button {
  display: flex;
  min-height: 30px;
  align-items: center;
  gap: 8px;
  border: 0;
  border-radius: 5px;
  padding: 5px 8px;
  color: var(--text-primary);
  background: transparent;
  text-align: left;
  font-size: 12px;
}

.spreadsheet-filter-menu-sorts button:hover,
.spreadsheet-filter-value:hover,
.spreadsheet-filter-select-all:hover,
.spreadsheet-filter-menu-footer button:not(.primary):hover {
  background: var(--bg-surface-hover);
}

.spreadsheet-filter-menu-sorts button span {
  width: 16px;
  color: var(--text-secondary);
}

.spreadsheet-filter-menu-sorts button small {
  margin-left: auto;
  color: var(--text-secondary);
  font-size: 10px;
}

.spreadsheet-filter-search {
  display: flex;
  min-height: 32px;
  align-items: center;
  gap: 7px;
  margin: 8px 9px 4px;
  border: 1px solid var(--border-default);
  border-radius: 5px;
  padding: 0 8px;
  color: var(--text-secondary);
}

.spreadsheet-filter-search input {
  width: 100%;
  min-width: 0;
  border: 0;
  outline: 0;
  color: var(--text-primary);
  background: transparent;
  font: inherit;
}

.spreadsheet-filter-select-all,
.spreadsheet-filter-value {
  display: flex;
  min-height: 30px;
  align-items: center;
  gap: 8px;
  padding: 5px 12px;
}

.spreadsheet-filter-select-all small,
.spreadsheet-filter-value small {
  margin-left: auto;
  color: var(--text-secondary);
  font-size: 10px;
  font-variant-numeric: tabular-nums;
}

.spreadsheet-filter-values {
  min-height: 28px;
  overflow: auto;
  padding: 2px 0;
}

.spreadsheet-filter-value span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.spreadsheet-filter-value input,
.spreadsheet-filter-select-all input {
  flex: none;
  accent-color: var(--accent-primary);
}

.spreadsheet-filter-empty {
  margin: 0;
  padding: 12px;
  color: var(--text-secondary);
}

.spreadsheet-filter-menu-footer {
  display: flex;
  justify-content: flex-end;
  gap: 6px;
  border-top: 1px solid var(--border-default);
  padding: 8px;
}

.spreadsheet-filter-menu-footer .primary {
  color: #fff;
  background: var(--accent-primary);
}

.spreadsheet-filter-menu-footer .primary:disabled {
  opacity: .5;
}
</style>
