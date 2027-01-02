<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div ref="editorRoot" class="database-cell-editor" @keydown.esc.stop.prevent="cancel" @keydown="onEditorKeydown" @focusout="onFocusout">
    <template v-if="column.type === 'text' || column.type === 'url' || column.type === 'contact'">
      <input v-model="textDraft" :type="column.type === 'url' ? 'url' : 'text'" :aria-label="column.name" @change="commitDraft" />
    </template>
    <template v-else-if="column.type === 'number' || column.type === 'currency'">
      <input v-model="textDraft" type="text" inputmode="decimal" :aria-label="column.name" @change="commitDraft" />
    </template>
    <template v-else-if="column.type === 'date'">
      <input v-model="textDraft" :type="column.options.withTime ? 'datetime-local' : 'date'" :aria-label="column.name" @change="commitDraft" />
      <button class="database-date-action" type="button" @click="setToday">Today</button>
      <button class="database-date-action" type="button" @click="clearDate">Clear</button>
    </template>
    <template v-else-if="column.type === 'status'">
      <button class="database-cell-picker-trigger" type="button" :aria-label="`Choose ${column.name}`" @click.stop="togglePopover">
        <span v-if="selectedStatus" class="database-cell-status-pill" :style="statusStyle(selectedStatus.color)">{{ selectedStatus.label }}</span>
        <span v-else class="database-cell-picker-placeholder">Choose status…</span><span aria-hidden="true">⌄</span>
      </button>
    </template>
    <template v-else-if="column.type === 'link'">
      <button class="database-cell-picker-trigger" type="button" :aria-label="`Choose ${column.name}`" @click.stop="togglePopover">
        <span>{{ selectedLinkLabels || 'Link rows…' }}</span><span aria-hidden="true">⌄</span>
      </button>
    </template>
    <template v-else-if="column.type === 'person'">
      <button class="database-cell-picker-trigger" type="button" :aria-label="`Choose ${column.name}`" @click.stop="togglePopover">
        <span>{{ personDraft || 'Choose a person or agent…' }}</span><span aria-hidden="true">⌄</span>
      </button>
    </template>
    <template v-else-if="column.type === 'files'">
      <button class="database-cell-picker-trigger" type="button" :aria-label="`Choose ${column.name}`" @click.stop="togglePopover">
        <span>{{ selectedFilePaths.length ? `${selectedFilePaths.length} attached` : 'Choose files…' }}</span><span aria-hidden="true">⌄</span>
      </button>
    </template>
    <output v-else-if="column.type === 'rollup'" class="database-rollup-value">{{ presenter.text(value, column, database) || 'Calculated from linked rows' }}</output>
    <span v-else class="database-invalid-editor" role="status">Invalid value: {{ presenter.text(value, column) }}</span>

    <Teleport to="body">
      <div
        v-if="popoverOpen"
        ref="popoverRoot"
        class="database-cell-popover"
        :style="popoverStyle"
        role="dialog"
        :aria-label="`${column.name} picker`"
        @keydown.tab.prevent.stop="onPopoverTab"
        @keydown.esc.stop.prevent="onPopoverEscape"
        @pointerdown.stop
      >
        <template v-if="column.type === 'status'">
          <div class="database-cell-popover-title">{{ column.name }}</div>
          <button v-for="option in column.options.statusOptions || []" :key="option.id" type="button" class="database-cell-option" :aria-pressed="statusId === option.id" @click="chooseStatus(option.id)">
            <span class="database-cell-status-pill" :style="statusStyle(option.color)">{{ option.label }}</span><span v-if="statusId === option.id" aria-hidden="true">✓</span>
          </button>
          <div class="database-new-status-row"><input v-model="newStatusLabel" maxlength="60" aria-label="New status name" placeholder="New option name" @keydown.enter.prevent="createStatusOption" /><button type="button" @click="createStatusOption">＋ New option</button></div>
        </template>
        <template v-else-if="column.type === 'link'">
          <div class="database-cell-popover-title">Link rows</div>
          <input v-model="linkSearch" class="database-cell-search" type="search" placeholder="Search rows…" aria-label="Search linked rows" />
          <div class="database-cell-option-list">
            <label v-for="row in filteredTargetRows" :key="row.rowId" class="database-cell-link-option">
              <input :checked="selectedLinkIds.includes(row.rowId)" :type="column.options.allowMultiple ? 'checkbox' : 'radio'" name="database-link-row" @change="toggleLink(row.rowId)" />
              <span>{{ targetLabel(row.rowId) }}</span>
            </label>
            <p v-if="filteredTargetRows.length === 0" class="database-cell-empty-hint">No matching rows.</p>
          </div>
          <button v-if="column.options.allowMultiple" class="database-cell-popover-done" type="button" @click="closePopover()">Done</button>
        </template>
        <template v-else-if="column.type === 'person'">
          <div class="database-cell-popover-title">Person or agent</div>
          <input v-model="personSearch" class="database-cell-search" type="search" placeholder="Search people and agents…" aria-label="Search people and agents" />
          <div class="database-cell-option-list">
            <button v-for="suggestion in filteredPeople" :key="suggestion.id" type="button" class="database-cell-person-option" @click="choosePerson(suggestion.name, suggestion.kind)">
              <span class="database-cell-avatar">{{ presenter.initials(suggestion.name) }}</span><span>{{ suggestion.name }}</span><small>{{ suggestion.kind === 'agent' ? 'Agent' : 'Person' }}</small>
            </button>
          </div>
          <div class="database-cell-person-entry"><input v-model="personDraft" aria-label="Person name" placeholder="Or enter a name" @keydown.enter.prevent.stop="commitPerson" /><label><input v-model="personIsAgent" type="checkbox" /> Agent</label><button type="button" @click="commitPerson">Save</button></div>
        </template>
        <template v-else-if="column.type === 'files'">
          <div class="database-cell-popover-title">Attach files</div>
          <input v-model="fileSearch" class="database-cell-search" type="search" placeholder="Search Sulla Files…" aria-label="Search files" />
          <div v-if="filesDataSource" class="database-cell-option-list">
            <label v-for="file in fileOptions" :key="file.id" class="database-cell-link-option">
              <input :checked="selectedFilePaths.includes(file.path)" type="checkbox" @change="toggleFile(file.path)" />
              <span>{{ file.path }}</span>
            </label>
            <p v-if="fileOptions.length === 0" class="database-cell-empty-hint">No matching files.</p>
          </div>
          <div v-else class="database-cell-person-entry"><input v-model="manualFilePath" aria-label="Sulla Files path" placeholder="Enter a file path" @keydown.enter.prevent.stop="addManualPath" /><button type="button" @click="addManualPath">Add path</button></div>
          <div v-if="selectedFilePaths.length" class="database-cell-selected-files">
            <span v-for="path in selectedFilePaths" :key="path">{{ path }} <button type="button" :aria-label="`Remove ${path}`" @click="toggleFile(path)">×</button></span>
          </div>
          <button class="database-cell-popover-done" type="button" @click="closePopover()">Done</button>
        </template>
      </div>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';

