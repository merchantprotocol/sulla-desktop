<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <section ref="panelRoot" class="database-grid-panel" tabindex="-1" aria-label="Typed spreadsheet grid" @keydown.capture="onGridKeydown">
    <div class="database-table-scroll">
      <table class="database-table">
        <thead :class="{ 'database-table-head-frozen':freezeHeader }">
          <tr>
            <th class="database-expand-head" aria-label="Open row details" />
            <th v-for="column in columns" :key="column.id" class="database-column-head">
              <div class="database-column-heading">
                <span class="database-column-icon"><SheetDatabaseTypeIcon :type="column.type" :size="13" /></span>
                <span class="database-column-name">{{ column.name }}</span>
                <button type="button" :aria-label="`Column options for ${column.name}`" @click.stop="toggleColumnMenu(column, $event)">⌄</button>
              </div>
            </th>
            <th class="database-add-head"><button type="button" aria-label="Add column" @click="openAddColumnFromClick">＋</button></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in rows" :key="row.rowId">
            <td class="database-expand-cell">
              <div class="database-row-gutter">
                <span>{{ row.rowIndex + 1 }}</span>
                <button type="button" :aria-label="`Row actions for ${row.rowIndex + 1}`" title="Row actions" @click.stop="toggleRowMenu(row, $event)">···</button>
              </div>
            </td>
            <td v-for="column in columns" :key="column.id" class="database-cell" :class="{ 'database-cell-editing':isEditing(row.rowId, column.id), 'database-cell-selected':isSelectedCell(row.rowId, column.id), 'database-cell-find-match':isFindMatch(row.rowId, column.id), 'database-cell-find-active':isActiveFindMatch(row.rowId, column.id) }">
              <div
                class="database-cell-hit-area"
                role="gridcell"
                :aria-selected="isSelectedCell(row.rowId, column.id)"
                :tabindex="isSelectedCell(row.rowId, column.id) ? 0 : -1"
                :data-grid-row="row.rowIndex"
                :data-grid-column="column.lastKnownIndex ?? 0"
                @click="activateCell(row, column)"
              >
              <SheetDatabaseCellEditor
                v-if="!column.readOnly && isEditing(row.rowId, column.id)"
                :column="column"
                :value="row.values[column.id]"
                :database="rawDatabase"
                :actor="actor"
                :files-data-source="filesDataSource"
                :collection-id="collectionId"
                :initial-text="initialEditText"
                @commit="saveCell(row.rowId, column, $event)"
                @update="saveCell(row.rowId, column, $event, true)"
                @cancel="cancelCell"
                @navigate="onCellNavigate"
                @new-status-option="addStatusOptionToColumn(column, $event)"
              />
              <SheetDatabaseCellView
                v-else
                :column="displayColumns.get(column.id) ?? column"
                :value="row.values[column.id]"
                :row="row"
                :columns="columns"
                :cell-style="cellStyle(row, column)"
                @select-cell="selectCell(row, column)"
                @open-row="(targetSheetId, rowId) => openCellRow(row, column, targetSheetId, rowId)"
                @toggle-checkbox="toggleCheckbox(row, column, $event)"
              />
              <button v-if="!isEditing(row.rowId, column.id) && !column.readOnly && isLinkableCell(column)" class="database-cell-edit-trigger" type="button" :aria-label="`Edit ${column.name}`" @click.stop="editCell(row.rowId, column.id)">✎</button>
              </div>
            </td>
            <td class="database-add-cell" />
          </tr>
          <tr v-if="rows.length === 0" class="database-empty-row"><td :colspan="columns.length + 2">This sheet is ready for typed records. Add a row to begin.</td></tr>
        </tbody>
        <tfoot>
          <tr><td :colspan="columns.length + 2" class="database-add-row-cell"><button type="button" class="database-add-row-footer" @click="addRowAndFocus">＋ Add row</button></td></tr>
        </tfoot>
      </table>
    </div>

    <Teleport to="body">
      <div v-if="menuColumn" ref="columnMenuRoot" class="database-column-menu" role="menu" :style="columnMenuStyle" @keydown.esc.stop.prevent="closeColumnMenu">
        <button type="button" role="menuitem" @click="openColumnConfig(menuColumn, menuColumn.type)">Rename column…</button>
        <button type="button" role="menuitem" @click="openColumnConfig(menuColumn, menuColumn.type)">Column settings…</button>
        <button type="button" role="menuitem" @click="sortColumn(menuColumn, 'asc')">Sort A → Z</button>
        <button type="button" role="menuitem" @click="sortColumn(menuColumn, 'desc')">Sort Z → A</button>
        <button type="button" role="menuitem" @click="filterColumn(menuColumn)">Filter…</button>
        <button class="database-danger" type="button" role="menuitem" @click="requestDeleteColumn(menuColumn)">Delete column</button>
        <span class="database-menu-label">Change type</span>
        <button v-for="item in columnTypes" :key="item.type" type="button" role="menuitem" @click="changeColumnType(menuColumn, item.type)"><SheetDatabaseTypeIcon :type="item.type" :size="14" />{{ item.label }}</button>
      </div>
      <div v-if="menuRow" ref="rowMenuRoot" class="database-row-gutter-menu" role="menu" :style="rowMenuStyle" @keydown.esc.stop.prevent="closeRowMenu">
        <button type="button" role="menuitem" @click="openMenuRow">Open card</button>
        <button class="database-danger" type="button" role="menuitem" @click="deleteRow(menuRow)">Delete row</button>
      </div>
    </Teleport>

    <SpreadsheetConfirmDialog
      :open="Boolean(pendingDeleteColumn)"
      title="Delete column?"
      :message="pendingDeleteColumn ? `Delete the ${pendingDeleteColumn.name} column and its values? This can be undone.` : ''"
      confirm-label="Delete column"
      @confirm="confirmDeleteColumn"
      @cancel="pendingDeleteColumn = undefined"
    />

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
        <div class="database-popover-header"><span class="database-eyebrow">NEW COLUMN</span></div>
        <label class="database-form-field">
          <span>Column name</span>
          <input ref="newColumnInput" v-model="newColumnName" maxlength="120" placeholder="Column name" @keydown.enter.prevent="saveDialog" />
        </label>
        <div class="database-type-list" aria-label="Column type">
          <button v-for="item in columnTypes" :key="item.type" type="button" :class="{ selected:newColumnType === item.type }" :aria-pressed="newColumnType === item.type" @click="newColumnType = item.type">
            <span class="database-type-icon-tile"><SheetDatabaseTypeIcon :type="item.type" :size="15" /></span>
            <span class="database-type-copy"><b>{{ item.label }}</b><small>{{ item.hint }}</small></span>
            <span v-if="newColumnType === item.type" class="database-type-selected" aria-hidden="true">✓</span>
          </button>
        </div>

        <section v-if="effectiveType === 'link'" class="database-link-target-picker">
          <template v-if="targetSheets.length">
            <span class="database-link-picker-label">{{ linkPrompt }}</span>
            <div class="database-link-target-segments" role="group" aria-label="Link target sheet">
              <button v-for="target in targetSheets" :key="target.id" type="button" :class="{ selected:linkTargetSheetId === target.id }" :aria-pressed="linkTargetSheetId === target.id" @click="linkTargetSheetId = target.id">{{ target.name }}</button>
              <button type="button" class="database-another-file" disabled title="Links currently stay within this workbook">Another file…</button>
            </div>
            <p class="database-two-way-note">Also add a <b>{{ currentSheetName }}</b> column to <b>{{ selectedTargetName }}</b>, so the link works both ways.</p>
            <label class="database-check-line"><input v-model="allowMultiple" type="checkbox" /> Allow more than one linked row</label>
          </template>
          <template v-else>
            <span class="database-link-picker-label">Link columns need a second sheet to target.</span>
            <button type="button" class="database-add-sheet-cta" @click="emit('create-sheet')">＋ Add sheet</button>
          </template>
        </section>

        <section v-if="effectiveType === 'status'" class="database-inline-column-options"><div class="database-inline-column-title">Status options</div><span>New · In progress · Done</span><small>Edit or add statuses from the column menu.</small></section>
        <label v-if="effectiveType === 'currency'" class="database-form-field"><span>Currency</span><select v-model="currency"><option v-for="code in currencyCodes" :key="code" :value="code">{{ code }}</option></select></label>
        <label v-if="effectiveType === 'date'" class="database-check-line"><input v-model="withTime" type="checkbox" /> Include time of day</label>
        <label v-if="effectiveType === 'contact'" class="database-form-field"><span>Contact type</span><select v-model="contactKind"><option value="either">Phone or email</option><option value="phone">Phone</option><option value="email">Email</option></select></label>
        <section v-if="effectiveType === 'rollup'" class="database-inline-column-options">
          <template v-if="linkColumns.length">
            <label class="database-form-field"><span>Link column</span><select v-model="rollupLinkColumnId"><option value="">Choose a link…</option><option v-for="column in linkColumns" :key="column.id" :value="column.id">{{ column.name }}</option></select></label>
            <label class="database-form-field"><span>Target property</span><select v-model="rollupTargetColumnId"><option value="">Choose a target column…</option><option v-for="column in rollupTargetColumns" :key="column.id" :value="column.id">{{ column.name }}</option></select></label>
            <label class="database-form-field"><span>Aggregation</span><select v-model="rollupAggregate"><option v-for="aggregate in rollupAggregates" :key="aggregate" :value="aggregate">{{ aggregateLabel(aggregate) }}</option></select></label>
          </template>
          <p v-else class="database-two-way-note">Add a Link column first, then choose its target property and aggregation.</p>
        </section>

        <footer class="database-dialog-footer">
          <button type="button" @click="closeDialog">Cancel</button>
          <button type="button" class="database-primary" :disabled="!dialogValid" @click="saveDialog">Add column</button>
        </footer>
      </section>
    </Teleport>

    <div v-if="configColumn" class="database-dialog-backdrop" @click.self="closeDialog">
      <section class="database-column-dialog" role="dialog" aria-modal="true" aria-label="Column settings" @keydown.esc.stop.prevent="closeDialog">
        <div class="database-dialog-header">
          <div>
            <span class="database-eyebrow">COLUMN SETTINGS</span>
            <h2>{{ configColumn.name }}</h2>
          </div>
          <button type="button" aria-label="Close" @click="closeDialog">×</button>
        </div>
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

        <section v-if="effectiveType === 'link' && targetSheets.length" class="database-link-target-picker">
          <span class="database-link-picker-label">{{ linkPrompt }}</span>
          <div class="database-link-target-segments" role="group" aria-label="Link target sheet">
            <button v-for="target in targetSheets" :key="target.id" type="button" :class="{ selected:linkTargetSheetId === target.id }" :aria-pressed="linkTargetSheetId === target.id" @click="linkTargetSheetId = target.id">{{ target.name }}</button>
            <button type="button" class="database-another-file" disabled title="Links currently stay within this workbook">Another file…</button>
          </div>
          <p class="database-two-way-note">Also add a <b>{{ currentSheetName }}</b> column to <b>{{ selectedTargetName }}</b>, so the link works both ways.</p>
          <label class="database-check-line"><input v-model="allowMultiple" type="checkbox" /> Allow more than one linked row</label>
        </section>

        <template v-if="effectiveType === 'rollup' && linkColumns.length">
          <label class="database-form-field"><span>Link column</span><select v-model="rollupLinkColumnId"><option value="">Choose a link…</option><option v-for="column in linkColumns" :key="column.id" :value="column.id">{{ column.name }}</option></select></label>
          <label class="database-form-field"><span>Value column</span><select v-model="rollupTargetColumnId"><option value="">Choose a target column…</option><option v-for="column in rollupTargetColumns" :key="column.id" :value="column.id">{{ column.name }}</option></select></label>
          <label class="database-form-field"><span>Calculate</span><select v-model="rollupAggregate"><option v-for="aggregate in rollupAggregates" :key="aggregate" :value="aggregate">{{ aggregateLabel(aggregate) }}</option></select></label>
        </template>
        <p v-if="effectiveType === 'rollup' && !linkColumns.length" class="database-two-way-note">Add a Link column first, then configure its target property and aggregation.</p>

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
      :database="rawDatabase"
      :sheet-id="openedSheetId"
      :row-id="openedRowId"
      :collection-id="collectionId"
      :workbook-path="workbookPath"
      :files-data-source="filesDataSource"
      :sheets="sheets"
      :actor="actor"
      :revision="revision"
      :initial-docked="openedSheetId !== sheetId"
      :source-sheet-id="sheetId"
      :apply-operations="applyOperations"
      @close="closeRow"
      @open-sheet="openLinkedSheetRow"
    />
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, toRaw, watch } from 'vue';

