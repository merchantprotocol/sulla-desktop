<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <section class="sheet-view-bar" aria-label="Database views">
    <nav class="sheet-view-types" aria-label="View types" role="tablist">
      <button
        v-for="kind in viewKinds"
        :key="kind"
        type="button"
        role="tab"
        :class="{ active:activeKind === kind }"
        :aria-selected="activeKind === kind"
        @click="selectKind(kind)"
      ><span class="sheet-view-type-icon" aria-hidden="true">{{ viewIcon(kind) }}</span>{{ titleFor(kind) }}</button>
    </nav>
    <span class="sheet-view-separator" aria-hidden="true" />
    <div class="sheet-view-saved-wrap">
      <button
        ref="savedViewButton"
        type="button"
        class="sheet-view-saved"
        :class="{ active:selectedView }"
        aria-haspopup="menu"
        :aria-expanded="savedViewMenuOpen"
        @click="toggleSavedViewMenu"
      ><span class="sheet-view-bookmark" aria-hidden="true">▣</span>{{ activeViewName }}<span class="sheet-view-chevron" aria-hidden="true">⌄</span></button>
    </div>
    <span v-for="(filter, index) in activeFilters" :key="`${currentView?.id ?? 'all'}:${index}`" class="sheet-view-filter-chip">
      <span>{{ filterLabel(filter) }}</span>
      <button type="button" :aria-label="`Remove ${filterLabel(filter)} filter`" @click="removeFilter(index)">×</button>
    </span>
    <button type="button" class="sheet-view-filter-action" @click="openEditor">＋ Filter</button>
    <label v-if="activeKind === 'board' && statusColumns.length" class="sheet-view-group">
      <span aria-hidden="true">▦</span><span>Group:</span>
      <select :value="currentView?.groupByColumnId || statusColumns[0]?.id" aria-label="Group Board by status" @change="changeGroupColumn">
        <option v-for="column in statusColumns" :key="column.id" :value="column.id">{{ column.name }}</option>
      </select>
    </label>
    <div class="sheet-view-spacer" />

    <Teleport to="body">
      <div v-if="savedViewMenuOpen" ref="savedViewMenu" class="sheet-view-menu" :style="savedViewMenuPosition" role="menu" aria-label="Saved views">
        <p class="sheet-view-menu-heading">Saved views · {{ sheetName }}</p>
        <button type="button" role="menuitem" :class="{ selected:!selectedView }" @click="selectSavedView('')"><span aria-hidden="true">▦</span>All rows</button>
        <button
          v-for="view in views"
          :key="view.id"
          type="button"
          role="menuitem"
          :class="{ selected:view.id === activeViewId }"
          @click="selectSavedView(view.id)"
        ><span aria-hidden="true">{{ viewIcon(view.kind) }}</span>{{ view.name }}</button>
        <div class="sheet-view-menu-divider" />
        <button type="button" role="menuitem" @click="saveCurrentAsNamed">＋ Save current view as…</button>
        <template v-if="selectedView">
          <button type="button" role="menuitem" @click="renameView">Rename view…</button>
          <button type="button" role="menuitem" class="sheet-view-menu-danger" @click="deleteView">Delete view…</button>
        </template>
      </div>

      <div v-if="editorOpen" class="sheet-view-dialog-backdrop" @click.self="editorOpen = false">
        <section class="sheet-view-dialog" role="dialog" aria-modal="true" aria-labelledby="sheet-view-dialog-title">
          <header>
            <div><span class="sheet-view-eyebrow">VIEW SETTINGS</span><h2 id="sheet-view-dialog-title">{{ editingView?.name || titleFor(editingKind) }} · filters and fields</h2></div>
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
  ephemeralView?:SheetDbView | null;
  applyOperations:SheetViewOperationRunner;
}>();
const emit = defineEmits<{ select:[viewId:string]; 'select-ephemeral':[view:SheetDbView | null] }>();
const viewKinds:readonly SheetDbViewKind[] = ['grid', 'board', 'calendar', 'timeline', 'form'];
const savedViewMenuOpen = ref(false);
const savedViewButton = ref<HTMLButtonElement | null>(null);
const savedViewMenu = ref<HTMLElement | null>(null);
const savedViewMenuPosition = ref({ left:'0px', top:'0px' });
const editorOpen = ref(false);
const nameDialogOpen = ref(false);
const nameDialogTitle = ref('');
const nameDialogInitialName = ref('');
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
const activeViewName = computed(() => selectedView.value?.name ?? 'All rows');
const activeFilters = computed(() => currentView.value?.filters ?? []);
const columns = computed(() => {
  void props.revision;
  const sheetColumns = props.database.schema().tables.find(table => table.sheetId === props.sheetId)?.columns ?? [];
  return columnPolicy.visible(sheetColumns);
});
const statusColumns = computed(() => columns.value.filter(column => column.type === 'status'));
const sheetName = computed(() => props.database.document.sheets.find(sheet => sheet.id === props.sheetId)?.name ?? 'Sheet');

