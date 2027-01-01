<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <section ref="panelRoot" class="database-grid-panel" tabindex="-1" aria-label="Typed spreadsheet grid">
    <header class="database-grid-toolbar">
      <div class="database-grid-heading">
        <span class="database-live-dot" />
        <strong>{{ table?.columns.length || 0 }} typed columns</strong>
        <span>{{ rows.length }} {{ rows.length === 1 ? 'row' : 'rows' }}</span>
      </div>
      <div class="database-grid-actions">
        <button type="button" @click="openAddColumnFromClick">＋ Add column</button>
        <button type="button" @click="ui.addRow()">＋ Add row</button>
      </div>
    </header>

    <div class="database-table-scroll">
      <table class="database-table">
        <thead>
          <tr>
            <th class="database-expand-head" aria-label="Open row details" />
            <th v-for="column in columns" :key="column.id" class="database-column-head">
              <div class="database-column-heading">
                <span class="database-column-icon"><SheetDatabaseTypeIcon :type="column.type" :size="13" /></span>
                <span class="database-column-name">{{ column.name }}</span>
                <button type="button" :aria-label="`Column options for ${column.name}`" @click="menuColumnId = menuColumnId === column.id ? '' : column.id">⌄</button>
                <div v-if="menuColumnId === column.id" class="database-column-menu" role="menu">
                  <span class="database-menu-label">Change type</span>
                  <button v-for="item in columnTypes" :key="item.type" type="button" role="menuitem" @click="changeColumnType(column, item.type)"><SheetDatabaseTypeIcon :type="item.type" :size="14" />{{ item.label }}</button>
                  <button type="button" role="menuitem" @click="openColumnConfig(column, column.type)">Rename column…</button>
                  <button v-if="column.type === 'status'" type="button" role="menuitem" @click="openColumnConfig(column, 'status')">Edit status options…</button>
                  <button v-if="column.type === 'date'" type="button" role="menuitem" @click="openColumnConfig(column, 'date')">Date settings…</button>
                  <button v-if="column.type === 'link'" type="button" role="menuitem" @click="openColumnConfig(column, 'link')">Choose linked sheet…</button>
                  <button v-if="column.type === 'rollup'" type="button" role="menuitem" @click="openColumnConfig(column, 'rollup')">Configure rollup…</button>
                  <button class="database-danger" type="button" role="menuitem" @click="deleteColumn(column)">Delete column</button>
                </div>
              </div>
            </th>
            <th class="database-add-head"><button type="button" aria-label="Add column" @click="openAddColumnFromClick">＋</button></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in rows" :key="row.rowId">
            <td class="database-expand-cell">
              <button type="button" :aria-label="`Open row ${row.rowIndex + 1}`" title="Open row details" @click="openRow(sheetId, row.rowId)">↗</button>
              <span>{{ row.rowIndex + 1 }}</span>
            </td>
            <td v-for="column in columns" :key="column.id" class="database-cell" :class="{ 'database-cell-editing':isEditing(row.rowId, column.id), 'database-cell-selected':isSelectedCell(row.rowId, column.id) }">
              <SheetDatabaseCellEditor
                v-if="!column.readOnly && isEditing(row.rowId, column.id)"
                :column="column"
                :value="row.values[column.id]"
                :database="database"
                @commit="saveCell(row.rowId, column, $event)"
                @cancel="cancelCell"
              />
              <button v-else type="button" class="database-cell-hit-area" :aria-disabled="column.readOnly" @click.capture="selectCell(row, column)" @click="editCell(row.rowId, column.id)">
                <SheetDatabaseCellView :column="displayColumns.get(column.id) ?? column" :value="row.values[column.id]" :row="row" :columns="columns" @open-row="(sheetId, rowId) => openCellRow(row, column, sheetId, rowId)" />
              </button>
            </td>
            <td class="database-add-cell" />
          </tr>
          <tr v-if="rows.length === 0" class="database-empty-row"><td :colspan="columns.length + 2">This sheet is ready for typed records. Add a row to begin.</td></tr>
        </tbody>
      </table>
    </div>

    <Teleport to="body">
      <section
        v-if="showAddColumn"
        ref="addColumnPopover"
        class="database-add-column-popover"
        role="dialog"
        aria-label="Add column"
        :style="addColumnPopoverStyle"
        @keydown.esc.stop.prevent="closeDialog"
      >
        <header class="database-popover-header"><span class="database-eyebrow">NEW COLUMN</span></header>
        <label class="database-form-field">
          <span>Column name</span>
          <input ref="newColumnInput" v-model="newColumnName" maxlength="120" placeholder="Column name" />
        </label>
        <div class="database-type-list" aria-label="Column type">
          <button v-for="item in columnTypes" :key="item.type" type="button" :class="{ selected:newColumnType === item.type }" :aria-pressed="newColumnType === item.type" @click="newColumnType = item.type">
            <span class="database-type-icon-tile"><SheetDatabaseTypeIcon :type="item.type" :size="15" /></span>
            <span class="database-type-copy"><b>{{ item.label }}</b><small>{{ item.hint }}</small></span>
            <span v-if="newColumnType === item.type" class="database-type-selected" aria-hidden="true">✓</span>
          </button>
        </div>

        <section v-if="effectiveType === 'link'" class="database-link-target-picker">
          <span class="database-link-picker-label">{{ linkPrompt }}</span>
          <div class="database-link-target-segments" role="group" aria-label="Link target sheet">
            <button v-for="target in targetSheets" :key="target.id" type="button" :class="{ selected:linkTargetSheetId === target.id }" :aria-pressed="linkTargetSheetId === target.id" @click="linkTargetSheetId = target.id">{{ target.name }}</button>
            <button type="button" class="database-another-file" disabled title="Links currently stay within this workbook">Another file…</button>
          </div>
          <p class="database-two-way-note">Also add a <b>{{ currentSheetName }}</b> column to <b>{{ selectedTargetName }}</b>, so the link works both ways.</p>
          <label class="database-check-line"><input v-model="allowMultiple" type="checkbox" /> Allow more than one linked row</label>
        </section>

        <footer class="database-dialog-footer">
          <button type="button" @click="closeDialog">Cancel</button>
          <button type="button" class="database-primary" :disabled="!dialogValid" @click="saveDialog">Add column</button>
        </footer>
      </section>
    </Teleport>

    <div v-if="configColumn" class="database-dialog-backdrop" @click.self="closeDialog">
      <section class="database-column-dialog" role="dialog" aria-modal="true" aria-label="Column settings" @keydown.esc.stop.prevent="closeDialog">
        <header class="database-dialog-header">
          <div>
            <span class="database-eyebrow">COLUMN SETTINGS</span>
            <h2>{{ configColumn.name }}</h2>
          </div>
          <button type="button" aria-label="Close" @click="closeDialog">×</button>
        </header>
        <label class="database-form-field">
          <span>Column name</span>
          <input v-model="newColumnName" maxlength="120" placeholder="Column name" />
        </label>

        <div v-if="effectiveType === 'status'" class="database-config-box">
          <h3>Status options</h3>
          <div v-for="(option, index) in statusOptionsDraft" :key="option.id" class="database-status-option-editor">
            <input v-model="option.label" :aria-label="`Status option ${index + 1}`" maxlength="60" />
            <input v-model="option.color" :aria-label="`Color for ${option.label}`" type="color" />
            <button type="button" :aria-label="`Remove ${option.label}`" @click="statusOptionsDraft.splice(index, 1)">×</button>
          </div>
          <button class="database-add-option" type="button" @click="addStatusOption">＋ Add option</button>
        </div>

        <section v-if="effectiveType === 'link'" class="database-link-target-picker">
          <span class="database-link-picker-label">{{ linkPrompt }}</span>
          <div class="database-link-target-segments" role="group" aria-label="Link target sheet">
            <button v-for="target in targetSheets" :key="target.id" type="button" :class="{ selected:linkTargetSheetId === target.id }" :aria-pressed="linkTargetSheetId === target.id" @click="linkTargetSheetId = target.id">{{ target.name }}</button>
            <button type="button" class="database-another-file" disabled title="Links currently stay within this workbook">Another file…</button>
          </div>
          <p class="database-two-way-note">Also add a <b>{{ currentSheetName }}</b> column to <b>{{ selectedTargetName }}</b>, so the link works both ways.</p>
          <label class="database-check-line"><input v-model="allowMultiple" type="checkbox" /> Allow more than one linked row</label>
        </section>

        <template v-if="effectiveType === 'rollup'">
          <label class="database-form-field"><span>Link column</span><select v-model="rollupLinkColumnId"><option value="">Choose a link…</option><option v-for="column in linkColumns" :key="column.id" :value="column.id">{{ column.name }}</option></select></label>
          <label class="database-form-field"><span>Value column</span><select v-model="rollupTargetColumnId"><option value="">Choose a target column…</option><option v-for="column in rollupTargetColumns" :key="column.id" :value="column.id">{{ column.name }}</option></select></label>
          <label class="database-form-field"><span>Calculate</span><select v-model="rollupAggregate"><option v-for="aggregate in rollupAggregates" :key="aggregate" :value="aggregate">{{ aggregateLabel(aggregate) }}</option></select></label>
        </template>

        <label v-if="effectiveType === 'currency'" class="database-form-field"><span>Currency</span><select v-model="currency"><option v-for="code in currencyCodes" :key="code" :value="code">{{ code }}</option></select></label>
        <label v-if="effectiveType === 'date'" class="database-check-line"><input v-model="withTime" type="checkbox" /> Include time of day</label>
        <label v-if="effectiveType === 'contact'" class="database-form-field"><span>Contact type</span><select v-model="contactKind"><option value="either">Phone or email</option><option value="phone">Phone</option><option value="email">Email</option></select></label>

        <footer class="database-dialog-footer">
          <button type="button" @click="closeDialog">Cancel</button>
          <button type="button" class="database-primary" :disabled="!dialogValid" @click="saveDialog">Save changes</button>
        </footer>
      </section>
    </div>

    <SheetDatabaseRowCard
      v-if="openedRowId"
      :database="database"
      :sheet-id="openedSheetId"
      :row-id="openedRowId"
      :sheets="sheets"
      :actor="actor"
      :revision="revision"
      :apply-operations="applyOperations"
      @close="closeRow"
      @open-sheet="openLinkedSheetRow"
    />
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';

