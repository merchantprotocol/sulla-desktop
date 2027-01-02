<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <Teleport to="body">
    <div v-if="editorOpen" class="sheet-view-dialog-backdrop" @click.self="editorOpen = false">
      <section class="sheet-view-dialog" role="dialog" aria-modal="true" aria-labelledby="sheet-view-dialog-title">
        <div class="sheet-view-dialog-head">
          <div><span class="sheet-view-eyebrow">VIEW SETTINGS</span><h2 id="sheet-view-dialog-title">{{ editingView?.name || titleFor(editingKind) }} · filters and fields</h2></div>
          <div class="sheet-view-dialog-actions">
            <button v-if="selectedView" type="button" @click="renameView">Rename view…</button>
            <button v-if="selectedView" type="button" class="sheet-view-menu-danger" @click="deleteView">Delete view…</button>
            <button type="button" aria-label="Close view settings" @click="editorOpen = false">×</button>
          </div>
        </div>

        <section class="sheet-view-editor-section" aria-labelledby="sheet-view-filters-title">
          <div class="sheet-view-editor-heading"><h3 id="sheet-view-filters-title">Filters</h3><button type="button" @click="addFilter">＋ Add filter</button></div>
          <p v-if="draftFilters.length === 0" class="sheet-view-hint">Show all rows, or add a rule like Status is not Done.</p>
          <div v-for="(filter, index) in draftFilters" :key="`${editingViewId}:${index}`" class="sheet-view-filter-row">
            <label><span>Column</span>
              <select v-model="filter.columnId" @change="resetFilter(filter)">
                <option v-for="column in columns" :key="column.id" :value="column.id">{{ column.name }}</option>
              </select>
            </label>
            <label><span>Rule</span>
              <select v-model="filter.op">
                <option v-for="operation in operationsFor(filter.columnId)" :key="operation.value" :value="operation.value">{{ operation.label }}</option>
              </select>
            </label>
            <label v-if="needsValue(filter)" class="sheet-view-filter-value"><span>Value</span>
              <select v-if="selectedColumn(filter.columnId)?.type === 'status'" v-model="filter.value">
                <option v-for="option in selectedColumn(filter.columnId)?.options.statusOptions || []" :key="option.id" :value="option.id">{{ option.label }}</option>
              </select>
              <select v-else-if="selectedColumn(filter.columnId)?.type === 'checkbox'" v-model="filter.value">
                <option :value="true">Checked</option><option :value="false">Unchecked</option>
              </select>
              <input v-else :value="filterValueText(filter)" :type="filterInputType(filter)" @input="setFilterValue(filter, $event)" />
            </label>
            <button type="button" class="sheet-view-remove" :aria-label="`Remove filter ${index + 1}`" @click="draftFilters.splice(index, 1)">×</button>
          </div>
        </section>

        <section class="sheet-view-editor-section" aria-labelledby="sheet-view-sort-title">
          <div class="sheet-view-editor-heading"><h3 id="sheet-view-sort-title">Sort</h3><button type="button" @click="addSort">＋ Add sort</button></div>
          <div v-for="(item, index) in draftSort" :key="`${editingViewId}:sort:${index}`" class="sheet-view-sort-row">
            <select v-model="item.columnId" :aria-label="`Sort column ${index + 1}`"><option v-for="column in columns" :key="column.id" :value="column.id">{{ column.name }}</option></select>
            <select v-model="item.direction" :aria-label="`Sort direction ${index + 1}`"><option value="asc">Ascending</option><option value="desc">Descending</option></select>
            <button type="button" class="sheet-view-remove" :aria-label="`Remove sort ${index + 1}`" @click="draftSort.splice(index, 1)">×</button>
          </div>
          <p v-if="draftSort.length === 0" class="sheet-view-hint">Keep the sheet’s row order.</p>
        </section>

        <section class="sheet-view-editor-section" aria-labelledby="sheet-view-hidden-title">
          <div class="sheet-view-editor-heading"><h3 id="sheet-view-hidden-title">Visible fields</h3><span>{{ columns.length - draftHidden.length }} shown</span></div>
          <div class="sheet-view-field-list">
            <label v-for="column in columns" :key="column.id"><input type="checkbox" :checked="!draftHidden.includes(column.id)" @change="toggleField(column.id, $event)" />{{ column.name }}</label>
          </div>
        </section>

        <footer><button type="button" @click="editorOpen = false">Cancel</button><button type="button" class="sheet-view-primary" @click="saveEditor">Save view</button></footer>
      </section>
    </div>

    <div v-if="nameDialogOpen" class="sheet-view-name-backdrop" @click.self="closeNameDialog">
      <section class="sheet-view-name-dialog" role="dialog" aria-modal="true" :aria-label="nameDialogTitle" @keydown.esc.stop.prevent="closeNameDialog">
        <div class="sheet-view-name-head"><div><span class="sheet-view-eyebrow">SAVED VIEW</span><h2>{{ nameDialogTitle }}</h2></div><button type="button" aria-label="Cancel" @click="closeNameDialog">×</button></div>
        <form @submit.prevent="submitName">
          <label class="sheet-view-name-field"><span>Name</span><input ref="nameInput" v-model="nameDraft" maxlength="120" autocomplete="off" /></label>
          <footer><button type="button" @click="closeNameDialog">Cancel</button><button type="submit" class="sheet-view-primary" :disabled="!nameDraft.trim()">Save</button></footer>
        </form>
      </section>
    </div>
  </Teleport>
  <SpreadsheetConfirmDialog :open="deleteViewDialogOpen" title="Delete saved view?" :message="deleteViewMessage" confirm-label="Delete view" @confirm="confirmDeleteView" @cancel="cancelDeleteView" />
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';

