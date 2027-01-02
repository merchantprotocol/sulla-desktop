<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <section class="sheet-form" aria-label="Form design view">
    <article class="sheet-form-card">
      <header class="sheet-form-card-header">
        <div class="sheet-form-card-copy">
          <span class="sheet-form-eyebrow">FORM VIEW · ADDS ROWS TO {{ sheetName }}</span>
          <h2 v-if="!editingTitle" class="sheet-form-title">
            {{ formTitle }}
            <button type="button" class="sheet-form-title-edit" aria-label="Edit form title" title="Edit form title" @click="beginTitleEdit">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m4 16.8-.8 4 4-.8L19.8 7.4a2.1 2.1 0 0 0-3-3L4 16.8Z"/><path d="m15.5 6.7 3 3"/></svg>
            </button>
          </h2>
          <input v-else ref="titleInput" v-model="titleDraft" class="sheet-form-title-input" aria-label="Form title" @blur="saveFormTitle" @keydown.enter.stop.prevent="saveFormTitle" @keydown.esc.stop.prevent="cancelFormTitle" />
          <p>Each answer fills a column. New rows are added to this sheet.</p>
        </div>
        <details ref="fieldsMenu" class="sheet-form-fields-menu">
          <summary>Form fields</summary>
          <div class="sheet-form-fields-panel">
            <p>Choose fields and arrange them in the form.</p>
            <div v-for="column in fieldOptions" :key="column.id" class="sheet-form-field-option">
              <label><input type="checkbox" :checked="fieldIds.includes(column.id)" @change="toggleField(column.id, $event)" /> {{ column.name }}</label>
              <span>
                <button type="button" :aria-label="`Move ${column.name} up`" :disabled="!fieldIds.includes(column.id) || fieldIds.indexOf(column.id) === 0" @click="moveField(column.id, -1)">↑</button>
                <button type="button" :aria-label="`Move ${column.name} down`" :disabled="!fieldIds.includes(column.id) || fieldIds.indexOf(column.id) === fieldIds.length - 1" @click="moveField(column.id, 1)">↓</button>
              </span>
            </div>
          </div>
        </details>
      </header>
      <p v-if="visibleFields.length === 0" class="sheet-form-empty" role="status">Add visible columns to this table to create a form.</p>
      <form v-else class="sheet-form-questions" aria-label="Form response" @submit.prevent="submit">
        <div v-for="column in visibleFields" :key="column.id" class="sheet-form-question">
          <span class="sheet-form-question-icon" :class="`type-${column.type}`" aria-hidden="true"><SheetDatabaseTypeIcon :type="column.type" :size="14" /></span>
          <div class="sheet-form-question-copy">
            <label :for="`sheet-form-${column.id}`">{{ column.name }}</label>
            <small>{{ formController.fieldControlLabel(column) }}</small>
          </div>
          <div class="sheet-form-question-control">
            <input
              v-if="column.type === 'text' || column.type === 'person' || column.type === 'url' || column.type === 'contact'"
              :id="`sheet-form-${column.id}`"
              :type="inputType(column)"
              :value="textValue(column.id)"
              :placeholder="column.type === 'person' ? 'Name' : ''"
              :aria-invalid="Boolean(errors[column.id])"
              :aria-describedby="errors[column.id] ? `sheet-form-error-${column.id}` : undefined"
              @input="setText(column.id, $event)"
            />
            <input
              v-else-if="column.type === 'number' || column.type === 'currency'"
              :id="`sheet-form-${column.id}`"
              type="text"
              inputmode="decimal"
              :value="textValue(column.id)"
              :aria-invalid="Boolean(errors[column.id])"
              @input="setText(column.id, $event)"
            />
            <input
              v-else-if="column.type === 'date'"
              :id="`sheet-form-${column.id}`"
              :type="column.options.withTime ? 'datetime-local' : 'date'"
              :value="textValue(column.id)"
              :aria-invalid="Boolean(errors[column.id])"
              @input="setText(column.id, $event)"
            />
            <select v-else-if="column.type === 'status'" :id="`sheet-form-${column.id}`" :value="textValue(column.id)" :aria-invalid="Boolean(errors[column.id])" @change="setText(column.id, $event)">
              <option value="">Choose status…</option>
              <option v-for="option in column.options.statusOptions || []" :key="option.id" :value="option.id">{{ option.label }}</option>
            </select>
            <label v-else-if="column.type === 'checkbox'" class="sheet-form-check"><input :id="`sheet-form-${column.id}`" type="checkbox" :checked="booleanValue(column.id)" @change="setBoolean(column.id, $event)" /> Yes</label>
            <select v-else-if="column.type === 'link' && column.options.allowMultiple" :id="`sheet-form-${column.id}`" multiple :value="linkValue(column.id)" :aria-invalid="Boolean(errors[column.id])" @change="setLinks(column.id, $event)">
              <option v-for="row in targetRows(column)" :key="row.rowId" :value="row.rowId">{{ targetLabel(column, row.rowId) }}</option>
            </select>
            <select v-else-if="column.type === 'link'" :id="`sheet-form-${column.id}`" :value="textValue(column.id)" :aria-invalid="Boolean(errors[column.id])" @change="setText(column.id, $event)">
              <option value="">No linked row</option>
              <option v-for="row in targetRows(column)" :key="row.rowId" :value="row.rowId">{{ targetLabel(column, row.rowId) }}</option>
            </select>
            <textarea v-else-if="column.type === 'files'" :id="`sheet-form-${column.id}`" :value="textValue(column.id)" placeholder="One Sulla Files path per line" @input="setText(column.id, $event)" />
            <output v-else-if="column.type === 'rollup'" class="sheet-form-readonly">Calculated from linked rows</output>
            <span v-if="column.type === 'person'" class="sheet-form-agent"><label><input v-model="agentDrafts[column.id]" type="checkbox" /> Agent</label></span>
            <span v-if="errors[column.id]" :id="`sheet-form-error-${column.id}`" class="sheet-form-error" role="alert">{{ errors[column.id] }}</span>
          </div>
        </div>
        <p v-if="errors._form" class="sheet-form-error sheet-form-submit-error" role="alert">{{ errors._form }}</p>
        <div v-if="submitted" class="sheet-form-success" role="status">
          <span>Row added to the sheet.</span>
          <button type="button" @click="addAnother">Add another</button>
        </div>
        <button v-else type="submit" class="sheet-form-submit">Submit</button>
      </form>
      <div class="sheet-form-used-by">
        <span class="sheet-form-used-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M20.2 11.2a8.2 8.2 0 1 1-2.4-5.8"/><path d="M20.2 4.5v6.7h-6.7"/><path d="M12 8.2v3.9l2.7 1.7"/></svg></span>
        <b>Used by</b>
        <small v-if="pageReference">{{ pageTitle }}<span v-if="pageLocation"> in {{ pageLocation }}</span></small>
        <small v-else>No connected page</small>
      </div>
      <div class="sheet-form-actions">
        <a v-if="pageReference" class="sheet-form-action" :href="pageReference" target="_blank" rel="noopener noreferrer"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.2 11.2a8.2 8.2 0 1 1-2.4-5.8"/><path d="M20.2 4.5v6.7h-6.7"/><path d="M12 8.2v3.9l2.7 1.7"/></svg>See it on the site</a>
        <span v-else class="sheet-form-action-tooltip" title="Connect an HTML page to enable this action."><button type="button" class="sheet-form-action" disabled><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.2 11.2a8.2 8.2 0 1 1-2.4-5.8"/><path d="M20.2 4.5v6.7h-6.7"/><path d="M12 8.2v3.9l2.7 1.7"/></svg>See it on the site</button></span>
        <span class="sheet-form-action-tooltip" :title="pageReference ? 'Copy the connected page link.' : 'Connect an HTML page to enable this action.'"><button type="button" class="sheet-form-action" :disabled="!pageReference" @click="copyFormLink">↗&nbsp; Copy form link</button></span>
        <span v-if="copyStatus" class="sheet-form-copy-status" role="status">{{ copyStatus }}</span>
      </div>
    </article>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, toRaw, watch } from 'vue';

