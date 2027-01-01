<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <section class="sheet-view-bar" aria-label="Database views">
    <nav class="sheet-view-tabs" aria-label="Views">
      <button type="button" :class="{ active:!activeViewId }" :aria-pressed="!activeViewId" @click="emit('select', '')">▦ Grid</button>
      <button
        v-for="view in views"
        :key="view.id"
        type="button"
        :class="{ active:view.id === activeViewId }"
        :aria-pressed="view.id === activeViewId"
        @click="emit('select', view.id)"
      >{{ viewIcon(view.kind) }} {{ view.name }}</button>
      <div class="sheet-view-create-wrap">
        <button ref="createButton" type="button" class="sheet-view-add" :aria-expanded="createMenuOpen" @click="toggleCreateMenu">＋ View</button>
      </div>
    </nav>
    <div class="sheet-view-actions" role="toolbar" aria-label="View options">
      <button type="button" @click="openEditor">⌕ Filter · sort · fields</button>
      <button v-if="selectedView" type="button" @click="renameView">Rename</button>
      <button v-if="selectedView" type="button" class="sheet-view-danger" @click="deleteView">Delete</button>
    </div>

    <div v-if="editorOpen" class="sheet-view-dialog-backdrop" @click.self="editorOpen = false">
      <section class="sheet-view-dialog" role="dialog" aria-modal="true" aria-labelledby="sheet-view-dialog-title">
        <header>
          <div><span class="sheet-view-eyebrow">VIEW SETTINGS</span><h2 id="sheet-view-dialog-title">{{ editingView?.name || 'Grid' }} · filters and fields</h2></div>
          <button type="button" aria-label="Close view settings" @click="editorOpen = false">×</button>
        </header>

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
    <Teleport to="body">
      <div v-if="createMenuOpen" ref="createMenu" class="sheet-view-menu" :style="createMenuPosition" role="group" aria-label="Create a view">
        <button v-for="kind in viewKinds" :key="kind" type="button" @click="createView(kind)">{{ viewIcon(kind) }} {{ titleFor(kind) }}</button>
      </div>
    </Teleport>
    <SheetDatabaseNameDialog
      :open="nameDialogOpen"
      :title="nameDialogTitle"
      :initial-name="nameDialogInitialName"
      @cancel="closeNameDialog"
      @confirm="saveNamedView"
    />
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';

import SheetDatabaseNameDialog from '../database/SheetDatabaseNameDialog.vue';
import { SheetViewController } from './SheetViewController';
import { SheetViewColumnPolicy } from './SheetViewColumnPolicy';

import type { SheetDatabase, SheetDbFilter, SheetDbView, SheetDbViewKind } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { SheetViewOperationRunner } from './SheetViewRegistry';

const props = defineProps<{
  database:SheetDatabase;
  sheetId:string;
  revision:number;
  activeViewId:string;
  applyOperations:SheetViewOperationRunner;
}>();
const emit = defineEmits<{ select:[viewId:string] }>();
const viewKinds:readonly SheetDbViewKind[] = ['grid', 'board', 'calendar', 'timeline', 'form'];
const createMenuOpen = ref(false);
const createButton = ref<HTMLButtonElement | null>(null);
const createMenu = ref<HTMLElement | null>(null);
const createMenuPosition = ref({ left:'0px', top:'0px' });
const editorOpen = ref(false);
const nameDialogOpen = ref(false);
const nameDialogTitle = ref('');
const nameDialogInitialName = ref('');
const pendingCreateKind = ref<SheetDbViewKind | null>(null);
const pendingRenameViewId = ref('');
const editingViewId = ref('');
const draftFilters = ref<SheetDbFilter[]>([]);
const draftSort = ref<NonNullable<SheetDbView['sort']>>([]);
const draftHidden = ref<string[]>([]);
const columnPolicy = new SheetViewColumnPolicy();
const controller = computed(() => new SheetViewController(props.database, props.sheetId, props.applyOperations));
const views = computed(() => { void props.revision; return controller.value.views(); });
const selectedView = computed(() => views.value.find(view => view.id === props.activeViewId));
const editingView = computed(() => views.value.find(view => view.id === editingViewId.value));
const columns = computed(() => {
  void props.revision;
  const columns = props.database.schema().tables.find(table => table.sheetId === props.sheetId)?.columns ?? [];
  return columnPolicy.visible(columns);
});

onMounted(() => {
  window.addEventListener('resize', repositionCreateMenu);
  window.addEventListener('scroll', repositionCreateMenu, true);
});
onBeforeUnmount(() => {
  window.removeEventListener('resize', repositionCreateMenu);
  window.removeEventListener('scroll', repositionCreateMenu, true);
});