import SpreadsheetConfirmDialog from '../SpreadsheetConfirmDialog.vue';
import { SheetViewController } from './SheetViewController';
import { SheetViewColumnPolicy } from './SheetViewColumnPolicy';

import type { SheetDatabase, SheetDbFilter, SheetDbView, SheetDbViewKind } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { SheetViewOperationRunner } from './SheetViewRegistry';

const props = defineProps<{
  database:SheetDatabase;
  sheetId:string;
  revision:number;
  activeViewId:string;
  ephemeralView?:SheetDbView | null;
  applyOperations:SheetViewOperationRunner;
}>();
const emit = defineEmits<{ select:[viewId:string, preserveDatabaseSelection?:boolean]; 'select-ephemeral':[view:SheetDbView | null] }>();
const editorOpen = ref(false);
const nameDialogOpen = ref(false);
const nameDialogTitle = ref('');
const nameDialogInitialName = ref('');
const nameInput = ref<HTMLInputElement | null>(null);
const nameDraft = ref('');
const deleteViewDialogOpen = ref(false);
const pendingDeleteView = ref<SheetDbView | null>(null);
const pendingCreateKind = ref<SheetDbViewKind | null>(null);
const pendingRenameViewId = ref('');
const pendingCreateSourceViewId = ref('');
const editingViewId = ref('');
const editingKind = ref<SheetDbViewKind>('grid');
const editingGroupByColumnId = ref<string | undefined>(undefined);
const draftFilters = ref<SheetDbFilter[]>([]);
const draftSort = ref<NonNullable<SheetDbView['sort']>>([]);
const draftHidden = ref<string[]>([]);
const columnPolicy = new SheetViewColumnPolicy();
const controller = computed(() => new SheetViewController(props.database, props.sheetId, props.applyOperations));
const views = computed(() => { void props.revision; return controller.value.views(); });
const selectedView = computed(() => views.value.find(view => view.id === props.activeViewId));
const currentView = computed(() => selectedView.value ?? (props.ephemeralView?.sheetId === props.sheetId ? props.ephemeralView : undefined));
const editingView = computed(() => views.value.find(view => view.id === editingViewId.value));
const activeKind = computed(() => currentView.value?.kind ?? 'grid');
const deleteViewMessage = computed(() => pendingDeleteView.value ? `Delete the “${pendingDeleteView.value.name}” view? This does not delete any rows.` : 'Delete this saved view? This does not delete any rows.');
const columns = computed(() => {
  void props.revision;
  const sheetColumns = props.database.schema().tables.find(table => table.sheetId === props.sheetId)?.columns ?? [];
  return columnPolicy.visible(sheetColumns);
});
watch(nameDialogOpen, async open => {
  if (!open) return;
  nameDraft.value = nameDialogInitialName.value;
  await nextTick();
  nameInput.value?.focus({ preventScroll:true });
  nameInput.value?.select();
});