import SheetDatabaseCellEditor from './SheetDatabaseCellEditor.vue';
import SheetDatabaseCellView from './SheetDatabaseCellView.vue';
import SheetDatabaseRowCard from './SheetDatabaseRowCard.vue';
import SheetDatabaseTypeIcon from './SheetDatabaseTypeIcon.vue';
import SpreadsheetConfirmDialog from '../SpreadsheetConfirmDialog.vue';
import type { SheetDatabaseCellEdit } from './SheetDatabaseCellEditHistory';
import { SheetDatabaseCellPresenter } from './SheetDatabaseCellPresenter';
import { SheetDatabaseUiController } from './SheetDatabaseUiController';
import { SpreadsheetDatabaseSelectionPresenter } from '../chrome/SpreadsheetDatabaseSelectionPresenter';
import type { SpreadsheetDatabaseFindResult, SpreadsheetDatabaseGridCommandTarget } from '../chrome/SpreadsheetDocumentMenuContracts';
import { SheetDatabaseCellValueParser } from './editors/SheetDatabaseCellValueParser';
import { SheetDatabaseGridKeyboardController } from './editors/SheetDatabaseGridKeyboardController';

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
import type { SpreadsheetCellStyle } from '@pkg/shared/spreadsheet/SpreadsheetContracts';
import type { SpreadsheetDatabaseSelection } from '../SpreadsheetEditorController';
import type { FilesDataSource } from '../../types';

