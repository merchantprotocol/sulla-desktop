<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div ref="editorRoot" class="database-cell-editor" @keydown.esc.stop.prevent="cancel" @focusout="onFocusout">
    <template v-if="column.type === 'text' || column.type === 'person' || column.type === 'url' || column.type === 'contact'">
      <input v-model="textDraft" :type="column.type === 'url' ? 'url' : 'text'" :aria-label="column.name" @change="commitDraft" @keydown.enter.prevent="commitDraft" />
      <label v-if="column.type === 'person'" class="database-agent-toggle"><input v-model="agentAssignee" type="checkbox" @change="commitDraft" /> Agent</label>
    </template>
    <input v-else-if="column.type === 'number' || column.type === 'currency'" v-model="textDraft" type="number" step="any" :aria-label="column.name" @change="commitDraft" @keydown.enter.prevent="commitDraft" />
    <input v-else-if="column.type === 'date'" v-model="textDraft" :type="column.options.withTime ? 'datetime-local' : 'date'" :aria-label="column.name" @change="commitDraft" />
    <select v-else-if="column.type === 'status'" :value="statusId" :aria-label="column.name" @change="commitStatus">
      <option value="">Choose status…</option>
      <option v-for="option in column.options.statusOptions || []" :key="option.id" :value="option.id">{{ option.label }}</option>
    </select>
    <label v-else-if="column.type === 'checkbox'" class="database-editor-checkbox">
      <input :checked="checked" type="checkbox" @change="commitCheckbox" /> {{ checked ? 'Checked' : 'Unchecked' }}
    </label>
    <select
      v-else-if="column.type === 'link' && column.options.allowMultiple"
      v-model="selectedLinkIds"
      multiple
      :aria-label="column.name"
      @change="commitLinks"
    >
      <option v-for="row in targetRows" :key="row.rowId" :value="row.rowId">{{ targetLabel(row.rowId) }}</option>
    </select>
    <select v-else-if="column.type === 'link'" v-model="singleLinkId" :aria-label="column.name" @change="commitLinks">
      <option value="">No linked row</option>
      <option v-for="row in targetRows" :key="row.rowId" :value="row.rowId">{{ targetLabel(row.rowId) }}</option>
    </select>
    <textarea v-else-if="column.type === 'files'" v-model="textDraft" :aria-label="column.name" placeholder="One Sulla Files path per line" @change="commitDraft" />
    <output v-else-if="column.type === 'rollup'" class="database-rollup-value">{{ presenter.text(value, column, database) || 'Calculated from linked rows' }}</output>
    <span v-else class="database-invalid-editor" role="status">Invalid value: {{ presenter.text(value, column) }}</span>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';

import { SheetDatabaseCellPresenter } from './SheetDatabaseCellPresenter';
import type { SheetDatabase, SheetDbCellValue, SheetDbColumn } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

const props = defineProps<{ column:SheetDbColumn; value?:SheetDbCellValue; database:SheetDatabase }>();
const emit = defineEmits<{ commit:[value:SheetDbCellValue]; cancel:[] }>();
const presenter = new SheetDatabaseCellPresenter();
const editorRoot = ref<HTMLElement>();
const textDraft = ref('');
const initialDraft = ref('');
const selectedLinkIds = ref<string[]>([]);
const singleLinkId = ref('');
const agentAssignee = ref(false);
let cancelled = false;
let committedDraft = '';
const value = computed(() => props.value);
const statusId = computed(() => value.value?.type === 'status' ? value.value.optionId : '');
const checked = computed(() => value.value?.type === 'checkbox' && value.value.checked);
const targetRows = computed(() => {
  const targetSheetId = props.column.options.linkTargetSheetId;
  return targetSheetId ? props.database.listRows(targetSheetId) : [];
});

onMounted(() => {
  document.addEventListener('pointerdown', onOutsidePointerDown, true);
  // Focus the editor's first control so typing, Enter and Escape work right after the cell is clicked.
  editorRoot.value?.querySelector<HTMLElement>('input, select, textarea')?.focus({ preventScroll:true });
});
onBeforeUnmount(() => document.removeEventListener('pointerdown', onOutsidePointerDown, true));

watch(() => [props.value, props.column.id], () => {
  cancelled = false;
  committedDraft = '';
  const current = props.value;
  textDraft.value = current?.type === 'invalid' ? presenter.text(current, props.column)
    : current?.type === 'text' || current?.type === 'url' || current?.type === 'contact' || current?.type === 'person' ? current.text
      : current?.type === 'number' || current?.type === 'currency' ? String(current.value)
        : current?.type === 'date' ? props.column.options.withTime ? localDateTimeInput(current.iso) : current.iso.slice(0, 10)
          : current?.type === 'files' ? current.paths.join('\n') : '';
  selectedLinkIds.value = current?.type === 'link' ? [...current.rowIds] : [];
  singleLinkId.value = current?.type === 'link' ? current.rowIds[0] ?? '' : '';
  agentAssignee.value = presenter.isAgent(current);
  initialDraft.value = draftFingerprint();
}, { immediate:true });

function commitDraft():void {
  if (cancelled) return;
  if (draftFingerprint() === initialDraft.value) { cancel(); return; }
  const nextValue = draftValue();
  if (!nextValue) return;
  if (sameValue(nextValue, props.value)) { cancel(); return; }
  // change and focusout can both fire for one edit; save each draft once.
  const fingerprint = draftFingerprint();
  if (fingerprint === committedDraft) return;
  committedDraft = fingerprint;
  emit('commit', nextValue);
}

function draftFingerprint():string {
  return JSON.stringify({ text:textDraft.value, selectedLinkIds:selectedLinkIds.value, singleLinkId:singleLinkId.value, agent:agentAssignee.value });
}