function selectKind(kind:SheetDbViewKind):void {
  const resolved = controller.value.resolveKind(kind, props.activeViewId);
  if (resolved.saved && resolved.view) {
    emit('select-ephemeral', null);
    emit('select', resolved.view.id);
    return;
  }
  emit('select-ephemeral', resolved.view ?? null);
  emit('select', '');
}

function selectSavedView(viewId:string):void {
  emit('select-ephemeral', null);
  emit('select', viewId);
}

function saveCurrentAsNamed():void {
  const kind = activeKind.value;
  pendingCreateKind.value = kind;
  pendingRenameViewId.value = '';
  pendingCreateSourceViewId.value = selectedView.value?.id ?? '';
  nameDialogTitle.value = `Save ${titleFor(kind)} view`;
  nameDialogInitialName.value = selectedView.value?.name ?? titleFor(kind);
  nameDialogOpen.value = true;
}

function renameView():void {
  const view = selectedView.value;
  if (!view) return;
  pendingCreateKind.value = null;
  pendingRenameViewId.value = view.id;
  pendingCreateSourceViewId.value = '';
  nameDialogTitle.value = 'Rename view';
  nameDialogInitialName.value = view.name;
  nameDialogOpen.value = true;
}

function submitName():void {
  const name = nameDraft.value.trim();
  if (!name) return;
  const kind = pendingCreateKind.value;
  if (kind) {
    const view = controller.value.create(kind, name);
    const source = views.value.find(candidate => candidate.id === pendingCreateSourceViewId.value)
      ?? (props.ephemeralView?.sheetId === props.sheetId && props.ephemeralView.kind === kind ? props.ephemeralView : undefined);
    const next = source?.kind === kind
      ? { ...view, filters:source.filters.map(filter => ({ ...filter })), sort:(source.sort ?? []).map(sort => ({ ...sort })), hiddenColumnIds:[...(source.hiddenColumnIds ?? [])], ...(source.groupByColumnId ? { groupByColumnId:source.groupByColumnId } : {}) }
      : view;
    if (controller.value.save(next)) {
      emit('select-ephemeral', null);
      emit('select', next.id);
    }
  }
  else {
    const view = views.value.find(candidate => candidate.id === pendingRenameViewId.value);
    if (view && controller.value.rename(view, name)) emit('select', view.id);
  }
  closeNameDialog();
}

function closeNameDialog():void {
  nameDialogOpen.value = false;
  pendingCreateKind.value = null;
  pendingRenameViewId.value = '';
  pendingCreateSourceViewId.value = '';
}

function deleteView():void {
  if (!selectedView.value) return;
  pendingDeleteView.value = selectedView.value;
  deleteViewDialogOpen.value = true;
}

function confirmDeleteView():void {
  const view = pendingDeleteView.value;
  if (view && controller.value.remove(view.id)) {
    emit('select-ephemeral', null);
    emit('select', '');
    editorOpen.value = false;
  }
  cancelDeleteView();
}

function cancelDeleteView():void {
  deleteViewDialogOpen.value = false;
  pendingDeleteView.value = null;
}

