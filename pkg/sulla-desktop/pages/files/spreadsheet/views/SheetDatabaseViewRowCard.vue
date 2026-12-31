<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div class="sheet-view-row-card-backdrop" @click.self="emit('close')" @keydown.esc.stop="emit('close')">
    <section class="sheet-view-row-card" role="dialog" aria-modal="true" :aria-label="`Row details: ${title}`">
      <header class="sheet-view-row-card-header">
        <div>
          <span class="sheet-view-row-card-eyebrow">{{ sheetName(activeSheetId) }} · ROW {{ row?.rowIndex === undefined ? '' : row.rowIndex + 1 }}</span>
          <h2>{{ title }}</h2>
          <div class="sheet-view-row-card-summary">
            <span v-for="column in summaryColumns" :key="column.id"><SheetDatabaseCellView :column="column" :value="row?.values[column.id]" @open-row="openLinkedRow" /></span>
          </div>
        </div>
        <button type="button" aria-label="Close row details" @click="emit('close')">×</button>
      </header>
      <div v-if="row" class="sheet-view-row-card-body">
        <div class="sheet-view-row-fields">
          <div v-for="column in columns" :key="column.id" class="sheet-view-row-field">
            <span class="sheet-view-row-field-label">{{ typeIcon(column.type) }} {{ column.name }}</span>
            <div class="sheet-view-row-field-value">
              <SheetDatabaseCellEditor
                v-if="editingColumnId === column.id"
                :column="column"
                :value="row.values[column.id]"
                :database="database"
                @commit="saveCell(column, $event)"
              />
              <SheetDatabaseCellView v-else-if="column.type === 'rollup'" :column="column" :value="row.values[column.id]" @open-row="openLinkedRow" />
              <button v-else type="button" class="sheet-view-row-value-button" @click="editingColumnId = column.id">
                <SheetDatabaseCellView :column="column" :value="row.values[column.id]" @open-row="openLinkedRow" />
              </button>
            </div>
          </div>
          <section v-for="backlink in backlinks" :key="`${backlink.sheetId}:${backlink.columnId}`" class="sheet-view-row-backlink">
            <h3>Linked from {{ sheetName(backlink.sheetId) }}</h3>
            <button v-for="linkedRowId in backlink.rowIds" :key="linkedRowId" type="button" @click="openLinkedRow(backlink.sheetId, linkedRowId)">{{ linkedLabel(backlink.sheetId, linkedRowId) }}</button>
          </section>
        </div>
        <aside class="sheet-view-row-activity" aria-label="Activity">
          <h3>Activity <span>changes by people and agents</span></h3>
          <p v-if="activity.length === 0">Changes to this row will appear here.</p>
          <article v-for="(entry, index) in activity" :key="`${entry.at}:${entry.action}:${index}`">
            <span class="sheet-view-row-avatar" :class="{ agent:entry.actor.kind === 'agent' }">{{ entry.actor.kind === 'agent' ? 'S' : initials(entry.actor.name) }}</span>
            <div><b>{{ entry.actor.name }}</b><small v-if="entry.actor.kind === 'agent'">Agent</small><time :datetime="entry.at">{{ timeLabel(entry.at) }}</time><p>{{ activityLabel(entry) }}</p></div>
          </article>
        </aside>
      </div>
      <div v-else class="sheet-view-row-missing" role="status">This row was removed while you had it open.</div>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';

import SheetDatabaseCellEditor from '../database/SheetDatabaseCellEditor.vue';
import SheetDatabaseCellView from '../database/SheetDatabaseCellView.vue';
import { SheetDatabaseCellPresenter } from '../database/SheetDatabaseCellPresenter';
import { SheetDatabaseUiController } from '../database/SheetDatabaseUiController';
import { SheetViewColumnPolicy } from './SheetViewColumnPolicy';

import type { SheetDatabase, SheetDbActor, SheetDbActivityEntry, SheetDbColumn, SheetDbCellValue } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { SheetSummary } from '@pkg/shared/spreadsheet/SpreadsheetContracts';
import type { SheetViewOperationRunner } from './SheetViewRegistry';

