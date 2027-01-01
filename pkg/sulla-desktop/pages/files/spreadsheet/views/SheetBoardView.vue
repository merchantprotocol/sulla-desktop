<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <section class="sheet-board" aria-label="Board view">
    <p v-if="!statusColumn" class="sheet-board-empty" role="status">Add a Status column to make lanes for this Board.</p>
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
        @open="emit('open-row', sheetId, $event)"
        @open-linked-row="openLinkedRow"
        @move="moveRow"
        @add-row="addRow"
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
        @open="emit('open-row', sheetId, $event)"
        @open-linked-row="openLinkedRow"
        @move="moveRow"
      />
      <p v-if="statusOptions.length === 0" class="sheet-board-empty" role="status">Add options to {{ statusColumn.name }} to create Board lanes.</p>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue';

import type { SheetDbStatusOption } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { SheetViewComponentProps } from './SheetViewRegistry';
import SheetBoardLane from './SheetBoardLane.vue';
import { SheetBoardController } from './SheetBoardController';
import { SheetBoardRowsProvider } from './SheetBoardRowsProvider';
import { SheetViewColumnPolicy } from './SheetViewColumnPolicy';

const props = defineProps<SheetViewComponentProps>();
const emit = defineEmits<{ 'open-row':[sheetId:string, rowId:string] }>();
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
  new SheetBoardController(props.database, props.sheetId, columnId, props.applyOperations).addRow(option);
}

function openLinkedRow(targetSheetId:string, rowId:string):void {
  if (targetSheetId && rowId) emit('open-row', targetSheetId, rowId);
}
</script>

<style scoped>
.sheet-board{display:flex;height:100%;min-height:0;flex-direction:column;background:var(--bg-surface)}
.sheet-board-lanes{display:flex;min-height:0;flex:1;align-items:stretch;gap:12px;overflow-x:auto;overflow-y:hidden;padding:14px 14px 18px;scroll-snap-type:x proximity;overscroll-behavior:contain}
.sheet-board-empty{margin:18px;color:var(--text-secondary);font-size:13px}
@media(max-width:600px){.sheet-board-lanes{gap:8px;padding:12px 12px 16px;scroll-snap-type:x mandatory}}
</style>