function toggleCreateMenu():void {
  createMenuOpen.value = !createMenuOpen.value;
  if (createMenuOpen.value) void nextTick(positionCreateMenu);
}

function repositionCreateMenu():void {
  if (createMenuOpen.value) positionCreateMenu();
}

function positionCreateMenu():void {
  const button = createButton.value;
  const menu = createMenu.value;
  if (!button || !menu) return;

  const anchor = button.getBoundingClientRect();
  const bounds = menu.getBoundingClientRect();
  const edge = 8;
  const gap = 4;
  const left = Math.max(edge, Math.min(anchor.left, window.innerWidth - bounds.width - edge));
  const below = window.innerHeight - anchor.bottom - gap - edge;
  const above = anchor.top - gap - edge;
  const top = below >= bounds.height || above < bounds.height
    ? anchor.bottom + gap
    : anchor.top - bounds.height - gap;
  createMenuPosition.value = {
    left:`${left}px`,
    top:`${Math.max(edge, Math.min(top, window.innerHeight - bounds.height - edge))}px`,
  };
}

function createView(kind:SheetDbViewKind):void {
  createMenuOpen.value = false;
  pendingCreateKind.value = kind;
  pendingRenameViewId.value = '';
  nameDialogTitle.value = `Create ${titleFor(kind)} view`;
  nameDialogInitialName.value = titleFor(kind);
  nameDialogOpen.value = true;
}

function renameView():void {
  const view = selectedView.value;
  if (!view) return;
  pendingCreateKind.value = null;
  pendingRenameViewId.value = view.id;
  nameDialogTitle.value = 'Rename view';
  nameDialogInitialName.value = view.name;
  nameDialogOpen.value = true;
}

