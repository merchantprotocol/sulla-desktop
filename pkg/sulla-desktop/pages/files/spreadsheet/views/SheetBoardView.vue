<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <section class="sheet-board" aria-label="Board view">
    <div v-if="!statusColumn" class="sheet-board-empty" role="status">
      <p>Add a Status column to make lanes for this Board.</p>
      <button type="button" class="sheet-board-empty-action" @click="addStatusColumn">＋ Add Status column</button>
    </div>
    <div v-else class="sheet-board-lanes" :aria-label="`Board grouped by ${statusColumn.name}`">
      <SheetBoardLane
        v-for="lane in snapshot.lanes"
        :key="lane.option.id"
        :option="lane.option"
        :rows="lane.rows"
        :columns="columns"
        :status-column-id="statusColumn.id"
        :all-options="statusOptions"
        :hidden-column-ids="view.hiddenColumnIds || []"
        :value-column="snapshot.valueColumn"
        :focus-row-id="focusRowId"
        @open="emit('open-row', sheetId, $event)"
        @open-linked-row="openLinkedRow"
        @move="moveRow"
        @add-row="addRow"
        @rename="renameRow"
        @delete-row="requestDeleteRow"
      />
      <SheetBoardLane
        v-if="snapshot.unassigned.length"
        :option="unassignedOption"
        :rows="snapshot.unassigned"
        :columns="columns"
        :status-column-id="statusColumn.id"
        :all-options="statusOptions"
        :hidden-column-ids="view.hiddenColumnIds || []"
        :value-column="snapshot.valueColumn"
        :focus-row-id="focusRowId"
        @open="emit('open-row', sheetId, $event)"
        @open-linked-row="openLinkedRow"
        @move="moveRow"
        @rename="renameRow"
        @delete-row="requestDeleteRow"
      />
      <p v-if="statusOptions.length === 0" class="sheet-board-empty" role="status">Add options to {{ statusColumn.name }} to create Board lanes.</p>
    </div>
    <SpreadsheetConfirmDialog
      :open="Boolean(deleteRowId)"
      title="Delete row?"
      message="This row will be removed from the sheet. You can undo the change from Edit → Undo."
      confirm-label="Delete row"
      @cancel="deleteRowId = ''"
      @confirm="confirmDeleteRow"
    />
  </section>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';

import type { SheetDbStatusOption } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { SheetViewComponentProps } from './SheetViewRegistry';
import SpreadsheetConfirmDialog from '../SpreadsheetConfirmDialog.vue';
import SheetBoardLane from './SheetBoardLane.vue';
import { SheetBoardController } from './SheetBoardController';
import { SheetBoardRowsProvider } from './SheetBoardRowsProvider';
import { SheetViewColumnPolicy } from './SheetViewColumnPolicy';

const props = defineProps<SheetViewComponentProps>();
const emit = defineEmits<{ 'open-row':[sheetId:string, rowId:string] }>();
const focusRowId = ref('');
const deleteRowId = ref('');
const rowsProvider = new SheetBoardRowsProvider();
const columnPolicy = new SheetViewColumnPolicy();
const snapshot = computed(() => { void props.revision; return rowsProvider.load(props.database, props.sheetId, props.view); });
const table = computed(() => { void props.revision; return props.database.schema().tables.find(candidate => candidate.sheetId === props.sheetId); });
const columns = computed(() => columnPolicy.visible(table.value?.columns ?? []));
const statusColumn = computed(() => snapshot.value.statusColumn);
const statusOptions = computed(() => statusColumn.value?.options.statusOptions ?? []);
const unassignedOption = computed(() => ({ id:'', label:'No status', color:'var(--text-secondary)' }));

function moveRow(rowId:string, option:SheetDbStatusOption):void {
  const columnId = statusColumn.value?.id;
  if (!columnId) return;
  new SheetBoardController(props.database, props.sheetId, columnId, props.applyOperations).move(rowId, option);
}

function addRow(option:SheetDbStatusOption):void {
  const columnId = statusColumn.value?.id;
  if (!columnId) return;
  const existingIds = new Set(props.database.listRows(props.sheetId).map(row => row.rowId));
  const added = new SheetBoardController(props.database, props.sheetId, columnId, props.applyOperations).addRow(option);
  if (!added) return;
  focusRowId.value = props.database.listRows(props.sheetId).find(row => !existingIds.has(row.rowId))?.rowId ?? '';
}

function addStatusColumn():void {
  new SheetBoardController(props.database, props.sheetId, statusColumn.value?.id ?? '', props.applyOperations).addStatusColumn();
}

function renameRow(rowId:string, columnId:string, title:string):void {
  new SheetBoardController(props.database, props.sheetId, statusColumn.value?.id ?? '', props.applyOperations).renameRow(rowId, columnId, title);
}

function requestDeleteRow(rowId:string):void {
  deleteRowId.value = rowId;
}

function confirmDeleteRow():void {
  const rowId = deleteRowId.value;
  deleteRowId.value = '';
  if (!rowId) return;
  new SheetBoardController(props.database, props.sheetId, statusColumn.value?.id ?? '', props.applyOperations).deleteRow(rowId);
}

function openLinkedRow(targetSheetId:string, rowId:string):void {
  if (targetSheetId && rowId) emit('open-row', targetSheetId, rowId);
}
</script>

<style scoped>
.sheet-board{display:flex;height:100%;min-height:0;flex-direction:column;background:var(--bg-surface)}
.sheet-board-lanes{display:flex;min-height:0;flex:1;align-items:stretch;gap:12px;overflow-x:auto;overflow-y:hidden;padding:14px 14px 18px;scroll-snap-type:x proximity;overscroll-behavior:contain}
.sheet-board-empty{display:flex;min-height:220px;flex:1;flex-direction:column;align-items:center;justify-content:center;gap:14px;margin:0;padding:24px;color:var(--text-secondary);font-size:13px;text-align:center}
.sheet-board-empty p{margin:0}
.sheet-board-empty-action{min-height:34px;border:1px solid var(--accent-primary);border-radius:8px;padding:7px 12px;color:var(--text-on-accent,var(--bg-surface));background:var(--accent-primary);font:inherit;font-size:12px;font-weight:600;cursor:pointer}
@media(max-width:600px){.sheet-board-lanes{gap:8px;padding:12px 12px 16px;scroll-snap-type:x mandatory}}
</style>
