<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <span class="database-cell-view" :style="presenter.cellStyle(cellStyle)">
    <span v-if="value?.type === 'invalid'" class="database-invalid" :title="value.reason" role="status">
      <span aria-hidden="true">⚠</span> {{ presenter.text(value, column, undefined, cellStyle) }}
    </span>
    <span v-else-if="value?.type === 'status'" class="database-status-pill" :style="statusStyle(value.optionId)">
      <span class="database-status-dot" />{{ value.label }}
    </span>
    <span v-else-if="value?.type === 'person'" class="database-person-chip">
      <span class="database-avatar">{{ presenter.initials(value.text) }}</span>
      <span>{{ presenter.firstName(value) }}</span>
      <small v-if="presenter.isAgent(value)">Agent</small>
    </span>
    <span v-else-if="value?.type === 'link'" class="database-link-chips">
      <template v-for="(label, index) in value.labels" :key="value.rowIds[index] || label">
        <span v-if="label.toLocaleLowerCase('en-US') === 'missing'" class="database-link-chip database-link-missing" role="status">⚠ missing</span>
        <button v-else type="button" class="database-link-chip" @click.stop="emit('open-row', column.options.linkTargetSheetId || '', value.rowIds[index] || '')">↗ {{ label }}</button>
      </template>
    </span>
    <span v-else-if="value?.type === 'files' && value.paths.length" class="database-file-count" :title="value.paths.join(', ')">
      <SheetDatabaseTypeIcon type="files" :size="14" />{{ value.paths.length }}
    </span>
    <span v-else-if="primaryText" class="database-primary-text">
      <span v-if="primaryText.id" class="database-primary-id">{{ primaryText.id }}</span><span>{{ primaryText.title }}</span>
    </span>
    <span v-else-if="value?.type === 'date'" class="database-date" :class="{ 'database-date-overdue':presenter.isOverdue(value, row, columns) }">
      {{ presenter.text(value, column, undefined, cellStyle) }}
    </span>
    <a v-else-if="presenter.href(value, column)" class="database-cell-link" :href="presenter.href(value, column)" target="_blank" rel="noopener noreferrer" @click.stop="emit('select-cell')">
      {{ presenter.text(value, column, undefined, cellStyle) }}
    </a>
    <button v-else-if="value?.type === 'checkbox'" class="database-checkbox-view" type="button" :aria-label="value.checked ? 'Checked; toggle' : 'Unchecked; toggle'" :aria-pressed="value.checked" @click.stop="emit('toggle-checkbox', !value.checked)">
      <span :class="{ checked:value.checked }">{{ value.checked ? '✓' : '' }}</span>
    </button>
    <span v-else class="database-cell-text">{{ presenter.text(value, column, undefined, cellStyle) }}</span>
  </span>
</template>

<script setup lang="ts">
import { computed } from 'vue';

import { SheetDatabaseCellPresenter } from './SheetDatabaseCellPresenter';
import { SheetDatabaseStatusColorResolver } from '../chrome/SheetDatabaseStatusColorResolver';
import SheetDatabaseTypeIcon from './SheetDatabaseTypeIcon.vue';
import type { SpreadsheetCellStyle } from '@pkg/shared/spreadsheet/SpreadsheetContracts';
import type { SheetDbCellValue, SheetDbColumn, SheetDbRow } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

const props = defineProps<{
  value?:SheetDbCellValue;
  column:SheetDbColumn;
  row?:SheetDbRow;
  columns?:readonly SheetDbColumn[];
  cellStyle?:SpreadsheetCellStyle;
}>();
const emit = defineEmits<{
  'open-row':[sheetId:string, rowId:string];
  'select-cell':[];
  'toggle-checkbox':[checked:boolean];
}>();
const presenter = new SheetDatabaseCellPresenter();
const colors = new SheetDatabaseStatusColorResolver();
const columns = computed(() => props.columns ?? []);
const primaryText = computed(() => presenter.primaryText(props.value, props.column, props.row, columns.value));

function statusStyle(optionId:string):Record<string, string> {
  const color = props.column.options.statusOptions?.find(option => option.id === optionId)?.color;
  return { '--database-status-color':colors.resolve(color) };
}
</script>

<style scoped>
.database-cell-view{display:block;min-width:0;max-width:100%;overflow:hidden}.database-status-pill,.database-person-chip,.database-link-chip,.database-file-chip{display:inline-flex;align-items:center;gap:6px;max-width:100%;border-radius:999px;padding:3px 9px;font-size:12px;line-height:1.35;white-space:nowrap}.database-status-pill{color:var(--text-primary);background:color-mix(in srgb,var(--database-status-color) 13%,var(--bg-surface));font-weight:600}.database-status-dot{width:7px;height:7px;border-radius:50%;background:var(--database-status-color)}.database-person-chip{gap:6px;border:0;background:transparent;padding:0}.database-avatar{display:inline-grid;width:20px;height:20px;place-items:center;border-radius:50%;color:var(--text-primary);background:var(--bg-surface-hover);font-size:9px;font-weight:700}.database-person-chip small{border-radius:999px;padding:2px 5px;color:var(--accent-primary);background:color-mix(in srgb,var(--accent-primary) 10%,var(--bg-surface));font-size:10px}.database-link-chips,.database-file-chips{display:flex;flex-wrap:wrap;gap:4px}.database-link-chip{border:1px solid var(--border-default);color:var(--text-primary);background:var(--bg-surface);cursor:pointer}.database-link-missing{color:var(--text-secondary);border-style:dashed;cursor:default}.database-link-chip:hover{border-color:var(--border-focus);background:var(--bg-surface-hover)}.database-file-chip{border:1px solid var(--border-default);color:var(--text-secondary);background:var(--bg-surface-hover)}.database-file-count{display:inline-flex;align-items:center;gap:5px;color:var(--text-secondary);font-size:12px;font-variant-numeric:tabular-nums}.database-primary-text{display:inline-flex;min-width:0;align-items:baseline;gap:7px;overflow:hidden;white-space:inherit}.database-primary-id{flex:0 0 auto;color:var(--text-secondary);font-family:var(--font-mono,ui-monospace,SFMono-Regular,monospace);font-size:11px}.database-primary-text>span:last-child{overflow:hidden;text-overflow:ellipsis}.database-date-overdue{color:var(--status-error,#dc2626);font-weight:600}.database-cell-link{color:var(--accent-primary);text-decoration:underline;text-underline-offset:2px}.database-checkbox-view{display:inline-grid;width:20px;height:20px;place-items:center;border:0;border-radius:5px;padding:0;background:transparent;cursor:pointer}.database-checkbox-view span{display:inline-grid;width:18px;height:18px;place-items:center;border:1px solid var(--border-default);border-radius:5px;color:var(--text-on-accent,white);font-size:12px}.database-checkbox-view .checked{border-color:var(--accent-primary);background:var(--accent-primary)}.database-checkbox-view:hover span{border-color:var(--border-focus)}.database-invalid{color:var(--status-error);font-size:12px}.database-cell-text{display:block;min-height:1.25em;overflow:hidden;text-overflow:ellipsis;white-space:inherit}
</style>
