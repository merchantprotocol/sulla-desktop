<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <section class="sheet-board" aria-label="Board view">
    <div class="sheet-board-toolbar">
      <label>
        <span>Group by</span>
        <select :value="statusColumn?.id || ''" aria-label="Group by status column" @change="changeGroupColumn">
          <option v-for="column in statusColumns" :key="column.id" :value="column.id">{{ column.name }}</option>
        </select>
      </label>
      <span v-if="statusColumn" class="sheet-board-result-count">{{ totalRows }} {{ totalRows === 1 ? 'record' : 'records' }}</span>
    </div>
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
        @open="emit('open-row', sheetId, $event)"
        @move="moveRow"
      />
      <SheetBoardLane
        v-if="snapshot.unassigned.length"
        :option="unassignedOption"
        :rows="snapshot.unassigned"
        :columns="columns"
        :status-column-id="statusColumn.id"
        :all-options="statusOptions"
        :hidden-column-ids="view.hiddenColumnIds || []"
        @open="emit('open-row', sheetId, $event)"
        @move="moveRow"
      />
      <p v-if="statusOptions.length === 0" class="sheet-board-empty" role="status">Add options to {{ statusColumn.name }} to create Board lanes.</p>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue';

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
const statusColumns = computed(() => columns.value.filter(column => column.type === 'status'));
const statusColumn = computed(() => snapshot.value.statusColumn);
const statusOptions = computed(() => statusColumn.value?.options.statusOptions ?? []);
const unassignedOption = computed(() => ({ id:'', label:'No status', color:'var(--text-secondary)' }));
const totalRows = computed(() => snapshot.value.lanes.reduce((count, lane) => count + lane.rows.length, snapshot.value.unassigned.length));

function moveRow(rowId:string, option:import('@pkg/shared/spreadsheet/database/SheetDatabaseContracts').SheetDbStatusOption):void {
  const columnId = statusColumn.value?.id;
  if (!columnId) return;
  new SheetBoardController(props.database, props.sheetId, columnId, props.applyOperations).move(rowId, option);
}

function changeGroupColumn(event:Event):void {
  const groupByColumnId = (event.target as HTMLSelectElement).value;
  if (!groupByColumnId || groupByColumnId === props.view.groupByColumnId) return;
  props.applyOperations([{ op:'save-view', view:{ ...props.view, groupByColumnId } }]);
}
</script>

<style scoped>
.sheet-board{display:flex;height:100%;min-height:0;flex-direction:column;background:var(--bg-surface)}
.sheet-board-toolbar{display:flex;flex:0 0 auto;align-items:center;justify-content:space-between;gap:12px;padding:7px 10px}
.sheet-board-toolbar label{display:flex;align-items:center;gap:7px;color:var(--text-secondary);font-size:11px}
.sheet-board-toolbar select{max-width:180px;border:1px solid var(--border-default);border-radius:6px;padding:5px 8px;color:var(--text-primary);background:var(--bg-surface);font-size:12px}
.sheet-board-result-count{color:var(--text-secondary);font-size:11px;font-variant-numeric:tabular-nums}
.sheet-board-lanes{display:flex;min-height:0;flex:1;gap:10px;overflow-x:auto;overflow-y:hidden;padding:3px 10px 10px;scroll-snap-type:x proximity;overscroll-behavior-x:contain}
.sheet-board-empty{margin:18px;color:var(--text-secondary);font-size:13px}
@media(max-width:600px){.sheet-board-lanes{gap:8px;padding:3px 8px 10px;scroll-snap-type:x mandatory}}
</style>