onMounted(() => {
  window.addEventListener('resize', repositionSavedViewMenu);
  window.addEventListener('scroll', repositionSavedViewMenu, true);
});
onBeforeUnmount(() => {
  window.removeEventListener('resize', repositionSavedViewMenu);
  window.removeEventListener('scroll', repositionSavedViewMenu, true);
});

function toggleSavedViewMenu():void {
  savedViewMenuOpen.value = !savedViewMenuOpen.value;
  if (savedViewMenuOpen.value) void nextTick(positionSavedViewMenu);
}

function repositionSavedViewMenu():void {
  if (savedViewMenuOpen.value) positionSavedViewMenu();
}

function positionSavedViewMenu():void {
  const button = savedViewButton.value;
  const menu = savedViewMenu.value;
  if (!button || !menu) return;
  const anchor = button.getBoundingClientRect();
  const bounds = menu.getBoundingClientRect();
  const edge = 8;
  const gap = 4;
  const left = Math.max(edge, Math.min(anchor.left, window.innerWidth - bounds.width - edge));
  const below = window.innerHeight - anchor.bottom - gap - edge;
  const top = below >= bounds.height || anchor.top - gap - edge < bounds.height
    ? anchor.bottom + gap
    : anchor.top - bounds.height - gap;
  savedViewMenuPosition.value = {
    left:`${left}px`,
    top:`${Math.max(edge, Math.min(top, window.innerHeight - bounds.height - edge))}px`,
  };
}

function selectKind(kind:SheetDbViewKind):void {
  savedViewMenuOpen.value = false;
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
  savedViewMenuOpen.value = false;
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
  savedViewMenuOpen.value = false;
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
  savedViewMenuOpen.value = false;
  nameDialogOpen.value = true;
}

function saveNamedView(name:string):void {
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
  const view = selectedView.value;
  savedViewMenuOpen.value = false;
  if (!view || !window.confirm(`Delete the “${view.name}” view?`)) return;
  if (controller.value.remove(view.id)) emit('select', '');
}

function changeGroupColumn(event:Event):void {
  const view = currentView.value;
  const groupByColumnId = (event.target as HTMLSelectElement).value;
  if (!view || !groupByColumnId || groupByColumnId === view.groupByColumnId) return;
  if (selectedView.value) controller.value.save({ ...selectedView.value, groupByColumnId });
  else emit('select-ephemeral', { ...view, groupByColumnId });
}

function removeFilter(filterIndex:number):void {
  const view = selectedView.value;
  if (view) controller.value.removeFilter(view, filterIndex);
}

function filterLabel(filter:SheetDbFilter):string {
  const column = selectedColumn(filter.columnId);
  const operation = ({
    is:'is', 'is-not':'is not', contains:'contains', empty:'is empty', 'not-empty':'is not empty',
    before:'is before', after:'is after', between:'is between', checked:'is', unchecked:'is',
  } as const)[filter.op];
  const value = filter.op === 'empty' || filter.op === 'not-empty' ? '' : ` ${filterValueLabel(filter)}`;
  return `${column?.name ?? 'Field'} ${operation}${value}`;
}