const props = withDefaults(defineProps<{
  database:SheetDatabase;
  sheetId:string;
  collectionId?:string;
  workbookPath?:string;
  filesDataSource?:FilesDataSource;
  sheets:readonly SheetSummary[];
  actor:SheetDbActor;
  revision:number;
  applyOperations:(operations:readonly SheetDbOperation[]) => boolean;
  freezeHeader?:boolean;
  findQuery?:string;
}>(), { freezeHeader:true, findQuery:'' });
const emit = defineEmits<{
  'cell-edit':[edit:SheetDatabaseCellEdit];
  'selection-change':[selection:SpreadsheetDatabaseSelection];
  'open-sheet':[sheetId:string, rowId:string];
  'create-sheet':[];
  'sort-column':[columnId:string, direction:'asc' | 'desc'];
  'filter-column':[columnId:string];
}>();
const columnTypes:readonly { type:SheetDbColumnType; label:string; hint:string }[] = [
  { type:'text', label:'Text', hint:'Names, notes, anything' }, { type:'number', label:'Number', hint:'Counts, hours, measurements' },
  { type:'currency', label:'Currency', hint:'Prices and totals, in USD' }, { type:'status', label:'Status', hint:'Colour-coded choices defined for this column' },
  { type:'person', label:'Person or agent', hint:'A person or agent from your workspace' }, { type:'date', label:'Date', hint:'Due dates; shows on Calendar and Timeline' },
  { type:'link', label:'Link to another sheet', hint:'Point at a row in another sheet' }, { type:'rollup', label:'Rollup', hint:'Sum or count from linked rows' },
  { type:'files', label:'Files', hint:'Photos and PDFs from your Files' }, { type:'checkbox', label:'Checkbox', hint:'Yes or no' },
  { type:'url', label:'Web link', hint:'A URL' }, { type:'contact', label:'Phone or email', hint:'Tap to call or write' },
];
const rollupAggregates:NonNullable<SheetDbColumnOptions['rollupAggregate']>[] = ['count', 'sum', 'avg', 'min', 'max', 'list'];
const currencyCodes = ['USD', 'CAD', 'EUR', 'GBP', 'AUD', 'NZD', 'JPY'];
const showAddColumn = ref(false);
const menuColumn = ref<SheetDbColumn>();
const menuRow = ref<SheetDbRow>();
const pendingDeleteColumn = ref<SheetDbColumn>();
const columnMenuStyle = ref<Record<string, string>>({});
const rowMenuStyle = ref<Record<string, string>>({});
const newColumnName = ref('');
const newColumnType = ref<SheetDbColumnType>('text');
const linkTargetSheetId = ref('');
const allowMultiple = ref(true);
const currency = ref('USD');
const contactKind = ref<NonNullable<SheetDbColumnOptions['contactKind']>>('either');
const withTime = ref(false);
const rollupLinkColumnId = ref('');
const rollupTargetColumnId = ref('');
const rollupAggregate = ref<NonNullable<SheetDbColumnOptions['rollupAggregate']>>('count');
const statusOptionsDraft = ref<SheetDbStatusOption[]>([]);
const configColumn = ref<SheetDbColumn>();
const configType = ref<SheetDbColumnType>('text');
const activeEdit = ref<{ rowId:string; columnId:string }>();
const initialEditText = ref<string>();
const panelRoot = ref<HTMLElement>();
const columnMenuRoot = ref<HTMLElement>();
const rowMenuRoot = ref<HTMLElement>();
const addColumnAnchor = ref<HTMLElement>();
const columnMenuAnchor = ref<HTMLElement>();
const rowMenuAnchor = ref<HTMLElement>();
const addColumnPopover = ref<HTMLElement>();
const newColumnInput = ref<HTMLInputElement>();
const addColumnPopoverStyle = ref<Record<string, string>>({});
const selectedCell = ref<{ rowId:string; columnId:string }>();
const openedSheetId = ref('');
const openedRowId = ref('');
const findQueryState = ref(props.findQuery);
const activeFindIndex = ref(-1);