import { SheetDatabaseCellPresenter } from './SheetDatabaseCellPresenter';
import { SheetDatabaseStatusColorResolver } from '../chrome/SheetDatabaseStatusColorResolver';
import { SheetDatabaseDecimalInputParser } from './editors/SheetDatabaseDecimalInputParser';
import { SheetDatabaseFilesPickerProvider } from './editors/SheetDatabaseFilesPickerProvider';
import { SheetDatabasePersonSuggestionProvider } from './editors/SheetDatabasePersonSuggestionProvider';
import type { SheetDatabase, SheetDbActor, SheetDbCellValue, SheetDbColumn } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { FilesDataSource, FilesItem } from '../../types';

const props = defineProps<{
  column:SheetDbColumn;
  value?:SheetDbCellValue;
  database:SheetDatabase;
  actor?:SheetDbActor;
  filesDataSource?:FilesDataSource;
  collectionId?:string;
  initialText?:string;
}>();
const emit = defineEmits<{
  commit:[value:SheetDbCellValue];
  update:[value:SheetDbCellValue];
  cancel:[];
  navigate:[rowDelta:number, columnDelta:number, wrapColumns:boolean, addAtEnd:boolean];
  'new-status-option':[label:string];
}>();
const presenter = new SheetDatabaseCellPresenter();
const colors = new SheetDatabaseStatusColorResolver();
const decimalParser = new SheetDatabaseDecimalInputParser();
const personProvider = new SheetDatabasePersonSuggestionProvider();
const editorRoot = ref<HTMLElement>();
const popoverRoot = ref<HTMLElement>();
const textDraft = ref('');
const personDraft = ref('');
const personIsAgent = ref(false);
const personSearch = ref('');
const linkSearch = ref('');
const fileSearch = ref('');
const manualFilePath = ref('');
const newStatusLabel = ref('');
const selectedLinkIds = ref<string[]>([]);
const selectedFilePaths = ref<string[]>([]);
const fileOptions = ref<FilesItem[]>([]);
const popoverOpen = ref(false);
const popoverStyle = ref<Record<string, string>>({});
const value = computed(() => props.value);
const statusId = computed(() => value.value?.type === 'status' ? value.value.optionId : '');
const selectedStatus = computed(() => props.column.options.statusOptions?.find(option => option.id === statusId.value));
const targetRows = computed(() => {
  const targetSheetId = props.column.options.linkTargetSheetId;
  return targetSheetId ? props.database.listRows(targetSheetId) : [];
});
const filteredTargetRows = computed(() => {
  const query = linkSearch.value.trim().toLocaleLowerCase('en-US');
  return query ? targetRows.value.filter(row => targetLabel(row.rowId).toLocaleLowerCase('en-US').includes(query)) : targetRows.value;
});
const selectedLinkLabels = computed(() => selectedLinkIds.value.map(targetLabel).join(', '));
const people = computed(() => personProvider.suggestions(props.database, props.actor ?? { kind:'person', id:'', name:'' }));
const filteredPeople = computed(() => {
  const query = personSearch.value.trim().toLocaleLowerCase('en-US');
  return query ? people.value.filter(item => item.name.toLocaleLowerCase('en-US').includes(query)) : people.value;
});
const fileProvider = computed(() => props.filesDataSource ? new SheetDatabaseFilesPickerProvider(props.filesDataSource, props.collectionId) : undefined);

