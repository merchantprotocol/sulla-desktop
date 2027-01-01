<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <article class="sheet-board-card" draggable="true" @dragstart="startDrag">
    <button type="button" class="sheet-board-card-open" :aria-label="`Open ${title}`" @click="emit('open', row.rowId)">
      <span v-if="jobId" class="sheet-board-card-number">{{ jobId }}</span>
      <strong>{{ title }}</strong>
    </button>
    <button
      v-if="customerColumn && customerValue?.type === 'link' && customerRowId"
      type="button"
      class="sheet-board-card-customer"
      :aria-label="`Open customer ${customerLabel}`"
      @click.stop="emit('open-linked-row', customerColumn.options.linkTargetSheetId || '', customerRowId)"
    >
      <span aria-hidden="true">↗</span><span>{{ customerLabel }}</span>
    </button>
    <div class="sheet-board-card-details">
      <span class="sheet-board-card-owner" :title="ownerName">
        <span class="sheet-board-card-avatar" aria-hidden="true">{{ ownerInitials }}</span>
      </span>
      <span class="sheet-board-card-due">{{ dueLabel }}</span>
      <span v-if="photoCount > 0" class="sheet-board-card-photos" :aria-label="`${photoCount} photos`"><span aria-hidden="true">▧</span>{{ photoCount }}</span>
      <strong class="sheet-board-card-price">{{ priceLabel }}</strong>
    </div>
    <details class="sheet-board-card-menu" @click.stop>
      <summary :aria-label="`Move ${title} to another status`" title="Move card">···</summary>
      <div class="sheet-board-card-menu-items" role="menu" :aria-label="`Move ${title}`">
        <button
          v-for="option in statusOptions"
          :key="option.id"
          type="button"
          role="menuitem"
          :disabled="option.id === currentOptionId"
          @click.stop="moveTo(option, $event)"
        >{{ option.label }}</button>
      </div>
    </details>
  </article>
</template>

<script setup lang="ts">
import { computed } from 'vue';

import type { SheetDbCellValue, SheetDbColumn, SheetDbRow, SheetDbStatusOption } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

