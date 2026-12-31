<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div class="database-card-backdrop" @click.self="emit('close')">
    <section class="database-row-card" role="dialog" aria-modal="true" :aria-label="`Row details: ${rowTitle}`">
      <header class="database-row-card-header">
        <div>
          <span class="database-eyebrow">{{ sheetName(activeSheetId) }} · ROW {{ row?.rowIndex === undefined ? '' : row.rowIndex + 1 }}</span>
          <h2>{{ rowTitle }}</h2>
          <div class="database-row-card-summary">
            <span v-for="column in summaryColumns" :key="column.id">
              <SheetDatabaseCellView :column="column" :value="row?.values[column.id]" @open-row="openRow" />
            </span>
          </div>
        </div>
        <button type="button" aria-label="Close row details" @click="emit('close')">×</button>
      </header>
      <div class="database-row-card-body">
        <div class="database-row-fields">
          <div v-for="column in columns" :key="column.id" class="database-row-field">
            <span class="database-row-field-label"><span>{{ typeIcon(column.type) }}</span>{{ column.name }}</span>
            <div class="database-row-field-value">
              <SheetDatabaseCellEditor
                v-if="editingColumnId === column.id"
                :column="column"
                :value="row?.values[column.id]"
                :database="database"
                @commit="saveCell(column, $event)"
              />
              <button v-else type="button" class="database-row-value-button" @click="editingColumnId = column.id">
                <SheetDatabaseCellView :column="column" :value="row?.values[column.id]" @open-row="openRow" />
              </button>
              <small v-if="column.type === 'rollup'">Calculated from linked rows</small>
            </div>
          </div>

          <section v-for="backlink in backlinks" :key="`${backlink.sheetId}:${backlink.columnId}`" class="database-related-records">
            <h3>Linked from {{ sheetName(backlink.sheetId) }} <span>{{ backlink.rows.length }}</span></h3>
            <button v-for="linkedRow in backlink.rows" :key="linkedRow.rowId" type="button" class="database-related-link" @click="openRow(backlink.sheetId, linkedRow.rowId)">
              <span>↗</span>{{ rowLabel(backlink.sheetId, linkedRow) }}
            </button>
          </section>
        </div>
        <aside class="database-activity-panel" aria-label="Activity">
          <h3>Activity <span>changes by people and agents</span></h3>
          <div v-if="activity.length === 0" class="database-activity-empty">Changes to this row will appear here.</div>
          <article v-for="(entry, index) in activity" :key="`${entry.at}:${entry.action}:${index}`" class="database-activity-entry">
            <span class="database-activity-avatar" :class="{ agent:entry.actor.kind === 'agent' }">{{ entry.actor.kind === 'agent' ? 'S' : presenter.initials(entry.actor.name) }}</span>
            <div>
              <b>{{ entry.actor.name }}</b><small v-if="entry.actor.kind === 'agent'" class="database-agent-badge">Agent</small>
              <time :datetime="entry.at">{{ activityTime(entry.at) }}</time>
              <p>{{ activityText(entry) }}</p>
            </div>
          </article>
        </aside>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';

import SheetDatabaseCellEditor from './SheetDatabaseCellEditor.vue';
import SheetDatabaseCellView from './SheetDatabaseCellView.vue';
import { SheetDatabaseCellPresenter } from './SheetDatabaseCellPresenter';
import { SheetDatabaseUiController } from './SheetDatabaseUiController';
import { SheetViewColumnPolicy } from '../views/SheetViewColumnPolicy';

import type {
  SheetDatabase,
  SheetDbActor,
  SheetDbActivityEntry,
  SheetDbCellValue,
  SheetDbColumn,
  SheetDbOperation,
  SheetDbRow,
} from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { SheetSummary } from '@pkg/shared/spreadsheet/SpreadsheetContracts';