const props = defineProps<{
  database:SheetDatabase;
  sheetId:string;
  rowId:string;
  sheets:readonly SheetSummary[];
  actor:SheetDbActor;
  revision:number;
  applyOperations:SheetViewOperationRunner;
}>();
const emit = defineEmits<{ close:[] }>();
const presenter = new SheetDatabaseCellPresenter();
const columnPolicy = new SheetViewColumnPolicy();
const activeSheetId = ref(props.sheetId);
const activeRowId = ref(props.rowId);
const editingColumnId = ref('');
const controller = computed(() => new SheetDatabaseUiController(props.database, activeSheetId.value, props.actor, props.applyOperations));
const row = computed(() => { void props.revision; return props.database.getRow(activeSheetId.value, activeRowId.value); });
const table = computed(() => { void props.revision; return props.database.schema().tables.find(candidate => candidate.sheetId === activeSheetId.value); });
const columns = computed(() => columnPolicy.visible(table.value?.columns ?? []));
const title = computed(() => {
  const column = columns.value.find(candidate => candidate.primary) ?? columns.value[0];
  const value = column && row.value ? row.value.values[column.id] : undefined;
  return column && value ? presenter.text(value, column) || `Row ${(row.value?.rowIndex ?? 0) + 1}` : 'Row details';
});
const summaryColumns = computed(() => columns.value.filter(column => column.primary || column.type === 'status' || column.type === 'person').slice(0, 3));
const backlinks = computed(() => { void props.revision; return props.database.backLinks(activeSheetId.value, activeRowId.value); });
const activity = computed(() => { void props.revision; return props.database.activity(activeSheetId.value, activeRowId.value); });

watch(() => [props.sheetId, props.rowId], () => {
  activeSheetId.value = props.sheetId;
  activeRowId.value = props.rowId;
  editingColumnId.value = '';
});
watch(() => props.revision, () => {
  if (!props.database.getRow(activeSheetId.value, activeRowId.value)) editingColumnId.value = '';
});

function saveCell(column:SheetDbColumn, value:SheetDbCellValue):void {
  if (controller.value.updateCell(activeRowId.value, column, value)) editingColumnId.value = '';
}

function openLinkedRow(sheetId:string, rowId:string):void {
  if (sheetId && rowId && props.database.getRow(sheetId, rowId)) {
    activeSheetId.value = sheetId;
    activeRowId.value = rowId;
    editingColumnId.value = '';
  }
}

function sheetName(sheetId:string):string {
  return props.sheets.find(sheet => sheet.id === sheetId)?.name ?? 'Linked sheet';
}

function linkedLabel(sheetId:string, rowId:string):string {
  const target = props.database.getRow(sheetId, rowId);
  const targetColumns = columnPolicy.visible(props.database.schema().tables.find(candidate => candidate.sheetId === sheetId)?.columns ?? []);
  const column = targetColumns.find(candidate => candidate.primary) ?? targetColumns[0];
  const value = column && target ? target.values[column.id] : undefined;
  return column && value ? presenter.text(value, column) || `Row ${(target?.rowIndex ?? 0) + 1}` : 'Linked row';
}

function typeIcon(type:SheetDbColumn['type']):string {
  return ({ text:'T', number:'#', currency:'$', status:'◉', person:'♙', date:'▣', link:'↗', rollup:'Σ', files:'⌁', checkbox:'☑', url:'◎', contact:'☎' })[type];
}

function initials(name:string):string { return presenter.initials(name); }

function timeLabel(at:string):string {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? at : new Intl.DateTimeFormat(undefined, { dateStyle:'medium', timeStyle:'short' }).format(date);
}