function groupByColumn(groupByColumnId:string):boolean {
  const view = currentView.value ?? controller.value.create(activeKind.value);
  if (!groupByColumnId || groupByColumnId === view.groupByColumnId) return false;
  const next = { ...view, groupByColumnId };
  if (selectedView.value) return controller.value.save(next);
  emit('select-ephemeral', next);
  return true;
}

function sortByColumn(columnId:string, direction:'asc' | 'desc'):boolean {
  if (!columnId) return false;
  const view = currentView.value?.kind === 'grid' ? currentView.value : controller.value.create('grid');
  const next = { ...view, sort:[{ columnId, direction }] };
  if (!controller.value.save(next)) return false;
  emit('select', next.id, true);
  return true;
}

function openEditor():void {
  const view = currentView.value ?? controller.value.create(activeKind.value, titleFor(activeKind.value));
  editingViewId.value = selectedView.value?.id ?? '';
  editingKind.value = activeKind.value;
  editingGroupByColumnId.value = currentView.value?.groupByColumnId;
  draftFilters.value = view.filters.map(filter => ({ ...filter }));
  draftSort.value = (view.sort ?? []).map(sort => ({ ...sort }));
  draftHidden.value = [...(view.hiddenColumnIds ?? [])];
  editorOpen.value = true;
}

function openEditorForFilter(columnId?:string):void {
  openEditor();
  const column = columns.value.find(candidate => candidate.id === columnId);
  if (column) {
    const isStatus = column.type === 'status';
    const isCheckbox = column.type === 'checkbox';
    draftFilters.value.push({ columnId:column.id, op:isCheckbox ? 'checked' : isStatus ? 'is' : 'contains', value:isCheckbox ? undefined : isStatus ? column.options.statusOptions?.[0]?.id : '' });
  }
}

function saveEditor():void {
  const view = editingView.value ?? controller.value.create(editingKind.value, `${titleFor(editingKind.value)} view`);
  const next = {
    ...view,
    ...(editingGroupByColumnId.value ? { groupByColumnId:editingGroupByColumnId.value } : {}),
    filters:draftFilters.value.map(filter => ({ ...filter })),
    sort:draftSort.value.map(sort => ({ ...sort })),
    hiddenColumnIds:[...draftHidden.value],
  };
  if (controller.value.save(next)) {
    emit('select-ephemeral', null);
    emit('select', next.id);
    editorOpen.value = false;
  }
}

function addFilter():void {
  const column = columns.value[0];
  if (!column) return;
  const isStatus = column.type === 'status';
  const isCheckbox = column.type === 'checkbox';
  const value = isCheckbox ? undefined : isStatus ? column.options.statusOptions?.[0]?.id : '';
  draftFilters.value.push({ columnId:column.id, op:isCheckbox ? 'checked' : isStatus ? 'is' : 'contains', value });
}

function addSort():void {
  const column = columns.value.find(candidate => !draftSort.value.some(sort => sort.columnId === candidate.id));
  if (column) draftSort.value.push({ columnId:column.id, direction:'asc' });
}

function selectedColumn(columnId:string) {
  return columns.value.find(column => column.id === columnId);
}

function resetFilter(filter:SheetDbFilter):void {
  const column = selectedColumn(filter.columnId);
  filter.op = column?.type === 'checkbox' ? 'checked' : column?.type === 'status' ? 'is' : 'contains';
  filter.value = column?.type === 'checkbox' ? undefined : column?.type === 'status' ? column.options.statusOptions?.[0]?.id : '';
}