import type { SheetDbColumn, SheetDbRow } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { SheetViewComponentProps } from '../SheetViewRegistry';
import type { SheetFormDraftValue } from '../SheetFormController';

import SheetDatabaseTypeIcon from '../../database/SheetDatabaseTypeIcon.vue';
import { SheetDatabaseCellPresenter } from '../../database/SheetDatabaseCellPresenter';
import { SheetFormController } from '../SheetFormController';
import { SheetViewColumnPolicy } from '../SheetViewColumnPolicy';

const props = defineProps<SheetViewComponentProps>();
const presenter = new SheetDatabaseCellPresenter();
const columnPolicy = new SheetViewColumnPolicy();
const formController = new SheetFormController(() => toRaw(props.database), props.sheetId, props.applyOperations);
const copyStatus = ref('');
const formTitle = ref(props.view.name);
const titleDraft = ref(props.view.name);
const editingTitle = ref(false);
const titleInput = ref<HTMLInputElement | null>(null);
const fieldsMenu = ref<HTMLDetailsElement | null>(null);
const drafts = reactive<Record<string, SheetFormDraftValue>>({});
const agentDrafts = reactive<Record<string, boolean>>({});
const errors = ref<Record<string, string>>({});
const submitted = ref(false);
const availableColumns = computed(() => {
  void props.revision;
  const hidden = new Set(props.view.hiddenColumnIds ?? []);
  return columnPolicy.visible(props.database.schema().tables.find(table => table.sheetId === props.sheetId)?.columns ?? [])
    .filter(column => !column.readOnly && !hidden.has(column.id));
});
const fieldIds = computed(() => {
  const availableIds = new Set(availableColumns.value.map(column => column.id));
  const saved = props.view.formColumnIds;
  const ids = saved?.length ? saved : availableColumns.value.map(column => column.id);
  return ids.filter((id, index) => availableIds.has(id) && ids.indexOf(id) === index);
});
const visibleFields = computed(() => fieldIds.value.map(id => availableColumns.value.find(column => column.id === id)).filter((column):column is SheetDbColumn => Boolean(column)));
const fieldOptions = computed(() => [
  ...visibleFields.value,
  ...availableColumns.value.filter(column => !fieldIds.value.includes(column.id)),
]);
const sheetName = computed(() => {
  void props.revision;
  return props.database.schema().tables.find(table => table.sheetId === props.sheetId)?.sheetName || 'this sheet';
});
const connectedPage = computed(() => {
  void props.revision;
  return formController.connectedPage();
});
const pageReference = computed(() => formController.pageReference(connectedPage.value));
const pagePathParts = computed(() => (connectedPage.value?.pagePath ?? '').split(/[\\/]/).filter(Boolean));
const pageTitle = computed(() => pagePathParts.value.at(-1) || 'Connected page');
const pageLocation = computed(() => pagePathParts.value.slice(0, -1).join(' › '));