onMounted(async () => {
  document.addEventListener('pointerdown', onOutsidePointerDown, true);
  window.addEventListener('resize', positionPopover);
  window.addEventListener('scroll', positionPopover, true);
  if (props.initialText !== undefined) textDraft.value = props.initialText;
  if (props.column.type === 'status' || props.column.type === 'link' || props.column.type === 'person' || props.column.type === 'files') {
    if (props.initialText !== undefined) {
      if (props.column.type === 'status') newStatusLabel.value = props.initialText;
      else if (props.column.type === 'link') linkSearch.value = props.initialText;
      else if (props.column.type === 'person') {
        personSearch.value = props.initialText;
        personDraft.value = props.initialText;
      }
      else fileSearch.value = props.initialText;
    }
    popoverOpen.value = true;
    await nextTick();
    positionPopover();
    const selector = props.initialText === undefined ? 'input, button'
      : props.column.type === 'status' ? '[aria-label="New status name"]'
        : props.column.type === 'person' ? '[aria-label="Person name"]' : 'input[type="search"]';
    popoverRoot.value?.querySelector<HTMLElement>(selector)?.focus({ preventScroll:true });
    return;
  }
  editorRoot.value?.querySelector<HTMLElement>('input, select, textarea, button')?.focus({ preventScroll:true });
});
onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onOutsidePointerDown, true);
  window.removeEventListener('resize', positionPopover);
  window.removeEventListener('scroll', positionPopover, true);
});

watch(() => [props.value, props.column.id], () => {
  const current = props.value;
  textDraft.value = current?.type === 'invalid' ? presenter.text(current, props.column)
    : current?.type === 'text' || current?.type === 'url' || current?.type === 'contact' ? current.text
      : current?.type === 'number' || current?.type === 'currency' ? String(current.value)
        : current?.type === 'date' ? props.column.options.withTime ? localDateTimeInput(current.iso) : current.iso.slice(0, 10) : '';
  selectedLinkIds.value = current?.type === 'link' ? [...current.rowIds] : [];
  selectedFilePaths.value = current?.type === 'files' ? [...current.paths] : [];
  personDraft.value = current?.type === 'person' ? current.text.replace(/^agent:/i, '') : '';
  personIsAgent.value = current?.type === 'person' && /^agent:/i.test(current.text);
}, { immediate:true });