import SheetDatabaseCellEditor from './SheetDatabaseCellEditor.vue';
import SheetDatabaseCellView from './SheetDatabaseCellView.vue';
import SheetDatabaseRowCard from './SheetDatabaseRowCard.vue';
import SheetDatabaseTypeIcon from './SheetDatabaseTypeIcon.vue';
import type { SheetDatabaseCellEdit } from './SheetDatabaseCellEditHistory';
import { SheetDatabaseCellPresenter } from './SheetDatabaseCellPresenter';
import type { SheetDatabaseCellSelection } from './SheetDatabaseCellPresenter';
import { SheetDatabaseUiController } from './SheetDatabaseUiController';

import type {
  SheetDatabase,
  SheetDbActor,
  SheetDbCellValue,
  SheetDbColumn,
  SheetDbColumnOptions,
  SheetDbColumnType,
  SheetDbOperation,
  SheetDbRow,
  SheetDbStatusOption,
} from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { SheetSummary } from '@pkg/shared/spreadsheet/SpreadsheetContracts';

const props = defineProps<{
  database:SheetDatabase;
  sheetId:string;
  sheets:readonly SheetSummary[];
  actor:SheetDbActor;
  revision:number;
  applyOperations:(operations:readonly SheetDbOperation[]) => boolean;
}>();
const emit = defineEmits<{
  'cell-edit':[edit:SheetDatabaseCellEdit];
  'selection-change':[selection:SheetDatabaseCellSelection];
  'open-sheet':[sheetId:string, rowId:string];
}>();
const columnTypes:readonly { type:SheetDbColumnType; label:string; hint:string }[] = [
  { type:'text', label:'Text', hint:'Names, notes, anything' }, { type:'number', label:'Number', hint:'Counts, hours, measurements' },
  { type:'currency', label:'Currency', hint:'Prices and totals, in USD' }, { type:'status', label:'Status', hint:'Coloured options, like Quoted or Done' },
  { type:'person', label:'Person or agent', hint:'Someone from Crew, or Sulla' }, { type:'date', label:'Date', hint:'Due dates; shows on Calendar and Timeline' },
  { type:'link', label:'Link to another sheet', hint:'Point at a row in Customers or Crew' }, { type:'rollup', label:'Rollup', hint:'Sum or count from linked rows' },
  { type:'files', label:'Files', hint:'Photos and PDFs from your Files' }, { type:'checkbox', label:'Checkbox', hint:'Yes or no' },
  { type:'url', label:'Web link', hint:'A URL' }, { type:'contact', label:'Phone or email', hint:'Tap to call or write' },
];
const rollupAggregates:NonNullable<SheetDbColumnOptions['rollupAggregate']>[] = ['count', 'sum', 'avg', 'min', 'max', 'list'];
const currencyCodes = ['USD', 'CAD', 'EUR', 'GBP', 'AUD', 'NZD', 'JPY'];
const showAddColumn = ref(false);
const menuColumnId = ref('');
const newColumnName = ref('');
const newColumnType = ref<SheetDbColumnType>('link');
const linkTargetSheetId = ref('');
const allowMultiple = ref(true);
const currency = ref('USD');
const contactKind = ref<NonNullable<SheetDbColumnOptions['contactKind']>>('either');
const withTime = ref(false);
const rollupLinkColumnId = ref('');
const rollupTargetColumnId = ref('');
const rollupAggregate = ref<NonNullable<SheetDbColumnOptions['rollupAggregate']>>('count');
const statusOptionsDraft = ref<SheetDbStatusOption[]>([]);
const configColumn = ref<SheetDbColumn | undefined>();
const configType = ref<SheetDbColumnType>('text');
const activeEdit = ref<{ rowId:string; columnId:string } | undefined>();
const panelRoot = ref<HTMLElement>();
const addColumnAnchor = ref<HTMLElement>();
const addColumnPopover = ref<HTMLElement>();
const newColumnInput = ref<HTMLInputElement>();
const addColumnPopoverStyle = ref<Record<string, string>>({});
const selectedCell = ref<{ rowId:string; columnId:string }>();
const openedSheetId = ref('');
const openedRowId = ref('');