function activityLabel(entry:SheetDbActivityEntry):string {
  const columnName = props.database.schema().tables.find(candidate => candidate.sheetId === entry.sheetId)?.columns.find(column => column.id === entry.columnId)?.name ?? 'row';
  if (entry.action === 'add-row') return 'Added this row.';
  if (entry.action === 'delete-row') return 'Deleted this row.';
  if (entry.action === 'schema') return `Changed the ${columnName} column.`;
  return `Changed ${columnName}${entry.before || entry.after ? ` · ${entry.before || '—'} → ${entry.after || '—'}` : ''}.`;
}
</script>

<style scoped>
.sheet-view-row-card-backdrop{position:fixed;z-index:1200;inset:0;display:grid;place-items:center;padding:18px;background:rgb(15 23 42 / 36%)}
.sheet-view-row-card{display:flex;width:min(840px,100%);max-height:min(88vh,760px);flex-direction:column;overflow:hidden;border:1px solid var(--border-default);border-radius:12px;background:var(--bg-surface);box-shadow:var(--shadow-lg,0 18px 48px rgb(15 23 42 / 22%))}
.sheet-view-row-card-header{display:flex;align-items:flex-start;justify-content:space-between;gap:15px;border-bottom:1px solid var(--border-default);padding:16px 18px}
.sheet-view-row-card-header h2{margin:5px 0 9px;font-size:20px}
.sheet-view-row-card-header>button{width:30px;height:30px;border:1px solid var(--border-default);border-radius:7px;color:var(--text-primary);background:var(--bg-surface);font-size:18px}
.sheet-view-row-card-eyebrow{color:var(--text-secondary);font-size:10px;letter-spacing:.08em}
.sheet-view-row-card-summary{display:flex;flex-wrap:wrap;gap:6px}
.sheet-view-row-card-body{display:grid;min-height:0;grid-template-columns:minmax(0,1.4fr) minmax(210px,.8fr);overflow:auto}
.sheet-view-row-fields{padding:14px 18px}
.sheet-view-row-field{display:grid;grid-template-columns:minmax(110px,.45fr) minmax(0,1fr);gap:12px;border-bottom:1px solid var(--border-default);padding:11px 0}
.sheet-view-row-field-label{color:var(--text-secondary);font-size:12px}
.sheet-view-row-field-value{min-width:0}
.sheet-view-row-value-button{width:100%;min-height:26px;border:0;padding:0;color:var(--text-primary);background:transparent;text-align:left}
.sheet-view-row-backlink{margin-top:14px}
.sheet-view-row-backlink h3{font-size:12px}
.sheet-view-row-backlink button{display:block;width:100%;border:0;border-bottom:1px solid var(--border-default);padding:8px;color:var(--accent-primary);background:transparent;text-align:left}
.sheet-view-row-activity{border-left:1px solid var(--border-default);padding:14px 16px}
.sheet-view-row-activity h3{margin:0 0 13px;font-size:13px}
.sheet-view-row-activity h3 span{display:block;margin-top:3px;color:var(--text-secondary);font-size:10px;font-weight:400}
.sheet-view-row-activity>p{color:var(--text-secondary);font-size:12px}
.sheet-view-row-activity article{display:flex;gap:8px;margin:12px 0}
.sheet-view-row-avatar{display:grid;width:26px;height:26px;flex:0 0 auto;place-items:center;border-radius:50%;background:var(--bg-surface-hover);font-size:10px;font-weight:700}
.sheet-view-row-avatar.agent{color:var(--accent-primary)}
.sheet-view-row-activity article b{font-size:11px}
.sheet-view-row-activity article small{margin-left:5px;color:var(--accent-primary);font-size:9px}
.sheet-view-row-activity article time{display:block;margin-top:2px;color:var(--text-secondary);font-size:10px}
.sheet-view-row-activity article p{margin:5px 0;color:var(--text-secondary);font-size:11px}
.sheet-view-row-missing{padding:30px;color:var(--text-secondary)}
@media(max-width:620px){.sheet-view-row-card-backdrop{padding:6px}.sheet-view-row-card-body{grid-template-columns:1fr}.sheet-view-row-activity{border-top:1px solid var(--border-default);border-left:0}.sheet-view-row-field{grid-template-columns:1fr;gap:5px}}
</style>