watch(() => [popoverOpen.value, fileSearch.value], async ([open]) => {
  if (!open || props.column.type !== 'files' || !fileProvider.value) return;
  fileOptions.value = await fileProvider.value.search(fileSearch.value);
}, { flush:'post' });

function onEditorKeydown(event:KeyboardEvent):void {
  const target = event.target;
  if (popoverOpen.value && target instanceof HTMLElement && target.closest('.database-cell-popover')) {
    if (event.key === 'Enter' && props.column.type === 'person') { event.preventDefault(); event.stopPropagation(); commitPerson(); }
    return;
  }
  if (popoverOpen.value) {
    if (event.key === 'Tab') {
      event.preventDefault();
      event.stopPropagation();
      closePopover(false);
      emit('navigate', 0, event.shiftKey ? -1 : 1, true, !event.shiftKey);
    }
    return;
  }
  if (event.key === 'Enter') {
    event.preventDefault();
    event.stopPropagation();
    if (!commitDraft()) return;
    emit('navigate', event.shiftKey ? -1 : 1, 0, false, !event.shiftKey);
  }
  else if (event.key === 'Tab') {
    event.preventDefault();
    event.stopPropagation();
    if (!commitDraft()) return;
    emit('navigate', 0, event.shiftKey ? -1 : 1, true, !event.shiftKey);
  }
}

function commitDraft():boolean {
  const current = props.value ?? { type:'empty' as const };
  const raw = textDraft.value;
  if (!raw.trim()) { emit('commit', { type:'empty' }); return true; }
  if (props.column.type === 'number' || props.column.type === 'currency') {
    const number = decimalParser.parse(raw);
    if (number === null) return false;
    emit('commit', props.column.type === 'currency' ? { type:'currency', value:number } : { type:'number', value:number });
    return true;
  }
  if (props.column.type === 'date') {
    const date = new Date(raw);
    if (Number.isNaN(date.getTime())) return false;
    emit('commit', { type:'date', iso:props.column.options.withTime ? date.toISOString() : raw.slice(0, 10) });
    return true;
  }
  const nextValue:SheetDbCellValue = props.column.type === 'url' ? { type:'url', text:raw }
    : props.column.type === 'contact' ? { type:'contact', text:raw }
      : { type:'text', text:raw };
  if (JSON.stringify(nextValue) !== JSON.stringify(current)) emit('commit', nextValue);
  else emit('cancel');
  return true;
}