function operationsFor(columnId:string):readonly { value:SheetDbFilter['op']; label:string }[] {
  const type = selectedColumn(columnId)?.type;
  if (type === 'checkbox') return [{ value:'checked', label:'is checked' }, { value:'unchecked', label:'is unchecked' }];
  if (type === 'date') return [{ value:'is', label:'is' }, { value:'is-not', label:'is not' }, { value:'before', label:'is before' }, { value:'after', label:'is after' }, { value:'empty', label:'is empty' }, { value:'not-empty', label:'is not empty' }];
  return [{ value:'is', label:'is' }, { value:'is-not', label:'is not' }, { value:'contains', label:'contains' }, { value:'empty', label:'is empty' }, { value:'not-empty', label:'is not empty' }];
}

function needsValue(filter:SheetDbFilter):boolean {
  return filter.op !== 'empty' && filter.op !== 'not-empty' && filter.op !== 'checked' && filter.op !== 'unchecked';
}

function filterValueText(filter:SheetDbFilter):string {
  if (Array.isArray(filter.value)) return filter.value.join(', ');
  return filter.value === undefined || filter.value === null ? '' : String(filter.value);
}

function filterInputType(filter:SheetDbFilter):string {
  const type = selectedColumn(filter.columnId)?.type;
  return type === 'number' || type === 'currency' ? 'number' : type === 'date' ? 'date' : 'text';
}

function setFilterValue(filter:SheetDbFilter, event:Event):void {
  const text = (event.target as HTMLInputElement).value;
  const type = selectedColumn(filter.columnId)?.type;
  filter.value = !text ? '' : type === 'number' || type === 'currency' ? Number(text) : text;
}

function toggleField(columnId:string, event:Event):void {
  const shown = (event.target as HTMLInputElement).checked;
  draftHidden.value = shown ? draftHidden.value.filter(id => id !== columnId) : [...draftHidden.value, columnId];
}

function closeEditor():void {
  editorOpen.value = false;
}

function dismissTopmostDialog():boolean {
  if (deleteViewDialogOpen.value) {
    cancelDeleteView();
    return true;
  }
  if (nameDialogOpen.value) {
    closeNameDialog();
    return true;
  }
  if (editorOpen.value) {
    closeEditor();
    return true;
  }
  return false;
}

function titleFor(kind:SheetDbViewKind):string {
  return `${kind[0]?.toLocaleUpperCase('en-US') ?? ''}${kind.slice(1)}`;
}

defineExpose({
  openEditor,
  openEditorForFilter,
  selectKind,
  selectSavedView,
  saveCurrentAsNamed,
  renameView,
  deleteView,
  sortByColumn,
  groupByColumn,
  closeEditor,
  dismissTopmostDialog,
});
</script>