function filterValueLabel(filter:SheetDbFilter):string {
  const column = selectedColumn(filter.columnId);
  if (filter.op === 'checked') return 'Checked';
  if (filter.op === 'unchecked') return 'Unchecked';
  if (column?.type === 'status' && typeof filter.value === 'string') {
    return column.options.statusOptions?.find(option => option.id === filter.value)?.label ?? filter.value;
  }
  if (Array.isArray(filter.value)) return filter.value.join(' – ');
  if (filter.value === undefined || filter.value === null || filter.value === '') return '';
  if (column?.type === 'date' && typeof filter.value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(filter.value)) {
    const date = new Date(`${filter.value}T12:00:00`);
    if (!Number.isNaN(date.getTime())) return new Intl.DateTimeFormat('en-US', { month:'short', day:'numeric' }).format(date);
  }
  return String(filter.value);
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
  return ({ grid:'▦', board:'▥', calendar:'▣', timeline:'↔', form:'▤' })[kind];
}

function titleFor(kind:SheetDbViewKind):string {
  return `${kind[0]?.toLocaleUpperCase('en-US') ?? ''}${kind.slice(1)}`;
}
</script>

<style scoped>
.sheet-view-bar{display:flex;min-height:46px;flex:0 0 auto;align-items:center;gap:8px;overflow-x:auto;border-bottom:1px solid var(--border-default);padding:0 10px;background:var(--bg-page,var(--bg-surface));scrollbar-width:none}
.sheet-view-bar::-webkit-scrollbar{display:none}
.sheet-view-types{display:flex;flex:0 0 auto;gap:0;border:1px solid var(--border-default);border-radius:10px;padding:2px;background:var(--bg-surface)}
.sheet-view-types button{display:flex;height:30px;flex:0 0 auto;align-items:center;gap:6px;border:1px solid transparent;border-radius:8px;padding:0 10px;color:var(--text-secondary);background:transparent;font-size:12px;white-space:nowrap;cursor:pointer}
.sheet-view-types button:hover{color:var(--text-primary)}
.sheet-view-types button.active{border-color:var(--border-default);color:var(--text-primary);background:var(--bg-page,var(--bg-surface));box-shadow:var(--shadow-sm,0 1px 3px rgb(20 31 45 / 8%));font-weight:600}
.sheet-view-type-icon{font-size:14px;line-height:1}
.sheet-view-separator{width:1px;height:20px;flex:0 0 auto;background:var(--border-default)}
.sheet-view-saved-wrap{flex:0 0 auto}
.sheet-view-saved,.sheet-view-filter-action,.sheet-view-group{display:inline-flex;height:32px;flex:0 0 auto;align-items:center;gap:7px;border:1px solid transparent;border-radius:8px;padding:0 10px;color:var(--text-secondary);background:transparent;font-size:12px;white-space:nowrap}
.sheet-view-saved{border-color:var(--border-default);color:var(--text-primary);background:var(--bg-surface);cursor:pointer}
.sheet-view-saved:hover,.sheet-view-filter-action:hover,.sheet-view-group:hover{background:var(--bg-surface-hover)}
.sheet-view-bookmark{color:var(--accent-primary)}
.sheet-view-chevron{margin-left:2px;color:var(--text-secondary)}
.sheet-view-filter-chip{display:inline-flex;height:28px;flex:0 0 auto;align-items:center;gap:3px;border-radius:8px;padding:0 4px 0 10px;color:var(--text-primary);background:color-mix(in srgb,var(--accent-primary) 10%,var(--bg-surface));font-size:12px;white-space:nowrap}
.sheet-view-filter-chip button{display:grid;width:20px;height:20px;place-items:center;border:0;border-radius:5px;color:var(--text-secondary);background:transparent;font-size:16px;line-height:1;cursor:pointer}
.sheet-view-filter-chip button:hover{color:var(--text-primary);background:var(--bg-surface-hover)}
.sheet-view-filter-action{cursor:pointer}
.sheet-view-group{gap:5px;border:1px solid var(--border-default);color:var(--text-secondary);background:var(--bg-surface)}
.sheet-view-group select{max-width:130px;border:0;color:var(--text-primary);background:transparent;font:inherit;cursor:pointer}
.sheet-view-spacer{min-width:8px;flex:1 0 8px}
.sheet-view-menu{position:fixed;z-index:1000;top:0;left:0;box-sizing:border-box;display:flex;width:min(226px,calc(100vw - 16px));max-height:calc(100vh - 16px);flex-direction:column;overflow:auto;border:1px solid var(--border-default);border-radius:10px;padding:5px;background:var(--bg-surface);box-shadow:var(--shadow-md,0 6px 20px rgb(15 23 42 / 14%))}
.sheet-view-menu-heading{margin:4px 8px 6px;color:var(--text-secondary);font-size:10px;font-weight:700;letter-spacing:.08em;text-transform:uppercase}
.sheet-view-menu button{display:flex;min-height:32px;align-items:center;gap:8px;border:0;border-radius:6px;padding:6px 8px;color:var(--text-primary);background:transparent;text-align:left;font-size:12px;cursor:pointer}
.sheet-view-menu button:hover,.sheet-view-menu button.selected{background:var(--bg-surface-hover)}
.sheet-view-menu button>span:first-child{width:16px;color:var(--text-secondary);text-align:center}
.sheet-view-menu .sheet-view-menu-divider{height:1px;flex:0 0 auto;margin:4px 5px;background:var(--border-default)}
.sheet-view-menu .sheet-view-menu-danger{color:var(--status-error)}
.sheet-view-dialog-backdrop{position:fixed;z-index:12000;inset:0;display:grid;place-items:center;overflow:auto;padding:16px;background:rgb(15 23 42 / 34%)}
.sheet-view-dialog{display:flex;width:min(620px,100%);max-height:min(88vh,760px);flex-direction:column;overflow-y:auto;border:1px solid var(--border-default);border-radius:12px;background:var(--bg-surface);box-shadow:var(--shadow-lg,0 18px 48px rgb(15 23 42 / 22%))}
.sheet-view-dialog>header{position:sticky;z-index:1;top:0;display:flex;flex:0 0 auto;align-items:flex-start;justify-content:space-between;gap:16px;border-bottom:1px solid var(--border-default);padding:15px 17px;background:var(--bg-surface)}
.sheet-view-dialog h2{margin:4px 0 0;font-size:18px;font-weight:600}
.sheet-view-dialog>header button,.sheet-view-dialog footer button,.sheet-view-editor-heading button{border:1px solid var(--border-default);border-radius:6px;padding:6px 9px;color:var(--text-primary);background:var(--bg-surface);font-size:12px;cursor:pointer}
.sheet-view-eyebrow{color:var(--accent-primary);font-size:10px;font-weight:700;letter-spacing:.1em}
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
.sheet-view-dialog>footer{position:sticky;z-index:1;bottom:0;display:flex;flex:0 0 auto;justify-content:flex-end;gap:8px;border-top:1px solid var(--border-default);padding:12px 17px;background:var(--bg-surface)}
.sheet-view-dialog footer .sheet-view-primary{border-color:var(--accent-primary);color:var(--text-on-accent,white);background:var(--accent-primary)}
@media(max-width:700px){.sheet-view-bar{align-items:flex-start;flex-direction:column;padding:7px 10px}.sheet-view-types{max-width:100%;overflow-x:auto}.sheet-view-dialog-backdrop{padding:8px}.sheet-view-filter-row{flex-wrap:wrap}.sheet-view-filter-row label{flex:1 1 120px}}
</style>