const ui = computed(() => {
  void props.revision;
  return new SheetDatabaseUiController(props.database, props.sheetId, props.actor, props.applyOperations, edit => emit('cell-edit', edit));
});
const table = computed(() => { void props.revision; return props.database.schema().tables.find(candidate => candidate.sheetId === props.sheetId); });
const columns = computed(() => ui.value.columns());
const presenter = new SheetDatabaseCellPresenter();
const displayColumns = computed(() => new Map(columns.value.map(column => [column.id, presenter.displayColumn(props.database, column)] as const)));
const rows = computed(() => ui.value.rows());
const targetSheets = computed(() => props.sheets.filter(sheet => sheet.id !== props.sheetId && !sheet.readOnly && !sheet.name.startsWith('_sulla_')));
const currentSheetName = computed(() => props.sheets.find(sheet => sheet.id === props.sheetId)?.name ?? 'this sheet');
const selectedTargetName = computed(() => targetSheets.value.find(sheet => sheet.id === linkTargetSheetId.value)?.name ?? 'the selected sheet');
const linkPrompt = computed(() => currentSheetName.value === 'Jobs' ? 'Link each job to a row in' : 'Link each row to a row in');
const linkColumns = computed(() => columns.value.filter(column => column.type === 'link'));
const rollupTargetColumns = computed(() => {
  const link = linkColumns.value.find(column => column.id === rollupLinkColumnId.value);
  const target = props.database.schema().tables.find(candidate => candidate.sheetId === link?.options.linkTargetSheetId);
  return target?.columns ?? [];
});
const effectiveType = computed(() => configColumn.value ? configType.value : newColumnType.value);
const dialogValid = computed(() => {
  if (!newColumnName.value.trim()) return false;
  if (effectiveType.value === 'link' && !linkTargetSheetId.value) return false;
  if (effectiveType.value === 'rollup' && (!rollupLinkColumnId.value || !rollupTargetColumnId.value)) return false;
  return true;
});