const props = defineProps<{
  database:SheetDatabase;
  sheetId:string;
  rowId:string;
  sheets:readonly SheetSummary[];
  actor:SheetDbActor;
  revision:number;
  applyOperations:(operations:readonly SheetDbOperation[]) => boolean;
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
const rowTitle = computed(() => {
  const primary = columns.value.find(column => column.primary) ?? columns.value[0];
  return primary && row.value ? presenter.text(row.value.values[primary.id], primary) || `Row ${row.value.rowIndex + 1}` : 'Row details';
});
const summaryColumns = computed(() => columns.value.filter(column => column.primary || column.type === 'status' || column.type === 'person').slice(0, 3));
const backlinks = computed(() => { void props.revision; return row.value ? controller.value.backlinkRows(activeRowId.value) : []; });
const activity = computed(() => { void props.revision; return props.database.activity(activeSheetId.value, activeRowId.value); });

watch(() => [props.sheetId, props.rowId], () => {
  activeSheetId.value = props.sheetId;
  activeRowId.value = props.rowId;
  editingColumnId.value = '';
});
watch(() => [props.sheetId, props.revision], () => {
  if (activeSheetId.value === props.sheetId && !props.database.getRow(activeSheetId.value, activeRowId.value)) emit('close');
});

function saveCell(column:SheetDbColumn, value:SheetDbCellValue):void {
  if (controller.value.updateCell(activeRowId.value, column, value)) editingColumnId.value = '';
}

function openRow(sheetId:string, rowId:string):void {
  if (!sheetId || !rowId || !props.database.getRow(sheetId, rowId)) return;
  activeSheetId.value = sheetId;
  activeRowId.value = rowId;
  editingColumnId.value = '';
}

function sheetName(sheetId:string):string {
  return props.sheets.find(sheet => sheet.id === sheetId)?.name ?? 'Linked sheet';
}

function rowLabel(sheetId:string, linkedRow:SheetDbRow):string {
  const linkedTable = props.database.schema().tables.find(candidate => candidate.sheetId === sheetId);
  const linkedColumns = columnPolicy.visible(linkedTable?.columns ?? []);
  const primary = linkedColumns.find(column => column.primary) ?? linkedColumns[0];
  return primary ? presenter.text(linkedRow.values[primary.id], primary) || `Row ${linkedRow.rowIndex + 1}` : `Row ${linkedRow.rowIndex + 1}`;
}

function typeIcon(type:SheetDbColumn['type']):string {
  return ({ text:'T', number:'#', currency:'$', status:'◉', person:'♙', date:'▣', link:'↗', rollup:'Σ', files:'⌁', checkbox:'☑', url:'◎', contact:'☎' })[type];
}

function activityTime(at:string):string {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? at : new Intl.DateTimeFormat(undefined, { dateStyle:'medium', timeStyle:'short' }).format(date);
}

function activityText(entry:SheetDbActivityEntry):string {
  const rawColumn = props.database.schema().tables.find(candidate => candidate.sheetId === entry.sheetId)?.columns.find(candidate => candidate.id === entry.columnId);
  const label = rawColumn && columnPolicy.isVisible(rawColumn) ? rawColumn.name : 'row';
  if (entry.action === 'schema') return `Changed the ${label} column.`;
  if (entry.action === 'link') return `Linked ${label}${entry.after ? ` to ${entry.after}` : ''}.`;
  if (entry.action === 'unlink') return `Unlinked ${label}${entry.before ? ` from ${entry.before}` : ''}.`;
  if (entry.action === 'add-row') return 'Added this row.';
  if (entry.action === 'delete-row') return 'Deleted this row.';
  return `Changed ${label}${entry.before || entry.after ? ` · ${entry.before || '—'} → ${entry.after || '—'}` : ''}.`;
}
</script>

<style scoped>
.database-card-backdrop{position:absolute;z-index:20;inset:0;display:grid;place-items:center;padding:18px;background:rgb(18 25 36 / 28%);backdrop-filter:blur(4px)}
.database-row-card{display:flex;width:min(980px,100%);max-height:calc(100% - 20px);flex-direction:column;overflow:hidden;border:1px solid var(--border-default);border-radius:14px;background:var(--bg-surface);box-shadow:var(--shadow-lg,0 24px 70px rgb(15 23 42 / 25%))}
.database-row-card-header{display:flex;flex:0 0 auto;align-items:flex-start;justify-content:space-between;gap:16px;border-bottom:1px solid var(--border-default);padding:18px 22px}
.database-row-card-header h2{margin:5px 0 8px;font-size:22px;line-height:1.2}
.database-row-card-header>button{border:1px solid var(--border-default);border-radius:8px;padding:4px 10px;color:var(--text-secondary);background:var(--bg-surface);font-size:22px;cursor:pointer}
.database-eyebrow{color:var(--text-secondary);font-size:10px;font-weight:700;letter-spacing:.13em}
.database-row-card-summary{display:flex;flex-wrap:wrap;gap:8px}
.database-row-card-body{display:grid;min-height:0;grid-template-columns:minmax(0,1.6fr) minmax(260px,1fr);overflow:auto}
.database-row-fields{min-width:0;padding:14px 22px}
.database-row-field{display:grid;grid-template-columns:minmax(100px,160px) minmax(0,1fr);gap:12px;border-bottom:1px solid var(--border-default);padding:10px 0}
.database-row-field-label{display:flex;align-items:center;gap:8px;color:var(--text-secondary);font-size:12px}
.database-row-field-value{min-width:0}
.database-row-value-button{display:block;width:100%;min-height:28px;border:0;border-radius:5px;padding:3px 4px;color:var(--text-primary);background:transparent;text-align:left;cursor:text}
.database-row-value-button:hover{background:var(--bg-surface-hover)}
.database-row-field-value>small{display:block;margin-top:5px;color:var(--text-secondary);font-size:10px}
.database-related-records{margin-top:16px}
.database-related-records h3,.database-activity-panel h3{display:flex;align-items:center;gap:8px;margin:0 0 10px;font-size:13px}
.database-related-records h3 span{color:var(--text-secondary);font-size:11px}
.database-related-link{display:flex;width:100%;align-items:center;gap:8px;border:0;border-bottom:1px solid var(--border-default);padding:9px 3px;color:var(--text-primary);background:transparent;text-align:left;cursor:pointer}
.database-related-link:hover{color:var(--accent-primary)}
.database-activity-panel{min-width:0;border-left:1px solid var(--border-default);padding:16px;background:var(--bg-surface-hover)}
.database-activity-panel h3{margin-bottom:15px}
.database-activity-panel h3 span{color:var(--text-secondary);font-size:10px;font-weight:400}
.database-activity-empty{color:var(--text-secondary);font-size:12px}
.database-activity-entry{display:grid;grid-template-columns:30px minmax(0,1fr);gap:8px;margin:12px 0}
.database-activity-avatar{display:grid;width:28px;height:28px;place-items:center;border:1px solid var(--border-default);border-radius:50%;color:var(--text-primary);background:var(--bg-surface);font-size:10px;font-weight:700}
.database-activity-avatar.agent{border-radius:8px;color:var(--accent-primary)}
.database-activity-entry b{font-size:12px}
.database-activity-entry time{display:block;margin-top:2px;color:var(--text-secondary);font-size:10px}
.database-activity-entry p{margin:6px 0 0;border:1px solid var(--border-default);border-radius:8px;padding:8px;color:var(--text-primary);background:var(--bg-surface);font-size:12px;line-height:1.45}
.database-agent-badge{margin-left:5px;border-radius:99px;padding:2px 5px;color:var(--accent-primary);background:var(--bg-surface);font-size:9px}
@media (max-width:650px){.database-card-backdrop{position:fixed;z-index:100;display:block;overflow:auto;padding:0;background:var(--bg-surface);backdrop-filter:none}.database-row-card{position:fixed;inset:0;width:auto;max-height:none;border:0;border-radius:0;box-shadow:none}.database-row-card-header{position:sticky;z-index:2;top:0;padding:22px 18px 14px;background:var(--bg-surface)}.database-row-card-header h2{font-size:20px}.database-row-card-body{display:flex;flex:1 1 auto;min-height:0;flex-direction:column;overflow-y:auto}.database-row-fields{padding:10px 18px 22px}.database-row-field{grid-template-columns:minmax(82px,105px) minmax(0,1fr);gap:9px}.database-activity-panel{border-top:1px solid var(--border-default);border-left:0;padding:14px 18px 32px}}
</style>