const props = defineProps<{
  row:SheetDbRow;
  columns:readonly SheetDbColumn[];
  statusColumnId:string;
  statusOptions:readonly SheetDbStatusOption[];
  hiddenColumnIds:readonly string[];
}>();
const emit = defineEmits<{
  open:[rowId:string];
  'open-linked-row':[sheetId:string, rowId:string];
  move:[rowId:string, option:SheetDbStatusOption];
}>();
const primaryColumn = computed(() => props.columns.find(column => column.primary) ?? props.columns.find(column => column.type === 'text'));
const idColumn = computed(() => props.columns.find(column => /^(job\s*)?(id|number|key|#)$/i.test(column.name.trim())));
const titleValue = computed(() => textValue(primaryColumn.value ? props.row.values[primaryColumn.value.id] : undefined));
const parsedPrimary = computed(() => titleValue.value.match(/^\s*([\dA-Za-z-]{3,})\s+(.+?)\s*$/));
const jobId = computed(() => textValue(idColumn.value ? props.row.values[idColumn.value.id] : undefined) || parsedPrimary.value?.[1] || '');
const title = computed(() => parsedPrimary.value?.[2] || titleValue.value || 'Untitled job');
const visibleColumns = computed(() => props.columns.filter(column => !props.hiddenColumnIds.includes(column.id)));
const customerColumn = computed(() => visibleColumns.value.find(column => column.type === 'link' && /customer/i.test(column.name))
  ?? visibleColumns.value.find(column => column.type === 'link'));
const customerValue = computed(() => customerColumn.value ? props.row.values[customerColumn.value.id] : undefined);
const customerRowId = computed(() => {
  const value = customerValue.value;
  return value?.type === 'link' ? value.rowIds[0] ?? '' : '';
});
const customerLabel = computed(() => {
  const value = customerValue.value;
  return value?.type === 'link' ? value.labels[0] || 'Customer' : 'Customer';
});
const ownerColumn = computed(() => visibleColumns.value.find(column => /owner/i.test(column.name) && (column.type === 'person' || column.type === 'text'))
  ?? visibleColumns.value.find(column => column.type === 'person'));
const ownerValue = computed(() => ownerColumn.value ? props.row.values[ownerColumn.value.id] : undefined);
const ownerName = computed(() => textValue(ownerValue.value).replace(/^agent:/i, '') || 'Unassigned');
const ownerInitials = computed(() => ownerName.value.split(/\s+/).filter(Boolean).slice(0, 2).map(name => name[0]?.toLocaleUpperCase('en-US')).join('') || '—');
const dueColumn = computed(() => visibleColumns.value.find(column => /due/i.test(column.name) && column.type === 'date')
  ?? visibleColumns.value.find(column => column.type === 'date'));
const dueValue = computed(() => dueColumn.value ? props.row.values[dueColumn.value.id] : undefined);
const dueLabel = computed(() => {
  const value = dueValue.value;
  return value?.type === 'date' ? dateLabel(value.iso) : 'No date';
});
const photosColumn = computed(() => visibleColumns.value.find(column => /photo|file/i.test(column.name) && column.type === 'files')
  ?? visibleColumns.value.find(column => column.type === 'files'));
const photosValue = computed(() => photosColumn.value ? props.row.values[photosColumn.value.id] : undefined);
const photoCount = computed(() => photosValue.value?.type === 'files' ? photosValue.value.paths.length : 0);
const priceColumn = computed(() => visibleColumns.value.find(column => column.type === 'currency' && /price|value|amount|total/i.test(column.name))
  ?? visibleColumns.value.find(column => column.type === 'currency'));
const priceValue = computed(() => priceColumn.value ? props.row.values[priceColumn.value.id] : undefined);
const priceLabel = computed(() => formatPrice(priceValue.value, priceColumn.value));
const currentOptionId = computed(() => {
  const value = props.row.values[props.statusColumnId];
  return value?.type === 'status' ? value.optionId : '';
});

function textValue(value:SheetDbCellValue | undefined):string {
  if (value?.type === 'text' || value?.type === 'person' || value?.type === 'url' || value?.type === 'contact') return value.text;
  if (value?.type === 'number' || value?.type === 'currency') return String(value.value);
  return '';
}

function dateLabel(iso:string):string {
  const date = new Date(`${iso}T12:00:00`);
  return Number.isNaN(date.getTime()) ? iso : new Intl.DateTimeFormat('en-US', { weekday:'short', month:'short', day:'numeric' }).format(date);
}

function formatPrice(value:SheetDbCellValue | undefined, column:SheetDbColumn | undefined):string {
  if (value?.type !== 'currency' && value?.type !== 'number') return '—';
  try {
    return new Intl.NumberFormat('en-US', {
      style:'currency',
      currency:column?.options.currency || 'USD',
      maximumFractionDigits:0,
    }).format(value.value);
  }
  catch {
    return `$${Math.round(value.value).toLocaleString('en-US')}`;
  }
}

function startDrag(event:DragEvent):void {
  if (!event.dataTransfer) return;
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', props.row.rowId);
}

function moveTo(option:SheetDbStatusOption, event:MouseEvent):void {
  const menu = (event.currentTarget as HTMLElement).closest('details');
  if (menu) menu.open = false;
  emit('move', props.row.rowId, option);
}
</script>

<style scoped>
.sheet-board-card{position:relative;display:flex;min-height:108px;box-sizing:border-box;flex-direction:column;gap:7px;border:1px solid var(--border-default);border-radius:12px;padding:9px 10px 8px;background:var(--bg-page,var(--bg-surface));box-shadow:var(--shadow-sm,0 2px 6px rgb(20 31 45 / 7%));cursor:grab;user-select:none;touch-action:pan-y}
.sheet-board-card:hover{border-color:var(--border-strong);box-shadow:var(--shadow-md,0 4px 12px rgb(20 31 45 / 10%))}
.sheet-board-card:focus-within{outline:2px solid var(--accent-primary);outline-offset:1px}
.sheet-board-card-open{display:flex;min-width:0;flex-direction:column;align-items:stretch;gap:2px;border:0;padding:0;color:var(--text-primary);background:transparent;text-align:left;cursor:pointer}
.sheet-board-card-open strong{display:-webkit-box;overflow:hidden;font-size:13px;font-weight:500;line-height:1.35;letter-spacing:-.01em;text-overflow:ellipsis;-webkit-box-orient:vertical;-webkit-line-clamp:2}
.sheet-board-card-number{color:var(--text-secondary);font-family:var(--font-mono,ui-monospace,monospace);font-size:11px;font-variant-numeric:tabular-nums}
.sheet-board-card-customer{display:flex;max-width:100%;min-width:0;align-self:flex-start;align-items:center;gap:5px;overflow:hidden;border:1px solid var(--border-default);border-radius:999px;padding:2px 8px;color:var(--text-primary);background:var(--bg-surface);font-size:11px;line-height:1.35;cursor:pointer}
.sheet-board-card-customer>span:last-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sheet-board-card-customer:hover{border-color:var(--border-focus);background:var(--bg-surface-hover)}
.sheet-board-card-details{display:flex;min-width:0;align-items:center;gap:7px;color:var(--text-secondary);font-size:11px;line-height:1.3}
.sheet-board-card-owner{display:inline-flex;flex:0 0 auto;align-items:center}
.sheet-board-card-avatar{display:inline-grid;width:21px;height:21px;place-items:center;border-radius:50%;color:var(--text-primary);background:var(--bg-surface-hover);font-size:9px;font-weight:700}
.sheet-board-card-due,.sheet-board-card-photos{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sheet-board-card-photos{display:inline-flex;flex:0 0 auto;align-items:center;gap:3px}
.sheet-board-card-price{min-width:0;margin-left:auto;overflow:hidden;color:var(--text-primary);font-size:11px;font-weight:500;font-variant-numeric:tabular-nums;text-overflow:ellipsis;white-space:nowrap}
.sheet-board-card-menu{position:absolute;top:6px;right:6px;z-index:2}
.sheet-board-card-menu summary{display:grid;width:22px;height:22px;place-items:center;border-radius:5px;color:var(--text-secondary);background:var(--bg-page,var(--bg-surface));font-size:15px;line-height:1;list-style:none;cursor:pointer;opacity:0}
.sheet-board-card-menu summary::-webkit-details-marker{display:none}
.sheet-board-card:hover .sheet-board-card-menu summary,.sheet-board-card-menu:focus-within summary,.sheet-board-card-menu[open] summary{opacity:1}
.sheet-board-card-menu summary:hover{color:var(--text-primary);background:var(--bg-surface-hover)}
.sheet-board-card-menu-items{position:absolute;top:24px;right:0;display:flex;min-width:130px;max-height:220px;flex-direction:column;overflow:auto;border:1px solid var(--border-default);border-radius:8px;padding:4px;background:var(--bg-surface);box-shadow:var(--shadow-md,0 6px 20px rgb(15 23 42 / 16%))}
.sheet-board-card-menu-items button{border:0;border-radius:5px;padding:6px 8px;color:var(--text-primary);background:transparent;text-align:left;font-size:11px;cursor:pointer}
.sheet-board-card-menu-items button:hover:not(:disabled){background:var(--bg-surface-hover)}
.sheet-board-card-menu-items button:disabled{color:var(--text-secondary);opacity:.6}
@media(max-width:600px){.sheet-board-card-menu summary{opacity:1}}
</style>