function saveNamedView(name:string):void {
  const kind = pendingCreateKind.value;
  if (kind) {
    const view = controller.value.create(kind, name);
    if (controller.value.save(view)) emit('select', view.id);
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
}

function deleteView():void {
  const view = selectedView.value;
  if (!view || !window.confirm(`Delete the “${view.name}” view?`)) return;
  if (controller.value.remove(view.id)) emit('select', '');
}

function openEditor():void {
  const view = selectedView.value ?? controller.value.create('grid', 'Grid');
  editingViewId.value = selectedView.value?.id ?? '';
  draftFilters.value = view.filters.map(filter => ({ ...filter }));
  draftSort.value = (view.sort ?? []).map(sort => ({ ...sort }));
  draftHidden.value = [...(view.hiddenColumnIds ?? [])];
  editorOpen.value = true;
}

function saveEditor():void {
  const view = editingView.value ?? controller.value.create('grid', 'Grid view');
  const next = { ...view, filters:draftFilters.value.map(filter => ({ ...filter })), sort:draftSort.value.map(sort => ({ ...sort })), hiddenColumnIds:[...draftHidden.value] };
  if (controller.value.save(next)) {
    emit('select', next.id);
    editorOpen.value = false;
  }
}

function addFilter():void {
  const column = columns.value[0];
  if (!column) return;
  const isStatus = column.type === 'status';
  const value = isStatus ? column.options.statusOptions?.[0]?.id : '';
  draftFilters.value.push({ columnId:column.id, op:isStatus ? 'is' : 'contains', value });
}

function addSort():void {
  const column = columns.value.find(candidate => !draftSort.value.some(sort => sort.columnId === candidate.id));
  if (column) draftSort.value.push({ columnId:column.id, direction:'asc' });
}

function selectedColumn(columnId:string) {
  return columns.value.find(column => column.id === columnId);
}

function resetFilter(filter:SheetDbFilter):void {
  filter.op = selectedColumn(filter.columnId)?.type === 'status' ? 'is' : 'contains';
  filter.value = selectedColumn(filter.columnId)?.type === 'status'
    ? selectedColumn(filter.columnId)?.options.statusOptions?.[0]?.id
    : '';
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

function viewIcon(kind:SheetDbViewKind):string {
  return ({ grid:'▦', board:'▥', calendar:'▣', timeline:'⋯', form:'▤' })[kind];
}

function titleFor(kind:SheetDbViewKind):string {
  return `${kind[0]?.toLocaleUpperCase('en-US') ?? ''}${kind.slice(1)}`;
}
</script>

<style scoped>
.sheet-view-bar{display:flex;flex:0 0 auto;align-items:center;justify-content:space-between;gap:8px;overflow-x:auto;border-bottom:1px solid var(--border-default);padding:6px 10px;background:var(--bg-surface)}
.sheet-view-tabs,.sheet-view-actions{display:flex;flex:0 0 auto;align-items:center;gap:5px}
.sheet-view-tabs button,.sheet-view-actions button{border:1px solid transparent;border-radius:7px;padding:6px 9px;color:var(--text-secondary);background:transparent;font-size:12px;white-space:nowrap;cursor:pointer}
.sheet-view-tabs button:hover,.sheet-view-actions button:hover{background:var(--bg-surface-hover)}
.sheet-view-tabs button.active{border-color:var(--border-default);color:var(--text-primary);background:var(--bg-surface-hover);font-weight:600}
.sheet-view-actions{padding-left:8px;border-left:1px solid var(--border-default)}
.sheet-view-actions button:disabled{opacity:.5;cursor:not-allowed}
.sheet-view-actions .sheet-view-danger{color:var(--status-error)}
.sheet-view-create-wrap{position:relative}
.sheet-view-tabs .sheet-view-add{color:var(--accent-primary)}
.sheet-view-menu{position:fixed;z-index:1000;top:0;left:0;box-sizing:border-box;display:flex;width:min(154px,calc(100vw - 16px));max-height:calc(100vh - 16px);flex-direction:column;overflow:auto;border:1px solid var(--border-default);border-radius:8px;padding:4px;background:var(--bg-surface);box-shadow:var(--shadow-md,0 6px 20px rgb(15 23 42 / 14%))}
.sheet-view-menu button{text-align:left}
.sheet-view-dialog-backdrop{position:fixed;z-index:1000;inset:0;display:grid;place-items:center;padding:16px;background:rgb(15 23 42 / 34%)}
.sheet-view-dialog{display:flex;width:min(620px,100%);max-height:min(88vh,760px);flex-direction:column;overflow:hidden;border:1px solid var(--border-default);border-radius:12px;background:var(--bg-surface);box-shadow:var(--shadow-lg,0 18px 48px rgb(15 23 42 / 22%))}
.sheet-view-dialog>header{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;border-bottom:1px solid var(--border-default);padding:15px 17px}
.sheet-view-dialog h2{margin:4px 0 0;font-size:18px;font-weight:600}
.sheet-view-dialog>header button,.sheet-view-dialog footer button,.sheet-view-editor-heading button{border:1px solid var(--border-default);border-radius:6px;padding:6px 9px;color:var(--text-primary);background:var(--bg-surface);font-size:12px}
.sheet-view-eyebrow{color:var(--accent-primary);font-size:10px;font-weight:700;letter-spacing:.1em}
.sheet-view-editor-section{overflow:auto;padding:13px 17px;border-bottom:1px solid var(--border-default)}
.sheet-view-editor-heading{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:8px}
.sheet-view-editor-heading h3{margin:0;font-size:13px}
.sheet-view-editor-heading span,.sheet-view-hint{color:var(--text-secondary);font-size:11px}
.sheet-view-hint{margin:0}
.sheet-view-filter-row,.sheet-view-sort-row{display:flex;align-items:flex-end;gap:8px;margin:8px 0}
.sheet-view-filter-row label{display:flex;min-width:0;flex:1;flex-direction:column;gap:4px;color:var(--text-secondary);font-size:10px}
.sheet-view-filter-row select,.sheet-view-filter-row input,.sheet-view-sort-row select{box-sizing:border-box;min-width:0;width:100%;border:1px solid var(--border-default);border-radius:6px;padding:6px 7px;color:var(--text-primary);background:var(--bg-surface);font-size:12px}
.sheet-view-filter-row .sheet-view-filter-value{flex:1.3}
.sheet-view-sort-row select{flex:1}
.sheet-view-remove{width:28px;height:29px;flex:0 0 auto;border:1px solid var(--border-default);border-radius:6px;color:var(--status-error);background:var(--bg-surface);font-size:16px}
.sheet-view-field-list{display:grid;grid-template-columns:repeat(auto-fit,minmax(155px,1fr));gap:8px 14px}
.sheet-view-field-list label{display:flex;align-items:center;gap:6px;color:var(--text-primary);font-size:12px}
.sheet-view-dialog>footer{display:flex;justify-content:flex-end;gap:8px;padding:12px 17px}
.sheet-view-dialog footer .sheet-view-primary{border-color:var(--accent-primary);color:var(--text-on-accent,white);background:var(--accent-primary)}
@media(max-width:700px){.sheet-view-bar{align-items:flex-start;flex-direction:column}.sheet-view-actions{padding-left:0;border-left:0}.sheet-view-dialog-backdrop{padding:8px}.sheet-view-filter-row{flex-wrap:wrap}.sheet-view-filter-row label{flex:1 1 120px}}
</style>