watch(() => props.view.name, name => {
  if (!editingTitle.value) formTitle.value = name;
});

watch(availableColumns, columns => {
  for (const column of columns) {
    if (drafts[column.id] !== undefined) continue;
    drafts[column.id] = column.type === 'checkbox' ? false : column.type === 'link' && column.options.allowMultiple ? [] : '';
    agentDrafts[column.id] = false;
  }
}, { immediate:true });

function textValue(columnId:string):string {
  const value = drafts[columnId];
  return typeof value === 'string' ? value : '';
}

function linkValue(columnId:string):string[] {
  const value = drafts[columnId];
  return Array.isArray(value) ? value : [];
}

function booleanValue(columnId:string):boolean { return drafts[columnId] === true; }

function setText(columnId:string, event:Event):void { drafts[columnId] = (event.target as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement).value; }
function setBoolean(columnId:string, event:Event):void { drafts[columnId] = (event.target as HTMLInputElement).checked; }
function setLinks(columnId:string, event:Event):void { drafts[columnId] = Array.from((event.target as HTMLSelectElement).selectedOptions).map(option => option.value); }

function inputType(column:SheetDbColumn):string {
  if (column.type === 'url') return 'url';
  if (column.type === 'contact' && column.options.contactKind === 'email') return 'email';
  if (column.type === 'contact' && column.options.contactKind === 'phone') return 'tel';
  return 'text';
}