function isEditing(rowId:string, columnId:string):boolean { return activeEdit.value?.rowId === rowId && activeEdit.value.columnId === columnId; }
function isSelectedCell(rowId:string, columnId:string):boolean { return selectedCell.value?.rowId === rowId && selectedCell.value.columnId === columnId; }
function selectCell(row:SheetDbRow, column:SheetDbColumn):void {
  selectedCell.value = { rowId:row.rowId, columnId:column.id };
  const columnIndex = columns.value.findIndex(candidate => candidate.id === column.id);
  const address = `${columnAddress(columnIndex + 1)}${row.rowIndex + 1}`;
  emit('selection-change', presenter.selection(address, column, row.values[column.id], props.database));
}
function columnAddress(index:number):string {
  let remainder = index;
  let address = '';
  while (remainder > 0) {
    const digit = (remainder - 1) % 26;
    address = String.fromCharCode(65 + digit) + address;
    remainder = Math.floor((remainder - 1) / 26);
  }
  return address;
}
function openCellRow(row:SheetDbRow, column:SheetDbColumn, sheetId:string, rowId:string):void {
  selectCell(row, column);
  openRow(sheetId, rowId);
}
function editCell(rowId:string, columnId:string):void {
  if (columns.value.find(column => column.id === columnId)?.readOnly) return;
  activeEdit.value = { rowId, columnId };
}
function saveCell(rowId:string, column:SheetDbColumn, value:SheetDbCellValue):void { if (ui.value.updateCell(rowId, column, value)) closeEditor(); }
function cancelCell():void { closeEditor(); }
function closeEditor():void {
  activeEdit.value = undefined;
  // Keep keyboard focus on the typed grid so Cmd+Z reaches the typed-cell history instead of Univer's hidden editor.
  void nextTick(() => panelRoot.value?.focus({ preventScroll:true }));
}
function openRow(sheetId:string, rowId:string):void {
  if (!sheetId || !rowId || !props.database.getRow(sheetId, rowId)) return;
  openedSheetId.value = sheetId;
  openedRowId.value = rowId;
  activeEdit.value = undefined;
}
function closeRow():void { openedRowId.value = ''; openedSheetId.value = ''; activeEdit.value = undefined; }
function openLinkedSheetRow(sheetId:string, rowId:string):void { closeRow(); emit('open-sheet', sheetId, rowId); }
function aggregateLabel(value:NonNullable<SheetDbColumnOptions['rollupAggregate']>):string { return value === 'avg' ? 'Average' : value === 'list' ? 'List values' : value.charAt(0).toUpperCase() + value.slice(1); }

