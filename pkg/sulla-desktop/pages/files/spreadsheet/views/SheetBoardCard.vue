<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <article class="sheet-board-card" draggable="true" @dragstart="startDrag">
    <button type="button" class="sheet-board-card-open" :aria-label="`Open ${title}`" @click="emit('open', row.rowId)">
      <span class="sheet-board-card-number">{{ row.rowIndex + 1 }}</span>
      <strong>{{ title }}</strong>
      <span v-for="column in detailColumns" :key="column.id" class="sheet-board-card-field">
        <span class="sheet-board-card-field-name">{{ column.name }}</span>
        <SheetDatabaseCellView :column="column" :value="row.values[column.id]" />
      </span>
    </button>
    <label class="sheet-board-card-move">
      <span class="sheet-board-card-sr-only">Move to…</span>
      <select aria-label="Move to…" :value="currentOptionId" @click.stop @change="moveFromMenu">
        <option value="">Move to…</option>
        <option v-for="option in statusOptions" :key="option.id" :value="option.id">{{ option.label }}</option>
      </select>
    </label>
  </article>
</template>

<script setup lang="ts">
import { computed } from 'vue';

import SheetDatabaseCellView from '../database/SheetDatabaseCellView.vue';

import type { SheetDbColumn, SheetDbRow, SheetDbStatusOption } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

const props = defineProps<{
  row:SheetDbRow;
  columns:readonly SheetDbColumn[];
  statusColumnId:string;
  statusOptions:readonly SheetDbStatusOption[];
  hiddenColumnIds:readonly string[];
}>();
const emit = defineEmits<{
  open:[rowId:string];
  move:[rowId:string, option:SheetDbStatusOption];
}>();
const hidden = computed(() => new Set(props.hiddenColumnIds));
const primaryColumn = computed(() => props.columns.find(column => column.primary) ?? props.columns[0]);
const detailColumns = computed(() => props.columns
  .filter(column => column.id !== primaryColumn.value?.id && !hidden.value.has(column.id))
  .slice(0, 5));
const title = computed(() => {
  const column = primaryColumn.value;
  const value = column ? props.row.values[column.id] : undefined;
  if (value?.type === 'text' || value?.type === 'person' || value?.type === 'url' || value?.type === 'contact') return value.text || `Row ${props.row.rowIndex + 1}`;
  if (value?.type === 'status') return value.label;
  if (value?.type === 'number' || value?.type === 'currency') return String(value.value);
  return `Row ${props.row.rowIndex + 1}`;
});
const currentOptionId = computed(() => {
  const value = props.row.values[props.statusColumnId];
  return value?.type === 'status' ? value.optionId : '';
});

function startDrag(event:DragEvent):void {
  if (!event.dataTransfer) return;
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', props.row.rowId);
}

function moveFromMenu(event:Event):void {
  const optionId = (event.target as HTMLSelectElement).value;
  const option = props.statusOptions.find(candidate => candidate.id === optionId);
  if (option) emit('move', props.row.rowId, option);
}
</script>

<style scoped>
.sheet-board-card{display:flex;height:236px;box-sizing:border-box;flex-direction:column;overflow:hidden;border:1px solid var(--border-default);border-radius:9px;background:var(--bg-surface);box-shadow:0 2px 5px rgb(20 31 45 / 5%)}
.sheet-board-card:hover{border-color:var(--border-focus);box-shadow:0 4px 12px rgb(20 31 45 / 9%)}
.sheet-board-card-open{display:flex;min-width:0;min-height:0;flex:1;flex-direction:column;align-items:stretch;gap:5px;overflow:hidden;border:0;padding:9px 10px 2px;color:var(--text-primary);background:transparent;text-align:left;cursor:pointer}
.sheet-board-card-open strong{display:-webkit-box;flex:0 0 auto;overflow:hidden;font-size:13px;font-weight:600;line-height:1.35;text-overflow:ellipsis;-webkit-box-orient:vertical;-webkit-line-clamp:2}
.sheet-board-card-number{color:var(--text-secondary);font-size:10px;font-variant-numeric:tabular-nums}
.sheet-board-card-field{display:flex;min-width:0;flex:0 0 auto;align-items:center;justify-content:space-between;gap:7px;color:var(--text-secondary);font-size:11px;line-height:1.35}
.sheet-board-card-field-name{flex:0 0 auto;max-width:44%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sheet-board-card-field :deep(.database-person-chip),.sheet-board-card-field :deep(.database-status-pill),.sheet-board-card-field :deep(.database-link-chips),.sheet-board-card-field :deep(.database-file-chips),.sheet-board-card-field :deep(.database-cell-text){min-width:0;max-width:58%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10px}
.sheet-board-card-move{display:flex;flex:0 0 auto;justify-content:flex-end;padding:0 7px 6px}
.sheet-board-card-move select{max-width:95px;border:1px solid var(--border-default);border-radius:999px;padding:3px 6px;color:var(--text-secondary);background:var(--bg-surface);font-size:10px}
.sheet-board-card-sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap}
</style>