function targetRows(column:SheetDbColumn):readonly SheetDbRow[] {
  return column.options.linkTargetSheetId ? props.database.listRows(column.options.linkTargetSheetId) : [];
}

function targetLabel(column:SheetDbColumn, rowId:string):string {
  const sheetId = column.options.linkTargetSheetId;
  if (!sheetId) return rowId;
  const table = props.database.schema().tables.find(candidate => candidate.sheetId === sheetId);
  const primary = table?.columns.find(candidate => candidate.primary) ?? table?.columns[0];
  const row = props.database.getRow(sheetId, rowId);
  const value = primary && row ? row.values[primary.id] : undefined;
  return primary && value ? presenter.text(value, primary) || `Row ${(row?.rowIndex ?? 0) + 1}` : 'Linked row';
}

function submit():void {
  const values:Record<string, SheetFormDraftValue> = { ...drafts };
  for (const column of visibleFields.value) {
    if (column.type === 'person' && agentDrafts[column.id] && typeof values[column.id] === 'string' && values[column.id]) {
      values[column.id] = `agent:${values[column.id]}`;
    }
  }
  const result = formController.submit(visibleFields.value, values);
  errors.value = { ...result.errors };
  if (result.ok) submitted.value = true;
}

function addAnother():void {
  formController.reset();
  submitted.value = false;
  errors.value = {};
  for (const column of availableColumns.value) {
    drafts[column.id] = column.type === 'checkbox' ? false : column.type === 'link' && column.options.allowMultiple ? [] : '';
    agentDrafts[column.id] = false;
  }
}

async function copyFormLink():Promise<void> {
  if (!pageReference.value) return;
  try {
    await navigator.clipboard.writeText(pageReference.value);
    copyStatus.value = 'Form link copied.';
  }
  catch {
    copyStatus.value = 'Could not copy the form link.';
  }
}

function saveFieldIds(nextIds:readonly string[]):void {
  props.applyOperations([{ op:'save-view', view:{ ...props.view, formColumnIds:[...nextIds] } }]);
}

function toggleField(columnId:string, event:Event):void {
  const checked = (event.target as HTMLInputElement).checked;
  const next = [...fieldIds.value];
  if (checked && !next.includes(columnId)) next.push(columnId);
  if (!checked) {
    const index = next.indexOf(columnId);
    if (index >= 0) next.splice(index, 1);
  }
  if (next.length > 0) saveFieldIds(next);
}

function moveField(columnId:string, direction:-1 | 1):void {
  const current = [...fieldIds.value];
  const index = current.indexOf(columnId);
  const target = index + direction;
  if (index < 0 || target < 0 || target >= current.length) return;
  [current[index], current[target]] = [current[target], current[index]];
  saveFieldIds(current);
}

async function beginTitleEdit():Promise<void> {
  titleDraft.value = formTitle.value;
  editingTitle.value = true;
  await nextTick();
  titleInput.value?.focus();
  titleInput.value?.select();
}

function saveFormTitle():void {
  if (!editingTitle.value) return;
  const nextTitle = titleDraft.value.trim();
  if (nextTitle && nextTitle !== formTitle.value && props.applyOperations([{ op:'save-view', view:{ ...props.view, name:nextTitle } }])) {
    formTitle.value = nextTitle;
  }
  else titleDraft.value = formTitle.value;
  editingTitle.value = false;
}

function cancelFormTitle():void {
  titleDraft.value = formTitle.value;
  editingTitle.value = false;
}

function closeFieldsMenu():void {
  if (fieldsMenu.value) fieldsMenu.value.open = false;
}

function closeFieldsMenuOnOutside(event:MouseEvent):void {
  if (event.target instanceof Node && fieldsMenu.value && !fieldsMenu.value.contains(event.target)) closeFieldsMenu();
}