<style scoped>
.sheet-view-dialog-backdrop{position:fixed;z-index:12000;inset:0;display:grid;place-items:center;overflow:auto;padding:16px;background:rgb(15 23 42 / 34%)}
.sheet-view-dialog{display:flex;width:min(620px,100%);max-height:min(88vh,760px);flex-direction:column;overflow-y:auto;border:1px solid var(--border-default);border-radius:12px;background:var(--bg-surface);box-shadow:var(--shadow-lg,0 18px 48px rgb(15 23 42 / 22%))}
.sheet-view-dialog-head{position:sticky;z-index:1;top:0;display:flex;flex:0 0 auto;align-items:flex-start;justify-content:space-between;gap:16px;border-bottom:1px solid var(--border-default);padding:15px 17px;background:var(--bg-surface)}
.sheet-view-dialog-actions{display:flex;flex:0 0 auto;align-items:center;gap:6px}
.sheet-view-dialog-actions .sheet-view-menu-danger{color:var(--status-error)}
.sheet-view-dialog h2{margin:4px 0 0;font-size:18px;font-weight:600}
.sheet-view-dialog button,.sheet-view-dialog footer button,.sheet-view-editor-heading button,.sheet-view-name-dialog button{border:1px solid var(--border-default);border-radius:6px;padding:6px 9px;color:var(--text-primary);background:var(--bg-surface);font-size:12px;cursor:pointer}
.sheet-view-eyebrow{color:var(--accent-primary);font-size:10px;font-weight:700;letter-spacing:.1em}
.sheet-view-dialog-actions .sheet-view-menu-danger{border-color:color-mix(in srgb,var(--status-error) 35%,transparent);color:var(--status-error)}
.sheet-view-editor-section{flex:0 0 auto;border-bottom:1px solid var(--border-default);padding:13px 17px}
.sheet-view-editor-heading{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:8px}
.sheet-view-editor-heading h3{margin:0;font-size:13px}
.sheet-view-editor-heading span,.sheet-view-hint{color:var(--text-secondary);font-size:11px}
.sheet-view-hint{margin:0}
.sheet-view-filter-row,.sheet-view-sort-row{display:flex;align-items:flex-end;gap:8px;margin:8px 0}
.sheet-view-filter-row label{display:flex;min-width:0;flex:1 1 120px;flex-direction:column;gap:4px;color:var(--text-secondary);font-size:10px}
.sheet-view-filter-row select,.sheet-view-filter-row input,.sheet-view-sort-row select{box-sizing:border-box;min-width:0;width:100%;border:1px solid var(--border-default);border-radius:6px;padding:6px 7px;color:var(--text-primary);background:var(--bg-surface);font-size:12px}
.sheet-view-filter-row .sheet-view-filter-value{flex:1.3 1 120px}
.sheet-view-sort-row select{flex:1}
.sheet-view-remove{width:28px;height:29px;flex:0 0 auto;border:1px solid var(--border-default);border-radius:6px;color:var(--status-error);background:var(--bg-surface);font-size:16px;cursor:pointer}
.sheet-view-field-list{display:grid;grid-template-columns:repeat(auto-fit,minmax(155px,1fr));gap:8px 14px}
.sheet-view-field-list label{display:flex;align-items:center;gap:6px;color:var(--text-primary);font-size:12px}
.sheet-view-dialog>footer,.sheet-view-name-dialog footer{position:sticky;z-index:1;bottom:0;display:flex;flex:0 0 auto;justify-content:flex-end;gap:8px;border-top:1px solid var(--border-default);padding:12px 17px;background:var(--bg-surface)}
.sheet-view-dialog footer .sheet-view-primary{border-color:var(--accent-primary);color:var(--text-on-accent,white);background:var(--accent-primary)}
.sheet-view-name-backdrop{position:fixed;z-index:12010;inset:0;display:grid;place-items:center;padding:16px;background:rgb(15 23 42 / 34%)}
.sheet-view-name-dialog{box-sizing:border-box;width:min(420px,100%);border:1px solid var(--border-default);border-radius:14px;padding:18px;color:var(--text-primary);background:var(--bg-surface);box-shadow:var(--shadow-lg,0 24px 70px rgb(15 23 42 / 25%))}
.sheet-view-name-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:14px}
.sheet-view-name-head h2{margin:5px 0 0;color:var(--text-primary);font-size:18px;font-weight:600}
.sheet-view-name-field{display:flex;flex-direction:column;gap:6px;color:var(--text-secondary);font-size:12px}
.sheet-view-name-field input{box-sizing:border-box;width:100%;border:1px solid var(--border-default);border-radius:7px;padding:8px;color:var(--text-primary);background:var(--bg-surface);font:inherit}
.sheet-view-name-dialog .sheet-view-primary,.sheet-view-dialog footer .sheet-view-primary{border-color:var(--accent-primary);color:var(--text-on-accent,white);background:var(--accent-primary)}
.sheet-view-name-dialog .sheet-view-primary:disabled{opacity:.5;cursor:not-allowed}
@media(max-width:700px){.sheet-view-dialog-backdrop,.sheet-view-name-backdrop{padding:8px}.sheet-view-filter-row{flex-wrap:wrap}.sheet-view-filter-row label{flex:1 1 120px}.sheet-view-dialog-head{gap:8px;padding:12px}.sheet-view-dialog-actions{flex-wrap:wrap;justify-content:flex-end}}
</style>
