<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <span v-if="value?.type === 'invalid'" class="database-invalid" :title="value.reason" role="status">
    <span aria-hidden="true">⚠</span> {{ presenter.text(value, column) }}
  </span>
  <span v-else-if="value?.type === 'status'" class="database-status-pill" :style="statusStyle(value.optionId)">
    <span class="database-status-dot" />{{ value.label }}
  </span>
  <span v-else-if="value?.type === 'person'" class="database-person-chip">
    <span class="database-avatar">{{ presenter.initials(value.text) }}</span>
    <span>{{ value.text.replace(/^agent:/i, '') }}</span>
    <small v-if="presenter.isAgent(value)">Agent</small>
  </span>
  <span v-else-if="value?.type === 'link'" class="database-link-chips">
    <template
      v-for="(label, index) in value.labels"
      :key="value.rowIds[index] || label"
    >
      <span v-if="label.toLocaleLowerCase('en-US') === 'missing'" class="database-link-chip database-link-missing" role="status">⚠ missing</span>
      <button v-else type="button" class="database-link-chip" @click.stop="emit('open-row', column.options.linkTargetSheetId || '', value.rowIds[index] || '')">↗ {{ label }}</button>
    </template>
  </span>
  <span v-else-if="value?.type === 'files'" class="database-file-chips">
    <span v-for="path in value.paths" :key="path" class="database-file-chip" :title="path">▧ {{ path.split('/').at(-1) || path }}</span>
  </span>
  <a v-else-if="presenter.href(value, column)" class="database-cell-link" :href="presenter.href(value, column)" target="_blank" rel="noopener noreferrer" @click.stop>
    {{ presenter.text(value, column) }}
  </a>
  <span v-else-if="value?.type === 'checkbox'" class="database-checkbox-view" :aria-label="value.checked ? 'Checked' : 'Unchecked'">
    <span :class="{ checked:value.checked }">{{ value.checked ? '✓' : '' }}</span>
  </span>
  <span v-else class="database-cell-text">{{ presenter.text(value, column) || '—' }}</span>
</template>

<script setup lang="ts">
import { SheetDatabaseCellPresenter } from './SheetDatabaseCellPresenter';
import type { SheetDbCellValue, SheetDbColumn } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

const props = defineProps<{ value?:SheetDbCellValue; column:SheetDbColumn }>();
const emit = defineEmits<{ 'open-row':[sheetId:string, rowId:string] }>();
const presenter = new SheetDatabaseCellPresenter();

function statusStyle(optionId:string):Record<string, string> {
  const color = props.column.options.statusOptions?.find(option => option.id === optionId)?.color || 'var(--accent-primary)';
  return { '--database-status-color':color };
}
</script>

<style scoped>
.database-status-pill,.database-person-chip,.database-link-chip,.database-file-chip{display:inline-flex;align-items:center;gap:6px;max-width:100%;border-radius:999px;padding:3px 9px;font-size:12px;line-height:1.35;white-space:nowrap}
.database-status-pill{color:var(--text-primary);background:color-mix(in srgb,var(--database-status-color) 13%,var(--bg-surface));font-weight:600}
.database-status-dot{width:7px;height:7px;border-radius:50%;background:var(--database-status-color)}
.database-person-chip{border:1px solid var(--border-default);background:var(--bg-surface)}
.database-avatar{display:inline-grid;width:20px;height:20px;place-items:center;border-radius:50%;color:var(--text-primary);background:var(--bg-surface-hover);font-size:9px;font-weight:700}
.database-person-chip small{border-radius:999px;padding:2px 5px;color:var(--accent-primary);background:color-mix(in srgb,var(--accent-primary) 10%,var(--bg-surface));font-size:10px}
.database-link-chips,.database-file-chips{display:flex;flex-wrap:wrap;gap:4px}
.database-link-chip{border:1px solid var(--border-default);color:var(--text-primary);background:var(--bg-surface);cursor:pointer}
.database-link-missing{color:var(--text-secondary);border-style:dashed;cursor:default}
.database-link-chip:hover{border-color:var(--border-focus);background:var(--bg-surface-hover)}
.database-file-chip{border:1px solid var(--border-default);color:var(--text-secondary);background:var(--bg-surface-hover)}
.database-cell-link{color:var(--accent-primary);text-decoration:underline;text-underline-offset:2px}
.database-checkbox-view span{display:inline-grid;width:18px;height:18px;place-items:center;border:1px solid var(--border-default);border-radius:5px;color:var(--text-on-accent,white);font-size:12px}
.database-checkbox-view .checked{border-color:var(--accent-primary);background:var(--accent-primary)}
.database-invalid{color:var(--status-error);font-size:12px}
.database-cell-text{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
</style>