function openAddColumnFromClick(event:Event):void {
  const anchor = event.currentTarget;
  if (anchor instanceof HTMLElement) openAddColumn(anchor);
}
function openAddColumn(anchor:HTMLElement):void {
  configColumn.value = undefined;
  addColumnAnchor.value = anchor;
  newColumnName.value = 'Site contact';
  newColumnType.value = 'link';
  linkTargetSheetId.value = targetSheets.value[0]?.id ?? '';
  allowMultiple.value = true;
  showAddColumn.value = true;
}
function positionAddColumnPopover():void {
  const anchor = addColumnAnchor.value;
  const popover = addColumnPopover.value;
  if (!anchor || !popover || window.matchMedia('(max-width: 480px)').matches) {
    addColumnPopoverStyle.value = {};
    return;
  }
  const anchorRect = anchor.getBoundingClientRect();
  const popoverRect = popover.getBoundingClientRect();
  const width = Math.min(540, window.innerWidth - 16);
  const left = Math.max(8, Math.min(anchorRect.right - width, window.innerWidth - width - 8));
  const top = Math.max(8, Math.min(anchorRect.bottom + 8, window.innerHeight - popoverRect.height - 8));
  addColumnPopoverStyle.value = { top:`${top}px`, left:`${left}px`, width:`${width}px` };
}
function onPopoverPointerDown(event:PointerEvent):void {
  const target = event.target;
  if (target instanceof Node && (addColumnPopover.value?.contains(target) || addColumnAnchor.value?.contains(target))) return;
  closeDialog();
}
function removePopoverListeners():void {
  document.removeEventListener('pointerdown', onPopoverPointerDown, true);
  window.removeEventListener('resize', positionAddColumnPopover);
  window.removeEventListener('scroll', positionAddColumnPopover, true);
}

watch(showAddColumn, async opened => {
  removePopoverListeners();
  if (!opened) return;
  document.addEventListener('pointerdown', onPopoverPointerDown, true);
  window.addEventListener('resize', positionAddColumnPopover);
  window.addEventListener('scroll', positionAddColumnPopover, true);
  await nextTick();
  positionAddColumnPopover();
  newColumnInput.value?.focus({ preventScroll:true });
  newColumnInput.value?.select();
}, { flush:'post' });
onBeforeUnmount(removePopoverListeners);

