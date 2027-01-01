<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <section class="sheet-form" aria-label="Form view">
    <header class="sheet-form-header">
      <div><span class="sheet-form-eyebrow">NEW RECORD</span><h2>{{ view.name }}</h2><p>Each response adds one row to this sheet.</p></div>
      <details class="sheet-form-fields-menu">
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
    <form v-else class="sheet-form-body" @submit.prevent="submit">
      <div v-for="column in visibleFields" :key="column.id" class="sheet-form-field">
        <label class="sheet-form-label" :for="`sheet-form-${column.id}`">{{ column.name }}<small v-if="column.type === 'currency'">{{ column.options.currency || 'USD' }}</small></label>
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
        <label v-if="column.type === 'person'" class="sheet-form-agent"><input v-model="agentDrafts[column.id]" type="checkbox" /> Agent</label>
        <input
          v-else-if="column.type === 'number' || column.type === 'currency'"
          :id="`sheet-form-${column.id}`"
          type="number"
          step="any"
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
        <span v-if="errors[column.id]" :id="`sheet-form-error-${column.id}`" class="sheet-form-error" role="alert">{{ errors[column.id] }}</span>
      </div>
      <p v-if="errors._form" class="sheet-form-error sheet-form-submit-error" role="alert">{{ errors._form }}</p>
      <div v-if="submitted" class="sheet-form-success" role="status">
        <span>Record added to the sheet.</span>
        <button type="button" @click="addAnother">Add another</button>
      </div>
      <button v-else type="submit" class="sheet-form-submit">Add record</button>
    </form>
  </section>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';

import type { SheetDbColumn, SheetDbRow } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { SheetViewComponentProps } from '../SheetViewRegistry';
import type { SheetFormDraftValue } from '../SheetFormController';

import { SheetDatabaseCellPresenter } from '../../database/SheetDatabaseCellPresenter';
import { SheetFormController } from '../SheetFormController';
import { SheetViewColumnPolicy } from '../SheetViewColumnPolicy';

const props = defineProps<SheetViewComponentProps>();
const presenter = new SheetDatabaseCellPresenter();
const columnPolicy = new SheetViewColumnPolicy();
const formController = new SheetFormController(props.database, props.sheetId, props.applyOperations);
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
const visibleFields = computed(() => fieldIds.value.map(id => availableColumns.value.find(column => column.id === id)).filter((column): column is SheetDbColumn => Boolean(column)));
const fieldOptions = computed(() => [
  ...visibleFields.value,
  ...availableColumns.value.filter(column => !fieldIds.value.includes(column.id)),
]);

watch(availableColumns, columns => {
  for (const column of columns) {
    if (drafts[column.id] !== undefined) continue;
    drafts[column.id] = column.type === 'checkbox' ? false : column.type === 'link' && column.options.allowMultiple ? [] : '';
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
</script>

<style scoped>
.sheet-form{display:flex;min-height:100%;flex-direction:column;align-items:center;overflow:auto;padding:22px 14px 30px;color:var(--text-primary);background:var(--bg-surface)}
.sheet-form-header,.sheet-form-body{width:min(620px,100%)}
.sheet-form-header{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;border-bottom:1px solid var(--border-default);padding-bottom:14px}
.sheet-form-eyebrow{color:var(--accent-primary);font-size:10px;font-weight:700;letter-spacing:.1em}
.sheet-form-header h2{margin:4px 0;font-size:19px;font-weight:600}
.sheet-form-header p,.sheet-form-fields-panel>p{margin:0;color:var(--text-secondary);font-size:12px}
.sheet-form-fields-menu{position:relative;flex:0 0 auto}
.sheet-form-fields-menu summary{border:1px solid var(--border-default);border-radius:7px;padding:7px 9px;color:var(--text-primary);background:var(--bg-surface);font-size:11px;cursor:pointer}
.sheet-form-fields-panel{position:absolute;z-index:5;top:34px;right:0;width:min(290px,calc(100vw - 30px));max-height:55vh;overflow:auto;border:1px solid var(--border-default);border-radius:9px;padding:10px;background:var(--bg-surface);box-shadow:var(--shadow-lg,0 12px 30px rgb(20 31 45 / 18%))}
.sheet-form-field-option{display:flex;align-items:center;justify-content:space-between;gap:8px;border-bottom:1px solid var(--border-default);padding:6px 0;font-size:11px}
.sheet-form-field-option>label{display:flex;min-width:0;align-items:center;gap:6px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sheet-form-field-option>span{display:flex;gap:3px}
.sheet-form-field-option button{width:25px;height:25px;border:1px solid var(--border-default);border-radius:5px;color:var(--text-primary);background:var(--bg-surface)}
.sheet-form-field-option button:disabled{opacity:.4}
.sheet-form-body{display:flex;flex-direction:column;gap:15px;padding:16px 0}
.sheet-form-field{display:grid;grid-template-columns:minmax(0,1fr);gap:6px}
.sheet-form-label{display:flex;align-items:center;justify-content:space-between;color:var(--text-primary);font-size:12px;font-weight:600}
.sheet-form-label small{color:var(--text-secondary);font-weight:400}
.sheet-form-field>input,.sheet-form-field>select,.sheet-form-field>textarea{box-sizing:border-box;width:100%;min-height:38px;border:1px solid var(--border-default);border-radius:7px;padding:8px 10px;color:var(--text-primary);background:var(--bg-surface);font:inherit;font-size:13px}
.sheet-form-field>select[multiple]{min-height:82px}
.sheet-form-field>textarea{min-height:75px;resize:vertical}
.sheet-form-field>input:focus,.sheet-form-field>select:focus,.sheet-form-field>textarea:focus{border-color:var(--border-focus);outline:2px solid color-mix(in srgb,var(--accent-primary) 16%,transparent)}
.sheet-form-field [aria-invalid="true"]{border-color:var(--status-error)}
.sheet-form-agent,.sheet-form-check{display:flex;align-items:center;gap:7px;color:var(--text-secondary);font-size:11px}
.sheet-form-readonly{color:var(--text-secondary);font-size:12px}
.sheet-form-error{color:var(--status-error);font-size:11px}
.sheet-form-submit-error{margin:0}
.sheet-form-submit,.sheet-form-success button{min-height:38px;border:0;border-radius:7px;padding:8px 14px;color:var(--text-on-accent,var(--bg-surface));background:var(--accent-primary);font-size:12px;font-weight:600;cursor:pointer}
.sheet-form-success{display:flex;align-items:center;justify-content:space-between;gap:10px;border:1px solid var(--border-default);border-radius:8px;padding:10px 12px;color:var(--text-primary);background:var(--bg-surface-hover);font-size:12px}
.sheet-form-success button{min-height:31px;padding:6px 10px}
.sheet-form-empty{width:min(620px,100%);margin:20px 0;color:var(--text-secondary);font-size:13px}
@media(max-width:520px){.sheet-form{padding:16px 12px 24px}.sheet-form-header{gap:8px}.sheet-form-header h2{font-size:17px}.sheet-form-fields-menu summary{padding:7px;font-size:10px}}
</style>