const rawDatabase = computed(() => toRaw(props.database));
const ui = computed(() => {
  void props.revision;
  return new SheetDatabaseUiController(rawDatabase.value, props.sheetId, props.actor, props.applyOperations, edit => emit('cell-edit', edit));
});
const columns = computed(() => ui.value.columns());
const presenter = new SheetDatabaseCellPresenter();
const selectionPresenter = new SpreadsheetDatabaseSelectionPresenter();
const cellValueParser = new SheetDatabaseCellValueParser();
const keyboardController = new SheetDatabaseGridKeyboardController();
const displayColumns = computed(() => new Map(columns.value.map(column => [column.id, presenter.displayColumn(rawDatabase.value, column)] as const)));
const rows = computed(() => ui.value.rows());
const targetSheets = computed(() => props.sheets.filter(sheet => sheet.id !== props.sheetId && !sheet.readOnly && !sheet.name.startsWith('_sulla_')));
const currentSheetName = computed(() => props.sheets.find(sheet => sheet.id === props.sheetId)?.name ?? 'this sheet');
const selectedTargetName = computed(() => targetSheets.value.find(sheet => sheet.id === linkTargetSheetId.value)?.name ?? 'the selected sheet');
const linkPrompt = 'Link each row to a row in';
const linkColumns = computed(() => columns.value.filter(column => column.type === 'link'));
const rollupTargetColumns = computed(() => {
  const link = linkColumns.value.find(column => column.id === rollupLinkColumnId.value);
  const target = rawDatabase.value.schema().tables.find(candidate => candidate.sheetId === link?.options.linkTargetSheetId);
  return target?.columns ?? [];
});
const effectiveType = computed(() => configColumn.value ? configType.value : newColumnType.value);
const dialogValid = computed(() => {
  if (!newColumnName.value.trim()) return false;
  if (effectiveType.value === 'link' && !linkTargetSheetId.value) return false;
  if (effectiveType.value === 'rollup' && (!linkColumns.value.length || !rollupLinkColumnId.value || !rollupTargetColumnId.value)) return false;
  return true;
});
const findMatches = computed(() => {
  const query = findQueryState.value.trim().toLocaleLowerCase('en-US');
  if (!query) return [];
  const matches:{ rowId:string; columnId:string }[] = [];
  for (const row of rows.value) {
    for (const column of columns.value) {
      const text = presenter.text(row.values[column.id], column, rawDatabase.value, cellStyle(row, column));
      if (text.toLocaleLowerCase('en-US').includes(query)) matches.push({ rowId:row.rowId, columnId:column.id });
    }
  }
  return matches;
});
const findMatchKeys = computed(() => new Set(findMatches.value.map(match => cellKey(match.rowId, match.columnId))));
const activeFindMatch = computed(() => findMatches.value[activeFindIndex.value] ?? undefined);

watch(() => props.findQuery, query => { findQueryState.value = query; activeFindIndex.value = query.trim() ? 0 : -1; }, { immediate:true });
onMounted(() => {
  document.addEventListener('pointerdown', onOutsideMenuPointerDown, true);
  window.addEventListener('resize', onMenuViewportChange);
  window.addEventListener('scroll', onMenuViewportChange, true);
});
onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onOutsideMenuPointerDown, true);
  window.removeEventListener('resize', onMenuViewportChange);
  window.removeEventListener('scroll', onMenuViewportChange, true);
  removePopoverListeners();
});

function isEditing(rowId:string, columnId:string):boolean { return activeEdit.value?.rowId === rowId && activeEdit.value.columnId === columnId; }
function isSelectedCell(rowId:string, columnId:string):boolean { return selectedCell.value?.rowId === rowId && selectedCell.value.columnId === columnId; }
function selectCell(row:SheetDbRow, column:SheetDbColumn, focus = true):void {
  selectedCell.value = { rowId:row.rowId, columnId:column.id };
  emit('selection-change', selectionPresenter.present(row, column, rawDatabase.value, props.sheetId));
  if (focus) void nextTick(() => focusCell(row, column));
}
function focusCell(row:SheetDbRow, column:SheetDbColumn):void {
  const selector = '[data-grid-row="' + row.rowIndex + '"][data-grid-column="' + (column.lastKnownIndex ?? 0) + '"]';
  panelRoot.value?.querySelector<HTMLElement>(selector)?.focus({ preventScroll:true });
}
function cellStyle(row:SheetDbRow, column:SheetDbColumn):SpreadsheetCellStyle | undefined {
  return rawDatabase.value.document.readCell(props.sheetId, { row:row.rowIndex, col:column.lastKnownIndex ?? 0 }).style;
}
function cellKey(rowId:string, columnId:string):string { return rowId + '\\u001f' + columnId; }
function isFindMatch(rowId:string, columnId:string):boolean { return findMatchKeys.value.has(cellKey(rowId, columnId)); }
function isActiveFindMatch(rowId:string, columnId:string):boolean {
  return activeFindMatch.value?.rowId === rowId && activeFindMatch.value.columnId === columnId;
}
function isLinkableCell(column:SheetDbColumn):boolean { return column.type === 'link' || column.type === 'url' || column.type === 'contact'; }