function openColumnConfig(column:SheetDbColumn, type:SheetDbColumnType):void {
  configColumn.value = column;
  newColumnName.value = column.name;
  configType.value = type;
  statusOptionsDraft.value = (column.options.statusOptions ?? []).map(option => ({ ...option }));
  linkTargetSheetId.value = column.options.linkTargetSheetId ?? '';
  allowMultiple.value = column.options.allowMultiple ?? true;
  rollupLinkColumnId.value = column.options.rollupLinkColumnId ?? linkColumns.value[0]?.id ?? '';
  rollupTargetColumnId.value = column.options.rollupTargetColumnId ?? '';
  rollupAggregate.value = column.options.rollupAggregate ?? 'count';
  withTime.value = column.options.withTime ?? false;
  menuColumnId.value = '';
}
function addStatusOption():void { statusOptionsDraft.value.push({ id:globalThis.crypto.randomUUID(), label:'New option', color:'#3b82f6' }); }
function statusDefaults():SheetDbStatusOption[] {
  return [
    { id:globalThis.crypto.randomUUID(), label:'New', color:'#64748b' },
    { id:globalThis.crypto.randomUUID(), label:'In progress', color:'#0ea5e9' },
    { id:globalThis.crypto.randomUUID(), label:'Done', color:'#22a06b' },
  ];
}
function columnOptions(type:SheetDbColumnType):SheetDbColumnOptions {
  if (type === 'status') return { statusOptions:statusOptionsDraft.value.length ? statusOptionsDraft.value : statusDefaults() };
  if (type === 'currency') return { currency:currency.value, decimals:2 };
  if (type === 'date') return { withTime:withTime.value };
  if (type === 'link') return { linkTargetSheetId:linkTargetSheetId.value, allowMultiple:allowMultiple.value };
  if (type === 'rollup') return { rollupLinkColumnId:rollupLinkColumnId.value, rollupTargetColumnId:rollupTargetColumnId.value, rollupAggregate:rollupAggregate.value };
  if (type === 'contact') return { contactKind:contactKind.value };
  return {};
}
function saveDialog():void {
  const options = columnOptions(effectiveType.value);
  const name = newColumnName.value.trim();
  const needsTargetTable = effectiveType.value === 'link'
    && !props.database.schema().tables.some(table => table.sheetId === linkTargetSheetId.value);
  if (needsTargetTable) {
    const linkColumn = { name, type:effectiveType.value, options };
    const linkOperation:SheetDbOperation = configColumn.value
      ? { op:'update-column', sheetId:props.sheetId, columnId:configColumn.value.id, patch:linkColumn }
      : { op:'add-column', sheetId:props.sheetId, column:linkColumn };
    const saved = props.applyOperations([{ op:'make-table', sheetId:linkTargetSheetId.value }, linkOperation]);
    if (saved) closeDialog();
    return;
  }
  const saved = configColumn.value
    ? ui.value.updateColumn(configColumn.value.id, { name, type:effectiveType.value, options })
    : Boolean(name) && ui.value.addColumn({ name, type:effectiveType.value, options });
  if (saved) closeDialog();
}
function changeColumnType(column:SheetDbColumn, type:SheetDbColumnType):void {
  menuColumnId.value = '';
  if (type === 'status' || type === 'date' || type === 'link' || type === 'rollup') { openColumnConfig({ ...column, type }, type); return; }
  ui.value.updateColumn(column.id, { type, options:columnOptions(type) });
}
function deleteColumn(column:SheetDbColumn):void { menuColumnId.value = ''; if (window.confirm(`Delete the ${column.name} column and its values?`)) ui.value.deleteColumn(column.id); }
function closeDialog():void { showAddColumn.value = false; configColumn.value = undefined; newColumnName.value = ''; newColumnType.value = 'text'; }
</script>

