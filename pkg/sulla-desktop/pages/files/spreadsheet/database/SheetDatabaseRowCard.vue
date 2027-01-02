<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div class="database-card-backdrop" :class="{ 'is-docked':isDocked }" @click.self="emit('close')">
    <section class="database-row-card" role="dialog" :aria-modal="!isDocked" :aria-label="`Row details: ${rowTitle}`">
      <div class="database-row-card-header">
        <div class="database-row-card-heading">
          <span class="database-eyebrow">{{ sheetName(activeSheetId) }} · ROW {{ row?.rowIndex === undefined ? '' : row.rowIndex + 1 }}</span>
          <div v-if="editingTitle && titleColumn" class="database-row-card-title-editor">
            <SheetDatabaseCellEditor
              :column="titleColumn"
              :value="row?.values[titleColumn.id]"
              :database="rawDatabase"
              :actor="props.actor"
              :files-data-source="props.filesDataSource"
              :collection-id="props.collectionId"
              @commit="saveTitle(titleColumn, $event)"
              @cancel="editingTitle = false"
              @new-status-option="addStatusOptionToColumn(titleColumn, $event)"
            />
          </div>
          <h2 v-else class="database-row-card-title-heading"><button type="button" class="database-row-card-title-button" aria-label="Edit row title" :disabled="!titleColumn || titleColumn.readOnly" @click="editingTitle = true">{{ rowTitle }}</button></h2>
          <div class="database-row-card-summary">
            <span v-if="rowIdentifier" class="database-row-identifier">{{ rowIdentifier }}</span>
            <template v-for="(column, index) in summaryColumns" :key="column.id">
              <span v-if="rowIdentifier || index > 0" class="database-summary-divider">·</span>
              <span v-if="column.type === 'date'" class="database-summary-date">{{ row ? presenter.dateMeta(row.values[column.id], column) : '' }}</span>
              <span v-else-if="column.type === 'status' && row?.values[column.id]?.type === 'status'" class="database-status-pill" :style="statusStyle(column, row?.values[column.id])">
                <span class="database-status-dot" />{{ statusLabel(row?.values[column.id]) }}
              </span>
              <SheetDatabaseCellView v-else :column="displayColumns.get(column.id) ?? column" :value="row?.values[column.id]" @open-row="openRow" />
            </template>
          </div>
        </div>
        <div class="database-row-card-actions">
          <button v-if="!isDocked && neighbors.previous" type="button" class="database-card-nav-btn" aria-label="Previous row" title="Previous row" @click="navigate(neighbors.previous)">⌃</button>
          <button v-if="!isDocked && neighbors.next" type="button" class="database-card-nav-btn" aria-label="Next row" title="Next row" @click="navigate(neighbors.next)">⌄</button>
          <button type="button" class="database-card-delete-btn" aria-label="Delete row" title="Delete row" @click="deleteRowDialogOpen = true">Delete</button>
          <button type="button" aria-label="Close row details" @click="emit('close')">×</button>
        </div>
      </div>
      <div class="database-row-card-body" :class="{ 'is-docked':isDocked }">
        <div class="database-row-fields">
          <template v-for="column in fields" :key="column.id">
            <div class="database-row-field">
              <span class="database-row-field-label"><span><SheetDatabaseTypeIcon :type="column.type" :size="13" /></span>{{ column.name }}</span>
              <div class="database-row-field-value">
                <SheetDatabaseCellEditor
                  v-if="editingColumnId === column.id"
                  :column="column"
                  :value="row?.values[column.id]"
                  :database="rawDatabase"
                  :actor="props.actor"
                  :files-data-source="props.filesDataSource"
                  :collection-id="props.collectionId"
                  @commit="saveCell(column, $event)"
                  @cancel="editingColumnId = ''"
                  @new-status-option="addStatusOptionToColumn(column, $event)"
                />
                <button v-else-if="column.type === 'status' && row?.values[column.id]?.type === 'status'" type="button" class="database-row-status-button" :disabled="column.readOnly" @click="editingColumnId = column.id">
                  <span class="database-status-pill" :style="statusStyle(column, row?.values[column.id])"><span class="database-status-dot" />{{ statusLabel(row?.values[column.id]) }}</span>
                </button>
                <button v-else-if="column.type === 'checkbox'" type="button" class="database-row-checkbox-button" :aria-checked="checkboxChecked(column)" :disabled="column.readOnly" role="checkbox" @click="toggleCheckbox(column)">
                  <span class="database-checkbox-view" :aria-label="checkboxChecked(column) ? 'Checked' : 'Unchecked'"><span :class="{ checked:checkboxChecked(column) }">{{ checkboxChecked(column) ? '✓' : '' }}</span></span>
                </button>
                <div v-else-if="column.type === 'link'" class="database-row-link-editor">
                  <div class="database-row-link-chips">
                    <span v-for="link in fieldLinkEntries(column)" :key="link.rowId" class="database-row-link-entry">
                      <button type="button" class="database-link-chip" @click="openRow(column.options.linkTargetSheetId || '', link.rowId)">↗ {{ link.label }}</button>
                      <button type="button" class="database-row-link-remove" :aria-label="`Unlink ${link.label}`" title="Unlink" @click="unlinkFieldLink(column, link.rowId)">×</button>
                    </span>
                    <button type="button" class="database-row-link-add" @click="toggleFieldLinkPicker(column)">＋ Link</button>
                  </div>
                  <div v-if="openFieldLinkColumnId === column.id" class="database-field-link-picker">
                    <input v-model="fieldLinkSearch" type="search" :aria-label="`Search ${column.name}`" placeholder="Search rows…" />
                    <label v-for="option in fieldLinkOptions(column)" :key="option.rowId" class="database-field-link-option">
                      <input type="checkbox" :checked="fieldLinkSelected(column, option.rowId)" @change="toggleFieldLink(column, option.rowId, $event)" />
                      <span>{{ option.title }}</span>
                    </label>
                    <p v-if="fieldLinkOptions(column).length === 0">No matching rows.</p>
                  </div>
                </div>
                <button v-else type="button" class="database-row-value-button" @click="editingColumnId = column.id">
                  <SheetDatabaseCellView :column="displayColumns.get(column.id) ?? column" :value="row?.values[column.id]" @open-row="openRow" />
                </button>
                <small v-if="column.type === 'rollup'">Calculated from linked rows</small>
              </div>
            </div>
            <div v-for="lookup in lookupFieldsFor(column.id)" :key="lookup.id" class="database-row-field database-row-lookup-field">
              <span class="database-row-field-label"><span><SheetDatabaseTypeIcon :type="lookup.column.type" :size="13" /></span>{{ lookup.column.name }}</span>
              <div class="database-row-field-value">
                <span v-if="lookup.column.type === 'status' && lookup.value.type === 'status'" class="database-status-pill" :style="statusStyle(lookup.column, lookup.value)">
                  <span class="database-status-dot" />{{ statusLabel(lookup.value) }}
                </span>
                <SheetDatabaseCellView v-else :column="lookup.column" :value="lookup.value" />
                <small>From {{ lookup.sourceSheetName }}</small>
              </div>
            </div>
          </template>

          <section v-if="filesColumn" class="database-row-attachments">
            <h3><span><SheetDatabaseTypeIcon type="files" :size="15" /></span>{{ filesHeading }} <small>{{ attachmentCount }}</small></h3>
            <div v-if="filesLoading && attachments.length === 0" class="database-attachments-loading">Loading files…</div>
            <div class="database-attachment-grid">
              <button v-for="attachment in attachments" :key="attachment.id" type="button" class="database-attachment" :title="attachment.path" @click="openAttachment(attachment)">
                <span class="database-attachment-preview">
                  <img v-if="attachment.previewUrl" :src="attachment.previewUrl" :alt="attachment.name" loading="lazy" />
                  <span v-else-if="attachment.mime === 'application/pdf'" class="database-attachment-document">▤</span>
                  <span v-else class="database-attachment-placeholder"><i /><i /></span>
                </span>
                <span class="database-attachment-name">{{ attachment.name }}</span>
                <small>{{ attachment.sizeLabel }}<span v-if="attachment.dateLabel"> · {{ attachment.dateLabel }}</span></small>
              </button>
              <button type="button" class="database-attachment-add" :disabled="filesLoading || !filesProvider" aria-label="Add a file" title="Add a file" @click="addAttachment">
                <span>＋</span>
              </button>
            </div>
            <small v-if="filesError" class="database-attachments-error">{{ filesError }}</small>
          </section>

          <section v-if="detailsColumn" class="database-row-details">
            <h3>{{ detailsColumn.name }}</h3>
            <textarea v-model="detailsDraft" :aria-label="detailsColumn.name" :placeholder="`Add ${detailsColumn.name.toLowerCase()}…`" :readonly="detailsColumn.readOnly" @blur="saveDetails" @keydown.meta.enter.prevent="saveDetails" @keydown.ctrl.enter.prevent="saveDetails" />
          </section>

          <section v-for="group in linkGroups" :key="`${group.sheetId}:${group.column.id}`" class="database-related-records">
            <div class="database-related-heading">
              <div><b>{{ group.sheetName }}</b><small>{{ group.rows.length }} linked · from {{ group.sheetName }} › {{ group.column.name }}</small></div>
              <button type="button" class="database-related-add" @click="toggleLinkPicker(group)">＋ Link a row</button>
            </div>
            <div v-if="openLinkGroupId === group.column.id" class="database-link-picker">
              <button v-for="candidate in linkCandidates(group)" :key="candidate.rowId" type="button" @click="linkRow(group, candidate)">
                <span>{{ presenter.titleParts(candidate, sourceColumns(group.sheetId)).title }}</span>
                <small>ROW {{ candidate.rowIndex + 1 }}</small>
              </button>
              <p v-if="linkCandidates(group).length === 0">Every row is already linked.</p>
            </div>
            <button v-for="linkedRow in linkedRecords(group)" :key="linkedRow.row.rowId" type="button" class="database-related-row" @click="openRow(group.sheetId, linkedRow.row.rowId)">
              <span v-if="linkedRow.statusColumn && linkedRow.statusValue?.type === 'status'" class="database-related-status database-status-pill" :style="statusStyle(linkedRow.statusColumn, linkedRow.statusValue)">
                <span class="database-status-dot" />{{ statusLabel(linkedRow.statusValue) }}
              </span>
              <span class="database-related-main">
                <b><span v-if="linkedRow.identifier">{{ linkedRow.identifier }} · </span>{{ linkedRow.title }}</b>
                <small>
                  <template v-if="linkedRow.dateColumn">{{ presenter.dateMeta(linkedRow.dateValue, linkedRow.dateColumn) || 'No date' }}</template>
                  <template v-if="linkedRow.dateColumn && linkedRow.ownerColumn"> · </template>
                  <template v-if="linkedRow.ownerColumn">{{ cellText(linkedRow.ownerValue, linkedRow.ownerColumn) }}</template>
                </small>
              </span>
              <span v-if="linkedRow.amountColumn" class="database-related-amount">{{ cellText(linkedRow.amountValue, linkedRow.amountColumn) }}</span>
            </button>
            <div v-if="group.rows.length === 0" class="database-related-empty">No linked {{ group.sheetName.toLowerCase() }} yet.</div>
          </section>

          <footer v-if="isDocked && activeSheetId !== (props.sourceSheetId ?? props.sheetId)" class="database-row-card-footer">
            <button type="button" @click="openInSheet">▦ Open in {{ sheetName(activeSheetId) }} sheet</button>
          </footer>
        </div>

        <aside v-if="!isDocked" class="database-activity-panel" aria-label="Activity">
          <h3>Activity <span>comments and changes</span></h3>
          <div class="database-activity-feed">
            <div v-if="activity.length === 0" class="database-activity-empty">Changes to this row will appear here.</div>
            <article v-for="(entry, index) in activity" :key="`${entry.at}:${entry.action}:${index}`" class="database-activity-entry">
              <span class="database-activity-avatar" :class="{ agent:entry.actor.kind === 'agent' }">{{ entry.actor.kind === 'agent' ? 'S' : presenterCell.initials(entry.actor.name) }}</span>
              <div>
                <b>{{ entry.actor.name }}</b><small v-if="entry.actor.kind === 'agent'" class="database-agent-badge">Agent</small>
                <time :datetime="entry.at">{{ activityTime(entry.at) }}</time>
                <p>{{ activityPresenter.text(entry) }}</p>
              </div>
            </article>
          </div>
          <div class="database-activity-composer">
            <textarea v-model="commentDraft" aria-label="Comment" placeholder="Comment, or @Sulla to ask for something" maxlength="500" @keydown.enter.exact.prevent="sendComment" />
            <button type="button" class="database-mention-button" aria-label="Mention Sulla" title="Mention Sulla" @click="commentDraft += '@Sulla '">@</button>
            <button type="button" aria-label="Send comment" title="Send comment" :disabled="!commentDraft.trim()" @click="sendComment">➤</button>
          </div>
          <small v-if="commentError" class="database-comment-error">{{ commentError }}</small>
        </aside>
      </div>
    </section>
    <SpreadsheetConfirmDialog
      :open="deleteRowDialogOpen"
      title="Delete this row?"
      :message="`Delete “${rowTitle}” from this sheet?`"
      confirm-label="Delete row"
      @cancel="deleteRowDialogOpen = false"
      @confirm="confirmDeleteRow"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, toRaw, watch } from 'vue';