function activateCell(row:SheetDbRow, column:SheetDbColumn):void {
  selectCell(row, column, false);
  if (column.readOnly || column.type === 'rollup') return;
  if (column.type === 'checkbox') {
    const value = row.values[column.id];
    toggleCheckbox(row, column, value?.type !== 'checkbox' || !value.checked);
    return;
  }
  if (isLinkableCell(column)) return;
  startEdit(row.rowId, column.id);
}
function editCell(rowId:string, columnId:string):void {
  const row = rows.value.find(candidate => candidate.rowId === rowId);
  const column = columns.value.find(candidate => candidate.id === columnId);
  if (!row || !column) return;
  selectCell(row, column, false);
  startEdit(rowId, columnId);
}
function startEdit(rowId:string, columnId:string, initialText?:string):void {
  const column = columns.value.find(candidate => candidate.id === columnId);
  const row = rows.value.find(candidate => candidate.rowId === rowId);
  if (!column || !row || column.readOnly || column.type === 'rollup') return;
  if (column.type === 'checkbox') {
    const current = row.values[column.id];
    toggleCheckbox(row, column, current?.type !== 'checkbox' || !current.checked);
    return;
  }
  initialEditText.value = initialText;
  activeEdit.value = { rowId, columnId };
}
function toggleCheckbox(row:SheetDbRow, column:SheetDbColumn, checked:boolean):void {
  if (column.readOnly || column.type !== 'checkbox') return;
  selectCell(row, column);
  ui.value.updateCell(row.rowId, column, { type:'checkbox', checked });
}
function saveCell(rowId:string, column:SheetDbColumn, value:SheetDbCellValue, keepOpen = false):void {
  const current = rows.value.find(row => row.rowId === rowId)?.values[column.id];
  if (sameCellValue(current, value)) {
    if (!keepOpen) closeEditor();
    return;
  }
  if (ui.value.updateCell(rowId, column, value) && !keepOpen) closeEditor();
}
function sameCellValue(left:SheetDbCellValue | undefined, right:SheetDbCellValue):boolean {
  const current = left ?? { type:'empty' as const };
  if (current.type === 'empty') return right.type === 'empty' || right.type === 'checkbox' && !right.checked || right.type === 'link' && !right.rowIds.length || right.type === 'files' && !right.paths.length;
  return JSON.stringify(current) === JSON.stringify(right);
}
function cancelCell():void { closeEditor(); }
function closeEditor():void {
  activeEdit.value = undefined;
  initialEditText.value = undefined;
  void nextTick(() => focusGrid());
}
function openCellRow(row:SheetDbRow, column:SheetDbColumn, targetSheetId:string, rowId:string):void {
  selectCell(row, column);
  openRow(targetSheetId, rowId);
}
function openRow(sheetId:string, rowId:string):void {
  if (!sheetId || !rowId || !rawDatabase.value.getRow(sheetId, rowId)) return;
  openedSheetId.value = sheetId;
  openedRowId.value = rowId;
  activeEdit.value = undefined;
}
function closeRow():void { openedRowId.value = ''; openedSheetId.value = ''; activeEdit.value = undefined; }
function openLinkedSheetRow(sheetId:string, rowId:string):void { closeRow(); emit('open-sheet', sheetId, rowId); }
function aggregateLabel(value:NonNullable<SheetDbColumnOptions['rollupAggregate']>):string {
  return value === 'avg' ? 'Average' : value === 'list' ? 'List values' : value.charAt(0).toUpperCase() + value.slice(1);
}