<style scoped>
.database-grid-panel{position:absolute;inset:0;display:flex;min-width:0;min-height:0;flex-direction:column;color:var(--text-primary);background:var(--bg-surface)}
.database-grid-toolbar{display:flex;flex:0 0 auto;align-items:center;justify-content:space-between;gap:14px;border-bottom:1px solid var(--border-default);padding:9px 14px}
.database-grid-heading,.database-grid-actions{display:flex;align-items:center;gap:10px}.database-grid-heading{font-size:12px}.database-grid-heading span:last-child{color:var(--text-secondary)}
.database-live-dot{width:8px;height:8px;border-radius:50%;background:var(--status-success,#22a06b)}
.database-grid-actions button,.database-column-heading>button,.database-add-head button,.database-expand-cell button{border:1px solid var(--border-default);border-radius:6px;padding:5px 8px;color:var(--text-primary);background:var(--bg-surface);font-size:12px;cursor:pointer}
.database-grid-actions button:hover,.database-column-heading>button:hover,.database-add-head button:hover,.database-expand-cell button:hover{background:var(--bg-surface-hover)}
.database-table-scroll{flex:1 1 auto;min-height:0;overflow:auto}.database-table{width:max-content;min-width:100%;border-collapse:separate;border-spacing:0;font-size:13px}
.database-table th,.database-table td{position:relative;min-width:150px;max-width:280px;border-right:1px solid var(--border-default);border-bottom:1px solid var(--border-default);padding:8px 10px;text-align:left;vertical-align:middle}
.database-table th{position:sticky;z-index:2;top:0;background:var(--bg-surface-hover);font-weight:600}.database-table th:first-child,.database-table td:first-child{position:sticky;z-index:1;left:0;min-width:48px;max-width:48px;background:var(--bg-surface)}.database-table th:first-child{z-index:3;background:var(--bg-surface-hover)}
.database-expand-head,.database-expand-cell{width:48px}.database-expand-cell{display:flex;align-items:center;gap:5px;color:var(--text-secondary);font-size:10px}.database-expand-cell button{padding:2px 5px}.database-column-heading{position:relative;display:flex;align-items:center;gap:7px;min-width:125px}.database-column-icon{display:inline-grid;width:19px;height:19px;flex:0 0 auto;place-items:center;border-radius:5px;color:var(--text-secondary);background:var(--bg-surface);font-size:10px}.database-column-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.database-column-heading>button{margin-left:auto;padding:1px 5px;color:var(--text-secondary)}.database-add-head,.database-add-cell{min-width:42px!important;width:42px}.database-column-menu{position:absolute;z-index:10;top:calc(100% + 7px);left:0;display:flex;width:224px;max-height:360px;flex-direction:column;overflow:auto;border:1px solid var(--border-default);border-radius:9px;padding:5px;background:var(--bg-surface);box-shadow:var(--shadow-md,0 8px 28px rgb(15 23 42 / 16%))}.database-column-menu button{border:0;border-radius:5px;padding:7px 8px;color:var(--text-primary);background:transparent;text-align:left;font-size:12px;cursor:pointer}.database-column-menu button:hover{background:var(--bg-surface-hover)}.database-menu-label{padding:6px 8px;color:var(--text-secondary);font-size:10px;text-transform:uppercase;letter-spacing:.08em}.database-column-menu .database-danger{margin-top:4px;border-top:1px solid var(--border-default);color:var(--status-error)}
.database-grid-panel:focus{outline:none}.database-cell{padding:5px 8px!important}.database-cell-hit-area{display:block;width:100%;min-height:28px;border:0;border-radius:5px;padding:4px 5px;color:inherit;background:transparent;text-align:left;cursor:text}.database-cell-hit-area:hover{background:var(--bg-surface-hover)}.database-cell-editing{min-width:190px!important;background:var(--bg-surface-hover)}.database-empty-row td{text-align:center;color:var(--text-secondary);padding:25px}
.database-dialog-backdrop{position:absolute;z-index:20;inset:0;display:grid;place-items:center;padding:18px;background:rgb(18 25 36 / 28%);backdrop-filter:blur(4px)}.database-column-dialog{display:flex;width:min(560px,100%);max-height:min(760px,calc(100% - 20px));flex-direction:column;overflow:auto;border:1px solid var(--border-default);border-radius:14px;padding:18px;background:var(--bg-surface);box-shadow:var(--shadow-lg,0 24px 70px rgb(15 23 42 / 25%))}.database-dialog-header{display:flex;align-items:flex-start;justify-content:space-between;margin-bottom:12px}.database-dialog-header h2{margin:5px 0 0;font-size:20px;font-weight:600}.database-dialog-header>button{border:1px solid var(--border-default);border-radius:8px;padding:4px 10px;color:var(--text-secondary);background:var(--bg-surface);font-size:22px;cursor:pointer}.database-eyebrow{color:var(--text-secondary);font-size:10px;font-weight:700;letter-spacing:.13em}.database-form-field{display:flex;flex-direction:column;gap:6px;margin:10px 0;color:var(--text-secondary);font-size:12px}.database-form-field input,.database-form-field select,.database-status-option-editor input:not([type=color]){min-width:0;border:1px solid var(--border-default);border-radius:7px;padding:8px;color:var(--text-primary);background:var(--bg-surface);font:inherit}.database-form-field small{color:var(--text-secondary)}.database-check-line{display:flex;align-items:center;gap:7px;margin-top:6px}.database-config-box{margin-top:10px;border:1px solid var(--border-default);border-radius:9px;padding:11px}.database-config-box h3{margin:0 0 9px;font-size:13px}.database-status-option-editor{display:flex;align-items:center;gap:8px;margin:6px 0}.database-status-option-editor input:not([type=color]){flex:1}.database-status-option-editor input[type=color]{width:30px;height:30px;border:0;background:transparent}.database-status-option-editor button,.database-add-option{border:0;border-radius:6px;padding:6px;color:var(--text-secondary);background:var(--bg-surface-hover);cursor:pointer}.database-add-option{margin-top:6px}.database-dialog-footer{display:flex;justify-content:flex-end;gap:8px;margin-top:16px;border-top:1px solid var(--border-default);padding-top:12px}.database-dialog-footer button{border:1px solid var(--border-default);border-radius:7px;padding:7px 11px;color:var(--text-primary);background:var(--bg-surface);cursor:pointer}.database-dialog-footer .database-primary{border-color:var(--accent-primary);color:var(--text-on-accent,white);background:var(--accent-primary);font-weight:600}

.database-add-head button{width:100%;height:100%;border:0;padding:0;color:var(--text-secondary);background:transparent;font-size:16px}
.database-add-head button:hover{color:var(--text-primary);background:var(--bg-surface-hover)}
.database-cell-selected{box-shadow:inset 0 0 0 2px var(--accent-primary);z-index:1}
.database-cell-selected .database-cell-hit-area{border-radius:2px}
.database-column-menu button{display:flex;align-items:center;gap:8px}
.database-add-column-popover{position:fixed;z-index:1200;top:8px;left:8px;box-sizing:border-box;display:flex;width:min(540px,calc(100vw - 16px));max-height:calc(100dvh - 16px);flex-direction:column;overflow:auto;border:1px solid var(--border-default);border-radius:11px;padding:10px;color:var(--text-primary);background:var(--bg-surface);box-shadow:var(--shadow-lg,0 18px 46px rgb(15 23 42 / 22%))}
.database-popover-header{flex:0 0 auto;margin:2px 2px 7px}
.database-add-column-popover .database-form-field{margin:4px 0 8px}
.database-add-column-popover .database-form-field>span,.database-link-picker-label{color:var(--text-secondary);font-size:11px}
.database-add-column-popover .database-form-field input{box-sizing:border-box;width:100%;height:34px;padding:7px 9px}
.database-type-list{display:grid;grid-template-columns:1fr 1fr;gap:2px;max-height:min(440px,calc(100dvh - 340px));overflow:auto;margin:0 -2px;padding:0 2px}
.database-type-list button{display:flex;min-width:0;align-items:flex-start;gap:10px;border:1px solid transparent;border-radius:8px;padding:7px 8px;color:var(--text-primary);background:transparent;text-align:left;cursor:pointer}
.database-type-list button:hover,.database-type-list button.selected{border-color:var(--border-default);background:var(--bg-surface-hover)}
.database-type-icon-tile{display:grid;width:26px;height:26px;flex:0 0 auto;place-items:center;border:1px solid var(--border-default);border-radius:7px;color:var(--text-secondary);background:var(--bg-surface)}
.database-type-copy{display:flex;min-width:0;flex:1;flex-direction:column;gap:2px;padding-top:1px}
.database-type-copy b{font-size:12px;font-weight:500;line-height:1.35}
.database-type-copy small{color:var(--text-secondary);font-size:11px;line-height:1.35}
.database-type-selected{flex:0 0 auto;color:var(--accent-primary);font-size:12px}
.database-link-target-picker{display:flex;flex:0 0 auto;flex-direction:column;gap:6px;margin:4px 0 6px;border-radius:9px;padding:8px 10px;background:var(--bg-surface-hover)}
.database-link-target-segments{display:flex;flex-wrap:wrap;gap:5px}
.database-link-target-segments button{min-height:26px;border:1px solid var(--border-default);border-radius:7px;padding:3px 9px;color:var(--text-secondary);background:var(--bg-surface);font-size:11px;cursor:pointer}
.database-link-target-segments button.selected{border-color:var(--border-focus);box-shadow:inset 0 0 0 1px var(--border-focus);color:var(--text-primary);font-weight:600}
.database-link-target-segments button:disabled{opacity:.75;cursor:not-allowed}
.database-two-way-note{margin:0;color:var(--text-secondary);font-size:11px;line-height:1.4}
.database-two-way-note b{color:var(--text-primary);font-weight:500}
.database-link-target-picker .database-check-line{margin:1px 0 0;color:var(--text-secondary);font-size:11px}
.database-link-target-picker .database-check-line input{margin:0}
.database-add-column-popover .database-dialog-footer{flex:0 0 auto;margin-top:5px;padding-top:9px}
.database-add-column-popover .database-dialog-footer button{font-size:12px}
.database-add-column-popover .database-primary:disabled{opacity:.5;cursor:not-allowed}

@media (max-width:650px){.database-grid-toolbar{align-items:flex-start;flex-direction:column;gap:8px;padding:9px 10px}.database-grid-actions{width:100%}.database-grid-actions button{flex:1}.database-table th,.database-table td{min-width:130px;padding:7px 8px}.database-table th:first-child,.database-table td:first-child{min-width:42px;max-width:42px}.database-dialog-backdrop{position:fixed;z-index:100;padding:10px;background:rgb(18 25 36 / 30%)}.database-column-dialog{max-height:calc(100% - 12px);padding:14px}}
@media (max-width:480px){.database-add-column-popover{top:auto!important;right:8px!important;bottom:8px;left:8px!important;width:auto!important;max-height:calc(100dvh - 16px);border-radius:14px}.database-type-list{grid-template-columns:1fr;max-height:min(360px,calc(100dvh - 360px))}}
</style>