import SheetDatabaseCellEditor from './SheetDatabaseCellEditor.vue';
import SheetDatabaseCellView from './SheetDatabaseCellView.vue';
import SheetDatabaseTypeIcon from './SheetDatabaseTypeIcon.vue';
import SpreadsheetConfirmDialog from '../SpreadsheetConfirmDialog.vue';
import { SheetDatabaseActivityPresenter } from './SheetDatabaseActivityPresenter';
import { SheetDatabaseCellPresenter } from './SheetDatabaseCellPresenter';
import { SheetDatabaseUiController } from './SheetDatabaseUiController';
import { SheetDatabaseRowCardCommentController } from './rowcard/SheetDatabaseRowCardCommentController';
import { SheetDatabaseRowCardFilesProvider, type SheetDatabaseRowCardAttachment } from './rowcard/SheetDatabaseRowCardFilesProvider';
import { SheetDatabaseRowCardLinkController } from './rowcard/SheetDatabaseRowCardLinkController';
import { SheetDatabaseRowCardPresenter, type SheetDatabaseRowCardLinkGroup } from './rowcard/SheetDatabaseRowCardPresenter';
import { SheetDatabaseStatusColorResolver } from '../chrome/SheetDatabaseStatusColorResolver';
import type { FilesDataSource } from '../../types';
import { SheetViewColumnPolicy } from '../views/SheetViewColumnPolicy';