function draftValue():SheetDbCellValue | undefined {
  if (props.column.type === 'text' || props.column.type === 'person' || props.column.type === 'url' || props.column.type === 'contact') {
    if (!textDraft.value.trim()) return { type:'empty' };
    if (props.column.type === 'person') return { type:'person', text:`${agentAssignee.value ? 'agent:' : ''}${textDraft.value.replace(/^agent:/i, '')}` };
    if (props.column.type === 'url') return { type:'url', text:textDraft.value };
    if (props.column.type === 'contact') return { type:'contact', text:textDraft.value };
    return { type:'text', text:textDraft.value };
  }
  if (props.column.type === 'number' || props.column.type === 'currency') {
    const input = String(textDraft.value);
    if (!input.trim()) return { type:'empty' };
    const number = Number(input);
    if (!Number.isFinite(number)) return undefined;
    return props.column.type === 'currency' ? { type:'currency', value:number } : { type:'number', value:number };
  }
  if (props.column.type === 'date') {
    const input = String(textDraft.value);
    if (!input) return { type:'empty' };
    if (!props.column.options.withTime) return /^\d{4}-\d{2}-\d{2}$/.test(input) ? { type:'date', iso:input } : undefined;
    const parsed = new Date(input);
    return Number.isNaN(parsed.getTime()) ? undefined : { type:'date', iso:parsed.toISOString() };
  }
  if (props.column.type === 'status') {
    const option = props.column.options.statusOptions?.find(candidate => candidate.id === statusId.value);
    return option ? { type:'status', optionId:option.id, label:option.label } : { type:'empty' };
  }
  if (props.column.type === 'checkbox') return { type:'checkbox', checked:checked.value };
  if (props.column.type === 'link') {
    const rowIds = props.column.options.allowMultiple ? selectedLinkIds.value : singleLinkId.value ? [singleLinkId.value] : [];
    return { type:'link', rowIds:[...rowIds], labels:rowIds.map(rowId => targetLabel(rowId)) };
  }
  if (props.column.type === 'files') return { type:'files', paths:textDraft.value.split(/\r?\n/).map(path => path.trim()).filter(Boolean) };
  return undefined;
}

function sameValue(left:SheetDbCellValue, right:SheetDbCellValue | undefined):boolean {
  const existing = right ?? { type:'empty' as const };
  if (existing.type === 'empty') {
    return left.type === 'empty'
      || left.type === 'checkbox' && !left.checked
      || left.type === 'link' && left.rowIds.length === 0
      || left.type === 'files' && left.paths.length === 0;
  }
  if (left.type === 'empty') return existing.type === 'empty';
  if (left.type === 'link' && existing.type === 'link') return JSON.stringify(left.rowIds) === JSON.stringify(existing.rowIds);
  return JSON.stringify(left) === JSON.stringify(existing);
}

function cancel():void {
  cancelled = true;
  emit('cancel');
}

function onOutsidePointerDown(event:PointerEvent):void {
  const root = editorRoot.value;
  const target = event.target;
  if (root && target instanceof Node && !root.contains(target)) commitDraft();
}

function onFocusout(event:FocusEvent):void {
  const root = editorRoot.value;
  const target = event.relatedTarget;
  if (root && target instanceof Node && root.contains(target)) return;
  commitDraft();
}

function localDateTimeInput(iso:string):string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 16);
  const pad = (value:number):string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function commitStatus(event:Event):void {
  const optionId = (event.target as HTMLSelectElement).value;
  if (!optionId) { emit('commit', { type:'empty' }); return; }
  const option = props.column.options.statusOptions?.find(candidate => candidate.id === optionId);
  if (option) emit('commit', { type:'status', optionId:option.id, label:option.label });
}

function commitCheckbox(event:Event):void {
  emit('commit', { type:'checkbox', checked:(event.target as HTMLInputElement).checked });
}

function commitLinks():void {
  const rowIds = props.column.options.allowMultiple ? selectedLinkIds.value : singleLinkId.value ? [singleLinkId.value] : [];
  emit('commit', { type:'link', rowIds, labels:rowIds.map(rowId => targetLabel(rowId)) });
}

function targetLabel(rowId:string):string {
  const targetSheetId = props.column.options.linkTargetSheetId;
  if (!targetSheetId) return rowId;
  const table = props.database.schema().tables.find(candidate => candidate.sheetId === targetSheetId);
  const column = table?.columns.find(candidate => candidate.primary) ?? table?.columns[0];
  const targetRow = props.database.getRow(targetSheetId, rowId);
  return column && targetRow ? presenter.text(targetRow.values[column.id], column) || rowId : rowId;
}
</script>

<style scoped>
.database-cell-editor{display:flex;min-width:0;align-items:center;gap:6px}
.database-cell-editor input,.database-cell-editor select,.database-cell-editor textarea{box-sizing:border-box;min-width:0;width:100%;border:1px solid var(--border-focus);border-radius:6px;padding:6px 8px;color:var(--text-primary);background:var(--bg-surface);font:inherit}
.database-cell-editor textarea{min-height:72px;resize:vertical}
.database-cell-editor small{flex:0 0 auto;border-radius:999px;padding:3px 6px;color:var(--accent-primary);background:var(--bg-surface-hover);font-size:10px}
.database-agent-toggle{display:flex;flex:0 0 auto;align-items:center;gap:4px;color:var(--accent-primary);font-size:10px}
.database-editor-checkbox{display:flex;align-items:center;gap:8px;color:var(--text-primary);font-size:13px}
.database-rollup-value{color:var(--text-secondary);font-size:12px}
.database-invalid-editor{color:var(--status-error);font-size:12px}
</style>