function togglePopover():void {
  popoverOpen.value = !popoverOpen.value;
  if (popoverOpen.value) void nextTick(() => {
    positionPopover();
    popoverRoot.value?.querySelector<HTMLElement>('input[type="search"], input, button')?.focus({ preventScroll:true });
  });
}
function positionPopover():void {
  const anchor = editorRoot.value?.getBoundingClientRect();
  const popover = popoverRoot.value;
  if (!anchor || !popover || window.innerWidth < 1) return;
  const width = Math.min(340, window.innerWidth - 16);
  const height = popover.getBoundingClientRect().height;
  const left = Math.max(8, Math.min(anchor.left, window.innerWidth - width - 8));
  const top = anchor.bottom + height + 8 <= window.innerHeight ? anchor.bottom + 6 : Math.max(8, anchor.top - height - 6);
  popoverStyle.value = { left:`${left}px`, top:`${top}px`, width:`${width}px` };
}
function onOutsidePointerDown(event:PointerEvent):void {
  const target = event.target;
  if (!popoverOpen.value || !(target instanceof Node)) return;
  if (editorRoot.value?.contains(target) || popoverRoot.value?.contains(target)) return;
  closePopover();
}
function closePopover(exitEditor = true):void {
  popoverOpen.value = false;
  fileProvider.value?.cancel();
  if (props.column.type === 'person' && personDraft.value.trim()) { commitPerson(); return; }
  if (props.column.type === 'date') { commitDraft(); return; }
  if (exitEditor && (props.column.type === 'link' || props.column.type === 'files' || props.column.type === 'status' || props.column.type === 'person')) emit('cancel');
}
function onPopoverEscape():void {
  popoverOpen.value = false;
  fileProvider.value?.cancel();
  if (props.column.type === 'person') {
    const current = props.value;
    personDraft.value = current?.type === 'person' ? current.text.replace(/^agent:/i, '') : '';
    personIsAgent.value = current?.type === 'person' && /^agent:/i.test(current.text);
    personSearch.value = '';
  }
  if (props.column.type === 'status') newStatusLabel.value = '';
  void nextTick(() => editorRoot.value?.querySelector<HTMLElement>('button')?.focus({ preventScroll:true }));
}
function onPopoverTab(event:KeyboardEvent):void {
  closePopover(false);
  emit('navigate', 0, event.shiftKey ? -1 : 1, true, !event.shiftKey);
}
function cancel():void { popoverOpen.value = false; emit('cancel'); }
function statusStyle(color:string):Record<string, string> { return { '--database-status-color':colors.resolve(color) }; }
function chooseStatus(optionId:string):void {
  const option = props.column.options.statusOptions?.find(candidate => candidate.id === optionId);
  if (option) emit('commit', { type:'status', optionId:option.id, label:option.label });
  popoverOpen.value = false;
}
function createStatusOption():void {
  const label = newStatusLabel.value.trim();
  if (!label) return;
  emit('new-status-option', label);
  newStatusLabel.value = '';
  popoverOpen.value = false;
}
function toggleLink(rowId:string):void {
  const selected = selectedLinkIds.value.includes(rowId);
  if (props.column.options.allowMultiple) {
    selectedLinkIds.value = selected ? selectedLinkIds.value.filter(id => id !== rowId) : [...selectedLinkIds.value, rowId];
    emit('update', { type:'link', rowIds:[...selectedLinkIds.value], labels:selectedLinkIds.value.map(targetLabel) });
    return;
  }
  selectedLinkIds.value = selected ? [] : [rowId];
  emit('commit', { type:'link', rowIds:[...selectedLinkIds.value], labels:selectedLinkIds.value.map(targetLabel) });
  popoverOpen.value = false;
}
function targetLabel(rowId:string):string {
  const targetSheetId = props.column.options.linkTargetSheetId;
  if (!targetSheetId) return rowId;
  const table = props.database.schema().tables.find(candidate => candidate.sheetId === targetSheetId);
  const column = table?.columns.find(candidate => candidate.primary) ?? table?.columns[0];
  const row = props.database.getRow(targetSheetId, rowId);
  return column && row ? presenter.text(row.values[column.id], column) || rowId : rowId;
}
function choosePerson(name:string, kind:'person' | 'agent'):void {
  personDraft.value = name;
  personIsAgent.value = kind === 'agent';
  commitPerson();
}
function commitPerson():void {
  const name = personDraft.value.trim();
  if (!name) { emit('commit', { type:'empty' }); popoverOpen.value = false; return; }
  const text = `${personIsAgent.value ? 'agent:' : ''}${name.replace(/^agent:/i, '')}`;
  emit('commit', { type:'person', text });
  popoverOpen.value = false;
}
function toggleFile(path:string):void {
  selectedFilePaths.value = selectedFilePaths.value.includes(path) ? selectedFilePaths.value.filter(candidate => candidate !== path) : [...selectedFilePaths.value, path];
  emit('update', { type:'files', paths:[...selectedFilePaths.value] });
}
function addManualPath():void {
  const path = manualFilePath.value.trim();
  if (!path) return;
  manualFilePath.value = '';
  toggleFile(path);
}
function setToday():void {
  const now = new Date();
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  textDraft.value = props.column.options.withTime ? `${day}T${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}` : day;
  commitDraft();
}
function clearDate():void { textDraft.value = ''; emit('commit', { type:'empty' }); }
function onFocusout(event:FocusEvent):void {
  if (popoverOpen.value) return;
  const root = editorRoot.value;
  const target = event.relatedTarget;
  if (root && target instanceof Node && root.contains(target)) return;
  if (props.column.type !== 'status' && props.column.type !== 'link' && props.column.type !== 'person' && props.column.type !== 'files') commitDraft();
}
function localDateTimeInput(iso:string):string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 16);
  const pad = (part:number):string => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
</script>