import type {
  SheetDatabase,
  SheetDbActor,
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
  initialDocked?:boolean;
  sourceSheetId?:string;
  sheets:readonly SheetSummary[];
  actor:SheetDbActor;
  revision:number;
  applyOperations:(operations:readonly SheetDbOperation[]) => boolean;
  filesDataSource?:FilesDataSource;
  collectionId?:string;
  workbookPath?:string;
}>();
const emit = defineEmits<{ close:[]; 'open-sheet':[sheetId:string, rowId:string] }>();
const rawDatabase = computed(() => toRaw(props.database));
const presenterCell = new SheetDatabaseCellPresenter();
const presenter = computed(() => { void props.revision; return new SheetDatabaseRowCardPresenter(toRaw(props.database), props.sheets, presenterCell); });
const statusColorResolver = new SheetDatabaseStatusColorResolver();
const activityPresenter = computed(() => new SheetDatabaseActivityPresenter(rawDatabase.value, presenterCell));
const filesProvider = computed(() => props.filesDataSource ? new SheetDatabaseRowCardFilesProvider(props.filesDataSource) : null);
const linkController = computed(() => new SheetDatabaseRowCardLinkController(props.applyOperations));
const columnPolicy = new SheetViewColumnPolicy();
const activeSheetId = ref(props.sheetId);
const activeRowId = ref(props.rowId);
const editingColumnId = ref('');
const editingTitle = ref(false);
const dockedByLink = ref(Boolean(props.initialDocked));
const openLinkGroupId = ref('');
const openFieldLinkColumnId = ref('');
const fieldLinkSearch = ref('');
const detailsDraft = ref('');
const deleteRowDialogOpen = ref(false);
const commentDraft = ref('');
const commentError = ref('');
const filesLoading = ref(false);
const filesError = ref('');
const attachments = ref<SheetDatabaseRowCardAttachment[]>([]);
const controller = computed(() => new SheetDatabaseUiController(rawDatabase.value, activeSheetId.value, props.actor, props.applyOperations));
const row = computed(() => { void props.revision; return rawDatabase.value.getRow(activeSheetId.value, activeRowId.value); });
const table = computed(() => { void props.revision; return rawDatabase.value.schema().tables.find(candidate => candidate.sheetId === activeSheetId.value); });
const columns = computed(() => columnPolicy.visible(table.value?.columns ?? []));
const fields = computed(() => presenter.value.fieldColumns(columns.value));
const titleColumn = computed(() => {
  const identifier = columns.value.find(column => /^(?:row\s*)?(?:id|number|key|#)$/i.test(column.name.trim()));
  const primary = columns.value.find(column => column.primary) ?? columns.value[0];
  return primary?.id !== identifier?.id ? primary : columns.value.find(column => column.type === 'text' && column.id !== identifier?.id);
});
const displayColumns = computed(() => new Map(columns.value.map(column => [column.id, presenterCell.displayColumn(rawDatabase.value, column)] as const)));
const titleParts = computed(() => presenter.value.titleParts(row.value, columns.value));
const rowTitle = computed(() => titleParts.value.title);
const rowIdentifier = computed(() => titleParts.value.identifier);
const summaryColumns = computed(() => presenter.value.summaryColumns(columns.value));
const neighbors = computed(() => { void props.revision; return presenter.value.neighbors(activeSheetId.value, activeRowId.value); });
const lookups = computed(() => { void props.revision; return presenter.value.lookupFields(row.value, columns.value); });
const linkGroups = computed(() => { void props.revision; return row.value ? presenter.value.linkGroups(activeSheetId.value, activeRowId.value) : []; });
const isDocked = computed(() => dockedByLink.value);
const activity = computed(() => {
  void props.revision;
  return activityPresenter.value.visibleEntries(rawDatabase.value.activity(activeSheetId.value, activeRowId.value));
});
const detailsColumn = computed(() => presenter.value.longTextColumn(columns.value));
const detailsText = computed(() => presenter.value.longText(row.value, detailsColumn.value));
const filesColumn = computed(() => columns.value.find(column => column.type === 'files'));
const filesPaths = computed(() => {
  const value = filesColumn.value ? row.value?.values[filesColumn.value.id] : undefined;
  return value?.type === 'files' ? value.paths : [];
});
const filesHeading = computed(() => {
  const name = filesColumn.value?.name.trim() ?? 'Files';
  const normalized = name.toLowerCase();

  if (normalized.includes('photo')) return 'Photos and files';
  return normalized === 'files' ? name : `${name} and files`;
});
const attachmentCount = computed(() => attachments.value.length || filesPaths.value.length);
const attachmentLoadGeneration = ref(0);

watch(() => [props.sheetId, props.rowId] as const, () => {
  activeSheetId.value = props.sheetId;
  activeRowId.value = props.rowId;
  editingColumnId.value = '';
  editingTitle.value = false;
  dockedByLink.value = Boolean(props.initialDocked);
  openLinkGroupId.value = '';
  openFieldLinkColumnId.value = '';
  commentDraft.value = '';
});
watch(detailsText, value => { detailsDraft.value = value; }, { immediate:true });
watch(() => `${activeSheetId.value}:${activeRowId.value}:${props.collectionId ?? ''}:${props.workbookPath ?? ''}:${Boolean(props.filesDataSource)}:${filesPaths.value.join('\u0000')}`, () => { void loadAttachments(); }, { immediate:true });
watch(() => props.revision, () => {
  if (!rawDatabase.value.getRow(activeSheetId.value, activeRowId.value)) emit('close');
});

onMounted(() => document.addEventListener('keydown', onCardKeydown));
onBeforeUnmount(() => document.removeEventListener('keydown', onCardKeydown));

function lookupFieldsFor(sourceColumnId:string):ReturnType<SheetDatabaseRowCardPresenter['lookupFields']> {
  return lookups.value.filter(field => field.sourceColumnId === sourceColumnId);
}

function sourceColumns(sheetId:string):SheetDbColumn[] {
  return columnPolicy.visible(rawDatabase.value.schema().tables.find(candidate => candidate.sheetId === sheetId)?.columns ?? []);
}

function linkCandidates(group:SheetDatabaseRowCardLinkGroup):SheetDbRow[] {
  void props.revision;
  return presenter.value.linkCandidates(group, activeRowId.value);
}

function linkedRecords(group:SheetDatabaseRowCardLinkGroup):ReturnType<SheetDatabaseRowCardPresenter['linkedRecord']>[] {
  return group.rows.map(linkedRow => presenter.value.linkedRecord(linkedRow, group.sheetId));
}

function cellText(value:SheetDbCellValue | undefined, column:SheetDbColumn):string {
  return presenterCell.text(value, column);
}

function saveCell(column:SheetDbColumn, value:SheetDbCellValue):void {
  if (controller.value.updateCell(activeRowId.value, column, value)) editingColumnId.value = '';
}

function saveTitle(column:SheetDbColumn, value:SheetDbCellValue):void {
  if (controller.value.updateCell(activeRowId.value, column, value)) editingTitle.value = false;
}

function addStatusOptionToColumn(column:SheetDbColumn, rawLabel:string):void {
  const label = rawLabel.trim();
  if (column.type !== 'status' || column.readOnly || !label) return;
  const option = { id:globalThis.crypto.randomUUID(), label, color:'#2563eb' };
  const statusOptions = [...(column.options.statusOptions ?? []), option];
  const saved = props.applyOperations([
    { op:'update-column', sheetId:activeSheetId.value, columnId:column.id, patch:{ options:{ ...column.options, statusOptions } } },
    { op:'update-row', sheetId:activeSheetId.value, rowId:activeRowId.value, values:{ [column.id]:option.id } },
  ]);
  if (!saved) return;
  editingColumnId.value = '';
  editingTitle.value = false;
}

function toggleCheckbox(column:SheetDbColumn):void {
  const value = row.value?.values[column.id];
  const checked = value?.type === 'checkbox' && value.checked;
  controller.value.updateCell(activeRowId.value, column, { type:'checkbox', checked:!checked });
}

function checkboxChecked(column:SheetDbColumn):boolean {
  const value = row.value?.values[column.id];
  return value?.type === 'checkbox' && value.checked;
}

function saveDetails():void {
  const column = detailsColumn.value;
  if (!column) return;
  const current = row.value?.values[column.id];
  const currentText = current?.type === 'text' ? current.text : '';
  if (currentText === detailsDraft.value) return;
  const value:SheetDbCellValue = detailsDraft.value ? { type:'text', text:detailsDraft.value } : { type:'empty' };
  controller.value.updateCell(activeRowId.value, column, value);
}

function statusStyle(column:SheetDbColumn, value:SheetDbCellValue | undefined):Record<string, string> {
  if (value?.type !== 'status') return {};
  const option = column.options.statusOptions?.find(candidate => candidate.id === value.optionId);
  return { '--database-status-color':statusColorResolver.resolve(option?.color) };
}

function statusLabel(value:SheetDbCellValue | undefined):string {
  return value?.type === 'status' ? value.label : '';
}

function fieldLinkEntries(column:SheetDbColumn):{ rowId:string; label:string }[] {
  const value = row.value?.values[column.id];
  if (value?.type !== 'link') return [];
  return value.rowIds.map((rowId, index) => ({ rowId, label:value.labels[index] || rowId }));
}

function fieldLinkOptions(column:SheetDbColumn):{ rowId:string; title:string }[] {
  const targetSheetId = column.options.linkTargetSheetId;
  if (!targetSheetId) return [];
  const targetColumns = sourceColumns(targetSheetId);
  const search = fieldLinkSearch.value.trim().toLocaleLowerCase('en-US');
  return rawDatabase.value.listRows(targetSheetId).map(targetRow => ({
    rowId:targetRow.rowId,
    title:presenter.value.titleParts(targetRow, targetColumns).title,
  })).filter(option => !search || option.title.toLocaleLowerCase('en-US').includes(search));
}

function fieldLinkSelected(column:SheetDbColumn, rowId:string):boolean {
  return fieldLinkEntries(column).some(link => link.rowId === rowId);
}

function toggleFieldLinkPicker(column:SheetDbColumn):void {
  openFieldLinkColumnId.value = openFieldLinkColumnId.value === column.id ? '' : column.id;
  fieldLinkSearch.value = '';
}

function toggleFieldLink(column:SheetDbColumn, rowId:string, event:Event):void {
  const selected = (event.target as HTMLInputElement).checked;
  const current = fieldLinkEntries(column).map(link => link.rowId);
  const next = selected
    ? column.options.allowMultiple ? [...new Set([...current, rowId])] : [rowId]
    : current.filter(id => id !== rowId);
  controller.value.setLinks(activeRowId.value, column, next);
}

function unlinkFieldLink(column:SheetDbColumn, rowId:string):void {
  controller.value.setLinks(activeRowId.value, column, fieldLinkEntries(column).map(link => link.rowId).filter(id => id !== rowId));
}

function openRow(sheetId:string, rowId:string):void {
  if (!sheetId || !rowId || !rawDatabase.value.getRow(sheetId, rowId)) return;
  activeSheetId.value = sheetId;
  activeRowId.value = rowId;
  editingColumnId.value = '';
  editingTitle.value = false;
  openLinkGroupId.value = '';
  openFieldLinkColumnId.value = '';
  dockedByLink.value = true;
}

function navigate(nextRow:SheetDbRow | null):void {
  if (!nextRow) return;
  activeRowId.value = nextRow.rowId;
  editingColumnId.value = '';
  editingTitle.value = false;
  commentDraft.value = '';
}

function confirmDeleteRow():void {
  deleteRowDialogOpen.value = false;
  if (controller.value.deleteRow(activeRowId.value)) emit('close');
}

function onCardKeydown(event:KeyboardEvent):void {
  if (event.key !== 'Escape') return;
  if (event.target instanceof Element && event.target.closest('.spreadsheet-confirm-dialog')) return;
  if (document.querySelector('.spreadsheet-menu-drop, .sheet-view-dialog-backdrop, .sheet-view-name-backdrop, .spreadsheet-name-dialog-backdrop, dialog[open]')) return;
  if (deleteRowDialogOpen.value) deleteRowDialogOpen.value = false;
  else if (openFieldLinkColumnId.value) {
    openFieldLinkColumnId.value = '';
    fieldLinkSearch.value = '';
  }
  else if (openLinkGroupId.value) openLinkGroupId.value = '';
  else if (editingTitle.value || editingColumnId.value) {
    editingTitle.value = false;
    editingColumnId.value = '';
  }
  else emit('close');
  event.preventDefault();
  event.stopPropagation();
}

function toggleLinkPicker(group:SheetDatabaseRowCardLinkGroup):void {
  openLinkGroupId.value = openLinkGroupId.value === group.column.id ? '' : group.column.id;
}

function linkRow(group:SheetDatabaseRowCardLinkGroup, linkedRow:SheetDbRow):void {
  if (linkController.value.link(group, linkedRow, activeRowId.value)) {
    openLinkGroupId.value = '';
  }
}

function openInSheet():void {
  emit('open-sheet', activeSheetId.value, activeRowId.value);
  emit('close');
}

async function loadAttachments():Promise<void> {
  const generation = ++attachmentLoadGeneration.value;
  const sheetId = activeSheetId.value;
  const rowId = activeRowId.value;
  const paths = [...filesPaths.value];

  filesError.value = '';
  if (!filesColumn.value || !row.value) {
    if (generation === attachmentLoadGeneration.value) {
      attachments.value = [];
      filesLoading.value = false;
    }
    return;
  }
  const provider = filesProvider.value;
  if (!provider) {
    attachments.value = [];
    filesError.value = 'Files are unavailable for this spreadsheet.';
    filesLoading.value = false;
    return;
  }
  filesLoading.value = true;
  try {
    const nextAttachments = await provider.list(paths, props.collectionId ?? '', props.workbookPath ?? '');

    if (generation === attachmentLoadGeneration.value && sheetId === activeSheetId.value && rowId === activeRowId.value) {
      attachments.value = nextAttachments;
    }
  }
  finally {
    if (generation === attachmentLoadGeneration.value) filesLoading.value = false;
  }
}

async function addAttachment():Promise<void> {
  const targetColumn = filesColumn.value;
  if (!targetColumn || !row.value) return;
  const provider = filesProvider.value;
  if (!provider) {
    filesError.value = 'Files are unavailable for this spreadsheet.';
    return;
  }
  const targetSheetId = activeSheetId.value;
  const targetRowId = activeRowId.value;
  const targetPaths = [...filesPaths.value];
  const targetController = controller.value;
  const collectionId = props.collectionId ?? '';
  const generation = ++attachmentLoadGeneration.value;

  filesLoading.value = true;
  filesError.value = '';
  try {
    const result = await provider.add(targetPaths, collectionId, props.workbookPath ?? '', targetSheetId, targetRowId);

    if (result.uploaded > 0 && result.uploadedPaths.length === 0) {
      throw new Error('Files accepted the upload, but their paths could not be resolved for this row.');
    }
    if (result.uploadedPaths.length > 0) {
      const latestValue = rawDatabase.value.getRow(targetSheetId, targetRowId)?.values[targetColumn.id];
      const latestPaths = latestValue?.type === 'files' ? latestValue.paths : targetPaths;
      const nextPaths = [...new Set([...latestPaths, ...result.uploadedPaths])];
      const saved = targetController.updateCell(targetRowId, targetColumn, { type:'files', paths:nextPaths });

      if (!saved) throw new Error('The files uploaded, but their paths could not be linked to this row.');
    }
  }
  catch (error) {
    if (targetSheetId === activeSheetId.value && targetRowId === activeRowId.value) {
      filesError.value = error instanceof Error ? error.message : 'Could not add the file.';
    }
  }
  finally {
    if (generation === attachmentLoadGeneration.value && targetSheetId === activeSheetId.value && targetRowId === activeRowId.value) filesLoading.value = false;
  }
}

function openAttachment(attachment:SheetDatabaseRowCardAttachment):void {
  const provider = filesProvider.value;
  if (!provider) return;
  void provider.open(attachment).catch(error => { filesError.value = error instanceof Error ? error.message : 'Could not open the file.'; });
}

function sendComment():void {
  const comments = new SheetDatabaseRowCardCommentController(props.applyOperations);
  const text = commentDraft.value.trim();

  if (!text) return;
  if (text.length > 500) {
    commentError.value = 'Comments are limited to 500 characters.';
    return;
  }
  if (!comments.submit(activeSheetId.value, activeRowId.value, text)) {
    commentError.value = 'This comment could not be saved.';
    return;
  }
  commentDraft.value = '';
  commentError.value = '';
}

function sheetName(sheetId:string):string {
  return props.sheets.find(sheet => sheet.id === sheetId)?.name ?? 'Linked sheet';
}

function activityTime(at:string):string {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? at : new Intl.DateTimeFormat(undefined, { dateStyle:'medium', timeStyle:'short' }).format(date);
}
</script>

<style scoped src="./rowcard/SheetDatabaseRowCard.css"></style>