function closeFieldsMenuOnEscape(event:KeyboardEvent):void {
  if (event.key !== 'Escape' || !fieldsMenu.value?.open) return;
  closeFieldsMenu();
  event.stopPropagation();
}

onMounted(() => {
  document.addEventListener('click', closeFieldsMenuOnOutside);
  document.addEventListener('keydown', closeFieldsMenuOnEscape);
});

onBeforeUnmount(() => {
  document.removeEventListener('click', closeFieldsMenuOnOutside);
  document.removeEventListener('keydown', closeFieldsMenuOnEscape);
});
</script>

<style scoped>
.sheet-form{display:flex;width:100%;height:100%;min-height:0;box-sizing:border-box;align-items:flex-start;justify-content:center;overflow-y:auto;overflow-x:hidden;padding:24px 16px 36px;color:var(--text-primary);background:var(--bg-surface)}
.sheet-form-card{box-sizing:border-box;width:min(520px,100%);min-height:600px;border-radius:20px;padding:22px;background:var(--bg-page);box-shadow:var(--shadow-sm),inset 0 0 0 1px var(--border-default)}
.sheet-form-card-header{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding-bottom:14px}
.sheet-form-card-copy{min-width:0}
.sheet-form-eyebrow{color:var(--text-secondary);font-size:11px;font-weight:500;letter-spacing:.02em;text-transform:uppercase}
.sheet-form-card-header h2{margin:4px 0;font-size:18px;font-weight:600;letter-spacing:-.02em}
.sheet-form-title{display:flex;align-items:center;gap:7px}
.sheet-form-title-edit{display:grid;width:25px;height:25px;place-items:center;border:1px solid transparent;border-radius:6px;padding:4px;color:var(--text-secondary);background:transparent;cursor:pointer}
.sheet-form-title-edit:hover{border-color:var(--border-default);color:var(--text-primary);background:var(--bg-surface)}
.sheet-form-title-edit svg,.sheet-form-action svg,.sheet-form-used-icon svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
.sheet-form-title-input{width:min(100%,340px);min-height:30px;box-sizing:border-box;border:1px solid var(--accent-primary);border-radius:6px;padding:4px 7px;color:var(--text-primary);background:var(--bg-surface);font:inherit;font-size:18px;font-weight:600}
.sheet-form-card-header p{margin:0;color:var(--text-secondary);font-size:13px}
.sheet-form-fields-menu{position:relative;flex:0 0 auto}
.sheet-form-fields-menu summary{border:1px solid var(--border-default);border-radius:7px;padding:7px 9px;color:var(--text-primary);background:var(--bg-surface);font-size:11px;cursor:pointer}
.sheet-form-fields-panel{position:absolute;z-index:5;top:34px;right:0;width:min(290px,calc(100vw - 30px));max-height:55vh;overflow:auto;border:1px solid var(--border-default);border-radius:9px;padding:10px;background:var(--bg-page);box-shadow:var(--shadow-lg,0 12px 30px rgb(20 31 45 / 18%))}
.sheet-form-fields-panel>p{margin:0;color:var(--text-secondary);font-size:12px}
.sheet-form-field-option{display:flex;align-items:center;justify-content:space-between;gap:8px;border-bottom:1px solid var(--border-default);padding:6px 0;font-size:11px}
.sheet-form-field-option>label{display:flex;min-width:0;align-items:center;gap:6px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sheet-form-field-option>span{display:flex;gap:3px}
.sheet-form-field-option button{width:25px;height:25px;border:1px solid var(--border-default);border-radius:5px;color:var(--text-primary);background:var(--bg-surface)}
.sheet-form-field-option button:disabled{opacity:.4}
.sheet-form-questions{padding-top:4px}
.sheet-form-question{display:flex;min-height:40px;align-items:center;gap:10px;border-top:1px solid var(--border-default);padding:8px 0}
.sheet-form-question-icon,.sheet-form-used-icon{display:grid;width:16px;flex:0 0 16px;place-items:center;color:var(--text-secondary);font-size:13px}
.sheet-form-question-copy{display:flex;min-width:0;flex-direction:column;gap:2px}
.sheet-form-question-copy b,.sheet-form-used-by>b{font-size:13px;font-weight:500}
.sheet-form-question-copy small{color:var(--text-muted,var(--text-secondary));font-size:10px}
.sheet-form-question-control{display:flex;min-width:0;max-width:55%;margin-left:auto;flex:0 1 55%;flex-direction:column;align-items:stretch;gap:4px;color:var(--text-secondary);font-size:12px;text-align:right}
.sheet-form-question-control>input,.sheet-form-question-control>select,.sheet-form-question-control>textarea{box-sizing:border-box;width:100%;min-height:30px;border:1px solid var(--border-default);border-radius:6px;padding:5px 7px;color:var(--text-primary);background:var(--bg-surface);font:inherit;font-size:12px;text-align:left}
.sheet-form-question-control>textarea{min-height:56px;resize:vertical}
.sheet-form-question-control>select[multiple]{min-height:62px}
.sheet-form-question-copy label{font-size:13px;font-weight:500}
.sheet-form-question-copy label span{color:var(--status-error)}
.sheet-form-agent,.sheet-form-check{display:flex;align-items:center;gap:7px;color:var(--text-secondary);font-size:11px;text-align:left}
.sheet-form-readonly{color:var(--text-secondary);font-size:12px;text-align:left}
.sheet-form-error{color:var(--status-error);font-size:11px;text-align:left}
.sheet-form-submit-error{margin:0}
.sheet-form-submit,.sheet-form-success button{min-height:36px;border:0;border-radius:7px;padding:8px 14px;color:var(--text-on-accent,var(--bg-surface));background:var(--accent-primary);font-size:12px;font-weight:600;cursor:pointer}
.sheet-form-submit{margin-top:16px}
.sheet-form-success{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:16px;border:1px solid var(--border-default);border-radius:8px;padding:10px 12px;color:var(--text-primary);background:var(--bg-surface-hover);font-size:12px}
.sheet-form-success button{min-height:31px;padding:6px 10px}
.sheet-form-used-by{display:flex;min-height:40px;align-items:center;gap:10px;border-top:1px solid var(--border-default);border-bottom:1px solid var(--border-default);padding:8px 0}
.sheet-form-used-by small{margin-left:auto;color:var(--text-secondary);font-size:12px;text-align:right}
.sheet-form-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:16px}
.sheet-form-action-tooltip{display:inline-flex}
.sheet-form-action{display:inline-flex;min-height:31px;align-items:center;justify-content:center;gap:6px;border:1px solid var(--border-default);border-radius:7px;padding:6px 11px;color:var(--text-primary);background:var(--bg-surface);font:inherit;font-size:12px;text-decoration:none;cursor:pointer}
.sheet-form-action:hover:not(:disabled){border-color:var(--border-strong);background:var(--bg-surface-hover)}
.sheet-form-action:disabled{color:var(--text-muted,var(--text-secondary));cursor:not-allowed;opacity:.65}
.sheet-form-copy-status{color:var(--text-secondary);font-size:11px}
.sheet-form-empty{margin:18px 0;color:var(--text-secondary);font-size:13px}
@media(max-width:520px){.sheet-form{padding:16px 12px 36px}.sheet-form-card{min-height:0;padding:18px}.sheet-form-card-header{gap:8px}.sheet-form-card-header h2,.sheet-form-title-input{font-size:17px}.sheet-form-question{display:grid;grid-template-columns:16px minmax(0,1fr);align-items:start;gap:5px 8px}.sheet-form-question-icon{grid-column:1;grid-row:1;margin-top:1px}.sheet-form-question-copy{grid-column:2;grid-row:1}.sheet-form-question-control{grid-column:2;grid-row:2;width:100%;max-width:none;margin:0;white-space:normal;text-align:left}.sheet-form-actions{flex-direction:column;align-items:stretch;margin-top:18px}.sheet-form-action-tooltip,.sheet-form-action{width:100%}.sheet-form-fields-menu summary{padding:7px;font-size:10px}}
</style>