function onGridKeydown(event:KeyboardEvent):void {
  const target = event.target;
  if (target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A'].includes(target.tagName))) return;
  const row = selectedRow();
  const column = selectedColumn();
  if (event.key === 'Enter' && !event.shiftKey && !activeEdit.value && row && column && rows.value.findIndex(candidate => candidate.rowId === row.rowId) === rows.value.length - 1) {
    event.preventDefault();
    event.stopPropagation();
    addRowAndFocus();
    return;
  }
  const state = { selected:Boolean(row && column), editing:Boolean(activeEdit.value), readOnly:Boolean(column?.readOnly || column?.type === 'rollup') };
  keyboardController.handle(event, state, {
    move:(rowDelta, columnDelta, wrapColumns, addAtEnd) => moveSelection(rowDelta, columnDelta, wrapColumns, addAtEnd),
    edit:initialText => row && column ? startEdit(row.rowId, column.id, initialText) : undefined,
    clear:() => { clearSelectedCell(); },
    cancel:() => cancelCell(),
    commitAndMove:(rowDelta, columnDelta) => moveSelection(rowDelta, columnDelta),
  });
}
function selectedRow():SheetDbRow | undefined { return rows.value.find(row => row.rowId === selectedCell.value?.rowId); }
function selectedColumn():SheetDbColumn | undefined { return columns.value.find(column => column.id === selectedCell.value?.columnId); }
function moveSelection(rowDelta:number, columnDelta:number, wrapColumns = false, addAtEnd = false):void {
  const row = selectedRow();
  const column = selectedColumn();
  if (!row || !column || !rows.value.length || !columns.value.length) return;
  let rowIndex = rows.value.findIndex(candidate => candidate.rowId === row.rowId);
  let columnIndex = columns.value.findIndex(candidate => candidate.id === column.id);
  if (columnDelta) {
    columnIndex += columnDelta;
    if (columnIndex < 0) {
      if (!wrapColumns) return;
      rowIndex -= 1;
      columnIndex = columns.value.length - 1;
    }
    else if (columnIndex >= columns.value.length) {
      if (!wrapColumns) return;
      rowIndex += 1;
      columnIndex = 0;
    }
  }
  rowIndex += rowDelta;
  if (rowIndex >= rows.value.length) { if (addAtEnd) addRowAndFocus(); return; }
  if (rowIndex < 0) return;
  const targetRow = rows.value[rowIndex];
  const targetColumn = columns.value[Math.max(0, Math.min(columns.value.length - 1, columnIndex))];
  if (targetRow && targetColumn) selectCell(targetRow, targetColumn);
}
function onCellNavigate(rowDelta:number, columnDelta:number, wrapColumns:boolean, addAtEnd:boolean):void { moveSelection(rowDelta, columnDelta, wrapColumns, addAtEnd); }
function addRowAndFocus():boolean {
  if (!ui.value.addRow()) return false;
  void focusNewRow();
  return true;
}
async function focusNewRow():Promise<void> {
  await nextTick();
  const row = rows.value.at(-1);
  const column = columns.value.find(candidate => !candidate.readOnly && candidate.type !== 'rollup') ?? columns.value[0];
  if (!row || !column) { focusGrid(); return; }
  selectCell(row, column, false);
  startEdit(row.rowId, column.id);
  await nextTick();
  const element = panelRoot.value?.querySelector<HTMLElement>('[data-grid-row="' + row.rowIndex + '"][data-grid-column="' + (column.lastKnownIndex ?? 0) + '"]');
  element?.scrollIntoView({ behavior:'smooth', block:'nearest', inline:'nearest' });
}
function clearSelectedCell():boolean {
  const row = selectedRow();
  const column = selectedColumn();
  if (!row || !column || column.readOnly || column.type === 'rollup') return false;
  const saved = ui.value.updateCell(row.rowId, column, { type:'empty' });
  if (saved) closeEditor();
  return saved;
}
function deleteSelectedRow():boolean {
  const row = selectedRow();
  return row ? deleteRow(row) : false;
}
function deleteRow(row:SheetDbRow):boolean {
  closeRowMenu();
  const oldIndex = rows.value.findIndex(candidate => candidate.rowId === row.rowId);
  const removed = ui.value.deleteRow(row.rowId);
  if (!removed) return false;
  if (selectedCell.value?.rowId === row.rowId) selectedCell.value = undefined;
  void nextTick(() => {
    const replacement = rows.value[Math.min(oldIndex, rows.value.length - 1)];
    const column = columns.value.find(candidate => !candidate.readOnly && candidate.type !== 'rollup') ?? columns.value[0];
    if (replacement && column) selectCell(replacement, column);
    else focusGrid();
  });
  return true;
}
function deleteSelectedColumn():void {
  const column = selectedColumn();
  if (column) requestDeleteColumn(column);
}
function requestDeleteColumn(column:SheetDbColumn):void {
  menuColumn.value = undefined;
  pendingDeleteColumn.value = column;
}
function confirmDeleteColumn():void {
  const column = pendingDeleteColumn.value;
  pendingDeleteColumn.value = undefined;
  if (!column || !ui.value.deleteColumn(column.id)) return;
  selectedCell.value = undefined;
  void nextTick(() => {
    const row = rows.value[0];
    const next = columns.value[0];
    if (row && next) selectCell(row, next);
  });
}
function openSelectedColumnSettings():void {
  const column = selectedColumn();
  if (column) openColumnConfig(column, column.type);
}
function commitFormulaBarValue(rawValue:string):boolean {
  const row = selectedRow();
  const column = selectedColumn();
  if (!row || !column || column.readOnly || column.type === 'rollup') return false;
  const value = cellValueParser.parse(rawValue, column, rawDatabase.value);
  return value ? ui.value.updateCell(row.rowId, column, value) : false;
}
function copySelectedCell():string | null {
  const row = selectedRow();
  const column = selectedColumn();
  if (!row || !column) return null;
  const cell = rawDatabase.value.document.readCell(props.sheetId, { row:row.rowIndex, col:column.lastKnownIndex ?? 0 });
  if (cell.formula !== undefined) return '=' + cell.formula;
  return presenter.text(row.values[column.id], column, rawDatabase.value, cell.style);
}
function cutSelectedCell():string | null {
  const column = selectedColumn();
  if (!column || column.readOnly || column.type === 'rollup') return null;
  const copied = copySelectedCell();
  if (copied === null) return null;
  return clearSelectedCell() ? copied : null;
}
function pasteText(text:string):boolean { return commitFormulaBarValue(text); }
function setFindQuery(query:string):SpreadsheetDatabaseFindResult {
  findQueryState.value = query;
  activeFindIndex.value = query.trim() && findMatches.value.length ? 0 : -1;
  return getFindResult();
}
function stepFind(delta:1 | -1):SpreadsheetDatabaseFindResult {
  const total = findMatches.value.length;
  if (!total) { activeFindIndex.value = -1; return getFindResult(); }
  activeFindIndex.value = activeFindIndex.value < 0
    ? (delta > 0 ? 0 : total - 1)
    : (activeFindIndex.value + delta + total) % total;
  const match = findMatches.value[activeFindIndex.value];
  const row = rows.value.find(candidate => candidate.rowId === match.rowId);
  const column = columns.value.find(candidate => candidate.id === match.columnId);
  if (row && column) {
    selectCell(row, column);
    void nextTick(() => panelRoot.value?.querySelector<HTMLElement>('[data-grid-row="' + row.rowIndex + '"][data-grid-column="' + (column.lastKnownIndex ?? 0) + '"]')?.scrollIntoView({ behavior:'smooth', block:'nearest', inline:'nearest' }));
  }
  return getFindResult();
}
function getFindResult():SpreadsheetDatabaseFindResult {
  return { total:findMatches.value.length, activeIndex:findMatches.value.length ? activeFindIndex.value : -1 };
}
function focusGrid():void { panelRoot.value?.focus({ preventScroll:true }); }

const commandTarget:SpreadsheetDatabaseGridCommandTarget = {
  addRowAndFocus,
  openAddColumn,
  clearSelectedCell,
  deleteSelectedRow,
  deleteSelectedColumn,
  openSelectedColumnSettings,
  commitFormulaBarValue,
  copySelectedCell,
  cutSelectedCell,
  pasteText,
  setFindQuery,
  stepFind,
  focusGrid,
};
defineExpose(commandTarget);

function openAddColumnFromClick(event:Event):void {
  const anchor = event.currentTarget;
  if (anchor instanceof HTMLElement) openAddColumnPopover(anchor);
}
function openAddColumn():void {
  const anchor = panelRoot.value?.querySelector<HTMLElement>('.database-add-head button');
  if (anchor) openAddColumnPopover(anchor);
}
function openAddColumnPopover(anchor:HTMLElement):void {
  closeColumnMenu();
  closeRowMenu();
  activeEdit.value = undefined;
  configColumn.value = undefined;
  addColumnAnchor.value = anchor;
  newColumnName.value = '';
  newColumnType.value = 'text';
  linkTargetSheetId.value = targetSheets.value[0]?.id ?? '';
  allowMultiple.value = true;
  currency.value = 'USD';
  contactKind.value = 'either';
  withTime.value = false;
  rollupLinkColumnId.value = linkColumns.value[0]?.id ?? '';
  rollupTargetColumnId.value = '';
  rollupAggregate.value = 'count';
  statusOptionsDraft.value = [];
  showAddColumn.value = true;
}
function positionAddColumnPopover():void {
  const anchor = addColumnAnchor.value;
  const popover = addColumnPopover.value;
  if (!anchor || !popover || window.matchMedia('(max-width: 480px)').matches) { addColumnPopoverStyle.value = {}; return; }
  const anchorRect = anchor.getBoundingClientRect();
  const popoverRect = popover.getBoundingClientRect();
  const width = Math.min(540, window.innerWidth - 16);
  const left = Math.max(8, Math.min(anchorRect.right - width, window.innerWidth - width - 8));
  const top = Math.max(8, Math.min(anchorRect.bottom + 8, window.innerHeight - popoverRect.height - 8));
  addColumnPopoverStyle.value = { top:String(top) + 'px', left:String(left) + 'px', width:String(width) + 'px' };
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

function openColumnConfig(column:SheetDbColumn, type:SheetDbColumnType):void {
  showAddColumn.value = false;
  closeColumnMenu();
  closeRowMenu();
  activeEdit.value = undefined;
  configColumn.value = column;
  newColumnName.value = column.name;
  configType.value = type;
  statusOptionsDraft.value = (column.options.statusOptions ?? []).map(option => ({ ...option }));
  linkTargetSheetId.value = column.options.linkTargetSheetId ?? '';
  allowMultiple.value = column.options.allowMultiple ?? true;
  rollupLinkColumnId.value = column.options.rollupLinkColumnId ?? linkColumns.value[0]?.id ?? '';
  rollupTargetColumnId.value = column.options.rollupTargetColumnId ?? '';
  rollupAggregate.value = column.options.rollupAggregate ?? 'count';
  currency.value = column.options.currency ?? 'USD';
  contactKind.value = column.options.contactKind ?? 'either';
  withTime.value = column.options.withTime ?? false;
}
function addStatusOption():void { statusOptionsDraft.value.push({ id:globalThis.crypto.randomUUID(), label:'New option', color:'#2563eb' }); }
function addStatusOptionToColumn(column:SheetDbColumn, label:string):void {
  if (column.type !== 'status' || !label.trim()) return;
  const option = { id:globalThis.crypto.randomUUID(), label:label.trim(), color:'#2563eb' };
  const statusOptions = [...(column.options.statusOptions ?? []), option];
  if (!ui.value.updateColumn(column.id, { options:{ ...column.options, statusOptions } })) return;
  const row = selectedRow();
  if (row) ui.value.updateCell(row.rowId, column, { type:'status', optionId:option.id, label:option.label });
  closeEditor();
}
function statusDefaults():SheetDbStatusOption[] {
  return [
    { id:globalThis.crypto.randomUUID(), label:'New', color:'#64748b' },
    { id:globalThis.crypto.randomUUID(), label:'In progress', color:'#0ea5e9' },
    { id:globalThis.crypto.randomUUID(), label:'Done', color:'#15803d' },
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
  if (!name) return;
  const needsTargetTable = effectiveType.value === 'link'
    && !rawDatabase.value.schema().tables.some(table => table.sheetId === linkTargetSheetId.value);
  if (needsTargetTable) {
    const linkColumn = { name, type:effectiveType.value, options };
    const linkOperation:SheetDbOperation = configColumn.value
      ? { op:'update-column', sheetId:props.sheetId, columnId:configColumn.value.id, patch:linkColumn }
      : { op:'add-column', sheetId:props.sheetId, column:linkColumn };
    if (props.applyOperations([{ op:'make-table', sheetId:linkTargetSheetId.value }, linkOperation])) closeDialog();
    return;
  }
  const saved = configColumn.value
    ? ui.value.updateColumn(configColumn.value.id, { name, type:effectiveType.value, options })
    : ui.value.addColumn({ name, type:effectiveType.value, options });
  if (saved) closeDialog();
}
function changeColumnType(column:SheetDbColumn, type:SheetDbColumnType):void {
  closeColumnMenu();
  if (type === 'status' || type === 'date' || type === 'link' || type === 'rollup' || type === 'currency' || type === 'contact') { openColumnConfig({ ...column, type }, type); return; }
  ui.value.updateColumn(column.id, { type, options:columnOptions(type) });
}
function closeDialog():void { showAddColumn.value = false; configColumn.value = undefined; newColumnName.value = ''; newColumnType.value = 'text'; }
function toggleColumnMenu(column:SheetDbColumn, event:Event):void {
  const anchor = event.currentTarget;
  if (!(anchor instanceof HTMLElement)) return;
  if (menuColumn.value?.id === column.id) { closeColumnMenu(); return; }
  closeRowMenu();
  columnMenuAnchor.value = anchor;
  menuColumn.value = column;
  void nextTick(() => {
    positionColumnMenu();
    columnMenuRoot.value?.querySelector<HTMLElement>('button')?.focus({ preventScroll:true });
  });
}
function positionColumnMenu():void {
  const anchor = columnMenuAnchor.value?.getBoundingClientRect();
  const menu = columnMenuRoot.value;
  if (!anchor || !menu) return;
  const width = Math.min(244, window.innerWidth - 16);
  const height = menu.getBoundingClientRect().height;
  const left = Math.max(8, Math.min(anchor.left, window.innerWidth - width - 8));
  const top = anchor.bottom + height + 8 <= window.innerHeight ? anchor.bottom + 6 : Math.max(8, window.innerHeight - height - 8);
  columnMenuStyle.value = { position:'fixed', left:String(left) + 'px', top:String(top) + 'px', width:String(width) + 'px' };
}
function closeColumnMenu():void { menuColumn.value = undefined; columnMenuAnchor.value = undefined; }
function sortColumn(column:SheetDbColumn, direction:'asc' | 'desc'):void { closeColumnMenu(); emit('sort-column', column.id, direction); }
function filterColumn(column:SheetDbColumn):void { closeColumnMenu(); emit('filter-column', column.id); }
function toggleRowMenu(row:SheetDbRow, event:Event):void {
  const anchor = event.currentTarget;
  if (!(anchor instanceof HTMLElement)) return;
  if (menuRow.value?.rowId === row.rowId) { closeRowMenu(); return; }
  closeColumnMenu();
  rowMenuAnchor.value = anchor;
  menuRow.value = row;
  void nextTick(() => {
    positionRowMenu();
    rowMenuRoot.value?.querySelector<HTMLElement>('button')?.focus({ preventScroll:true });
  });
}
function openMenuRow():void {
  const row = menuRow.value;
  closeRowMenu();
  if (row) openRow(props.sheetId, row.rowId);
}
function positionRowMenu():void {
  const anchor = rowMenuAnchor.value?.getBoundingClientRect();
  const menu = rowMenuRoot.value;
  if (!anchor || !menu) return;
  const width = 176;
  const height = menu.getBoundingClientRect().height;
  const left = Math.max(8, Math.min(anchor.left, window.innerWidth - width - 8));
  const top = anchor.bottom + height + 8 <= window.innerHeight ? anchor.bottom + 4 : Math.max(8, anchor.top - height - 4);
  rowMenuStyle.value = { position:'fixed', left:String(left) + 'px', top:String(top) + 'px', width:String(width) + 'px' };
}
function closeRowMenu():void { menuRow.value = undefined; rowMenuAnchor.value = undefined; }
function onOutsideMenuPointerDown(event:PointerEvent):void {
  const target = event.target;
  if (!(target instanceof Node)) return;
  if (columnMenuRoot.value?.contains(target) || rowMenuRoot.value?.contains(target) || columnMenuAnchor.value?.contains(target) || rowMenuAnchor.value?.contains(target)) return;
  closeColumnMenu();
  closeRowMenu();
}
function onMenuViewportChange():void {
  if (menuColumn.value) positionColumnMenu();
  if (menuRow.value) positionRowMenu();
}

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
.database-table th{position:relative;z-index:2;background:var(--bg-surface-hover);font-weight:600}.database-table thead.database-table-head-frozen th{position:sticky;top:0}.database-table th:first-child,.database-table td:first-child{position:sticky;z-index:1;left:0;min-width:48px;max-width:48px;background:var(--bg-surface)}.database-table th:first-child{z-index:3;background:var(--bg-surface-hover)}
.database-expand-head,.database-expand-cell{width:48px}.database-expand-cell{vertical-align:middle;color:var(--text-secondary);font-size:10px}.database-expand-cell button{padding:2px 5px}.database-column-heading{position:relative;display:flex;align-items:center;gap:7px;min-width:125px}.database-column-icon{display:inline-grid;width:19px;height:19px;flex:0 0 auto;place-items:center;border-radius:5px;color:var(--text-secondary);background:var(--bg-surface);font-size:10px}.database-column-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.database-column-heading>button{margin-left:auto;padding:1px 5px;color:var(--text-secondary)}.database-add-head,.database-add-cell{min-width:42px!important;width:42px}.database-column-menu{position:fixed;z-index:1100;display:flex;width:244px;max-height:min(360px,calc(100dvh - 16px));flex-direction:column;overflow:auto;border:1px solid var(--border-default);border-radius:9px;padding:5px;background:var(--bg-surface);box-shadow:var(--shadow-md,0 8px 28px rgb(15 23 42 / 16%))}.database-column-menu button{border:0;border-radius:5px;padding:7px 8px;color:var(--text-primary);background:transparent;text-align:left;font-size:12px;cursor:pointer}.database-column-menu button:hover{background:var(--bg-surface-hover)}.database-menu-label{padding:6px 8px;color:var(--text-secondary);font-size:10px;text-transform:uppercase;letter-spacing:.08em}.database-column-menu .database-danger{margin-top:4px;border-top:1px solid var(--border-default);color:var(--status-error)}
.database-grid-panel:focus{outline:none}.database-cell{padding:5px 8px!important}
.database-row-gutter{display:flex;min-height:25px;align-items:center;justify-content:space-between;gap:4px;background:var(--bg-surface)}.database-row-gutter button{border:0;border-radius:5px;padding:2px 4px;color:var(--text-secondary);background:transparent;cursor:pointer}.database-row-gutter button:hover{color:var(--text-primary);background:var(--bg-surface-hover)}
.database-row-gutter-menu{position:fixed;z-index:1100;display:flex;flex-direction:column;overflow:auto;border:1px solid var(--border-default);border-radius:8px;padding:4px;background:var(--bg-surface);box-shadow:var(--shadow-md,0 8px 28px rgb(15 23 42 / 16%))}.database-row-gutter-menu button{border:0;border-radius:5px;padding:7px 8px;color:var(--text-primary);background:transparent;text-align:left;font-size:12px;cursor:pointer}.database-row-gutter-menu button:hover{background:var(--bg-surface-hover)}.database-row-gutter-menu .database-danger{color:var(--status-error)}
.database-cell-hit-area{position:relative;box-sizing:border-box}.database-cell-edit-trigger{position:absolute;right:3px;top:50%;z-index:1;transform:translateY(-50%);border:1px solid var(--border-default);border-radius:5px;padding:2px 5px;color:var(--text-secondary);background:var(--bg-surface);opacity:0;cursor:pointer}.database-cell:hover .database-cell-edit-trigger,.database-cell-edit-trigger:focus-visible{opacity:1}
.database-add-row-cell{min-width:0!important;border-right:0!important;padding:3px 8px!important}.database-add-row-footer{width:100%;border:0;border-radius:6px;padding:8px 10px;color:var(--text-secondary);background:transparent;text-align:left;font-size:12px;cursor:pointer}.database-add-row-footer:hover{color:var(--accent-primary);background:var(--bg-surface-hover)}
.database-cell-find-match{background:color-mix(in srgb,var(--accent-primary) 6%,var(--bg-surface))}.database-cell-find-active{box-shadow:inset 0 0 0 2px var(--accent-primary);background:color-mix(in srgb,var(--accent-primary) 12%,var(--bg-surface))}
.database-add-sheet-cta{align-self:flex-start;border:1px solid var(--border-default);border-radius:7px;padding:6px 9px;color:var(--accent-primary);background:var(--bg-surface);font-size:12px;cursor:pointer}.database-inline-column-options{display:flex;flex-direction:column;gap:4px;border:1px solid var(--border-default);border-radius:8px;padding:9px;background:var(--bg-surface-hover);font-size:12px}.database-inline-column-options>span,.database-inline-column-options>small{color:var(--text-secondary)}.database-inline-column-title{font-weight:600}.database-inline-column-options .database-form-field{margin:2px 0}
.database-table thead:not(.database-table-head-frozen) th{position:static}
.database-cell-hit-area{display:block;width:100%;min-height:28px;border:0;border-radius:5px;padding:4px 5px;color:inherit;background:transparent;text-align:left;cursor:text}.database-cell-hit-area:hover{background:var(--bg-surface-hover)}.database-cell-editing{background:var(--bg-surface-hover)}.database-empty-row td{text-align:center;color:var(--text-secondary);padding:25px}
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