<style scoped>
.database-cell-editor{display:flex;min-width:0;align-items:center;gap:5px}.database-cell-editor input{box-sizing:border-box;min-width:0;width:100%;border:1px solid var(--border-focus);border-radius:6px;padding:6px 8px;color:var(--text-primary);background:var(--bg-surface);font:inherit}.database-cell-picker-trigger{display:flex;min-width:0;width:100%;align-items:center;justify-content:space-between;gap:6px;overflow:hidden;border:1px solid var(--border-focus);border-radius:6px;padding:5px 7px;color:var(--text-primary);background:var(--bg-surface);text-align:left;font:inherit;font-size:12px;cursor:pointer}.database-cell-picker-trigger>span:first-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.database-cell-picker-placeholder{color:var(--text-secondary)}.database-cell-status-pill{display:inline-flex;align-items:center;gap:6px;border-radius:999px;padding:3px 8px;color:var(--text-primary);background:color-mix(in srgb,var(--database-status-color) 15%,var(--bg-surface));font-size:12px;font-weight:600}.database-cell-status-pill::before{width:7px;height:7px;border-radius:50%;background:var(--database-status-color);content:''}.database-date-action{flex:0 0 auto;border:0;border-radius:5px;padding:4px;color:var(--accent-primary);background:var(--bg-surface-hover);font-size:11px;cursor:pointer}.database-rollup-value{color:var(--text-secondary);font-size:12px}.database-invalid-editor{color:var(--status-error);font-size:12px}
.database-cell-popover{position:fixed;z-index:1100;box-sizing:border-box;display:flex;max-height:min(420px,calc(100dvh - 16px));flex-direction:column;gap:5px;overflow:hidden;border:1px solid var(--border-default);border-radius:10px;padding:8px;color:var(--text-primary);background:var(--bg-surface);box-shadow:var(--shadow-lg,0 16px 42px rgb(15 23 42 / 24%))}.database-cell-popover-title{padding:3px 4px 5px;color:var(--text-secondary);font-size:11px;font-weight:700;letter-spacing:.06em}.database-cell-option{display:flex;align-items:center;justify-content:space-between;gap:8px;border:0;border-radius:6px;padding:5px;color:var(--text-primary);background:transparent;text-align:left;cursor:pointer}.database-cell-option:hover,.database-cell-person-option:hover{background:var(--bg-surface-hover)}.database-cell-search{box-sizing:border-box;width:100%;border:1px solid var(--border-default);border-radius:6px;padding:7px 8px;color:var(--text-primary);background:var(--bg-surface);font:inherit;font-size:12px}.database-cell-option-list{max-height:245px;overflow:auto}.database-cell-link-option{display:flex;align-items:center;gap:8px;border-radius:5px;padding:6px 5px;font-size:12px;cursor:pointer}.database-cell-link-option:hover{background:var(--bg-surface-hover)}.database-cell-link-option input{flex:0 0 auto;width:auto}.database-cell-empty-hint{margin:9px 4px;color:var(--text-secondary);font-size:12px}.database-cell-popover-done,.database-new-status-row button,.database-cell-person-entry>button{align-self:flex-end;border:1px solid var(--border-default);border-radius:6px;padding:6px 9px;color:var(--text-primary);background:var(--bg-surface-hover);font-size:12px;cursor:pointer}.database-new-status-row,.database-cell-person-entry{display:flex;align-items:center;gap:5px;border-top:1px solid var(--border-default);padding-top:7px}.database-new-status-row input,.database-cell-person-entry>input{box-sizing:border-box;min-width:0;flex:1;border:1px solid var(--border-default);border-radius:6px;padding:6px;color:var(--text-primary);background:var(--bg-surface);font:inherit;font-size:12px}.database-cell-person-option{display:flex;width:100%;align-items:center;gap:7px;border:0;border-radius:5px;padding:5px;color:var(--text-primary);background:transparent;text-align:left;font-size:12px;cursor:pointer}.database-cell-person-option small{margin-left:auto;color:var(--text-secondary);font-size:10px}.database-cell-avatar{display:grid;width:20px;height:20px;flex:0 0 auto;place-items:center;border-radius:50%;background:var(--bg-surface-hover);font-size:9px;font-weight:700}.database-cell-person-entry label{display:flex;align-items:center;gap:3px;color:var(--text-secondary);font-size:10px;white-space:nowrap}.database-cell-selected-files{display:flex;flex-wrap:wrap;gap:4px;max-height:70px;overflow:auto}.database-cell-selected-files span{display:inline-flex;align-items:center;gap:3px;border-radius:999px;padding:3px 6px;background:var(--bg-surface-hover);font-size:10px}.database-cell-selected-files button{border:0;color:var(--text-secondary);background:transparent;cursor:pointer}
</style>
