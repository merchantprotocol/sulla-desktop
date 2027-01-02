<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <article class="sheet-board-card" :draggable="!editingTitle" @dragstart="startDrag">
    <button v-if="!editingTitle" type="button" class="sheet-board-card-open" :aria-label="`Open ${title}`" @click="emit('open', row.rowId)">
      <span v-if="rowIdentifier" class="sheet-board-card-number">{{ rowIdentifier }}</span>
      <strong>{{ title }}</strong>
    </button>
    <input
      v-else
      ref="titleInput"
      v-model="titleDraft"
      class="sheet-board-card-title-input"
      :aria-label="`Edit title for ${title}`"
      placeholder="Enter a title"
      @blur="saveTitle"
      @keydown.enter.stop.prevent="saveTitle"
      @keydown.esc.stop.prevent="cancelTitle"
      @dragstart.stop.prevent
      @mousedown.stop
    />
    <button
      v-if="linkedColumn && linkedValue?.type === 'link' && linkedRowId"
      type="button"
      class="sheet-board-card-link"
      :aria-label="`Open linked row ${linkedLabel}`"
      @click.stop="emit('open-linked-row', linkedColumn.options.linkTargetSheetId || '', linkedRowId)"
    >
      <span aria-hidden="true">↗</span><span>{{ linkedLabel }}</span>
    </button>
    <div class="sheet-board-card-details">
      <span class="sheet-board-card-owner" :title="ownerName">
        <span class="sheet-board-card-avatar" aria-hidden="true">{{ ownerInitials }}</span>
      </span>
      <span class="sheet-board-card-date">{{ dateValueLabel }}</span>
      <span v-if="photoCount > 0" class="sheet-board-card-photos" :aria-label="`${photoCount} photos`"><span aria-hidden="true">▧</span>{{ photoCount }}</span>
      <strong class="sheet-board-card-amount">{{ amountLabel }}</strong>
    </div>
    <div ref="menuRoot" class="sheet-board-card-menu" @click.stop>
      <button type="button" class="sheet-board-card-menu-trigger" :aria-label="`Actions for ${title}`" aria-haspopup="menu" :aria-expanded="menuOpen" title="Card actions" @click="toggleMenu">···</button>
      <div v-if="menuOpen" class="sheet-board-card-menu-items" role="menu" :aria-label="`Actions for ${title}`">
        <button type="button" role="menuitem" @click="openCard">Open card</button>
        <button type="button" role="menuitem" :aria-expanded="moveMenuOpen" @click="moveMenuOpen = !moveMenuOpen">Move to…</button>
        <div v-if="moveMenuOpen" class="sheet-board-card-move-options" role="group" aria-label="Move to status">
          <button
            v-for="option in statusOptions"
            :key="option.id"
            type="button"
            role="menuitemradio"
            :aria-checked="option.id === currentOptionId"
            :disabled="option.id === currentOptionId"
            @click.stop="moveTo(option)"
          >{{ option.label }}</button>
        </div>
        <button type="button" role="menuitem" class="danger" @click="requestDelete">Delete row</button>
      </div>
    </div>
  </article>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';

import type { SheetDbCellValue, SheetDbColumn, SheetDbRow, SheetDbStatusOption } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

const props = defineProps<{
  row:SheetDbRow;
  columns:readonly SheetDbColumn[];
  statusColumnId:string;
  statusOptions:readonly SheetDbStatusOption[];
  hiddenColumnIds:readonly string[];
  focusTitle?:boolean;
}>();
const emit = defineEmits<{
  open:[rowId:string];
  'open-linked-row':[sheetId:string, rowId:string];
  move:[rowId:string, option:SheetDbStatusOption];
  rename:[rowId:string, columnId:string, title:string];
  'delete-row':[rowId:string];
}>();
const menuRoot = ref<HTMLElement | null>(null);
const titleInput = ref<HTMLInputElement | null>(null);
const menuOpen = ref(false);
const moveMenuOpen = ref(false);
const editingTitle = ref(false);
const titleDraft = ref('');
const visibleColumns = computed(() => props.columns.filter(column => !props.hiddenColumnIds.includes(column.id)));
const idColumn = computed(() => visibleColumns.value.find(column => /^(?:row\s*)?(?:id|number|key|#)$/i.test(column.name.trim())));
const titleColumn = computed(() => visibleColumns.value.find(column => column.primary && column.type === 'text' && !column.readOnly && column.id !== idColumn.value?.id)
  ?? visibleColumns.value.find(column => column.type === 'text' && !column.readOnly && column.id !== idColumn.value?.id));
const titleValue = computed(() => textValue(titleColumn.value ? props.row.values[titleColumn.value.id] : undefined));
const rowIdentifier = computed(() => textValue(idColumn.value ? props.row.values[idColumn.value.id] : undefined));
const title = computed(() => titleValue.value || 'Untitled');
const linkedColumn = computed(() => visibleColumns.value.find(column => column.type === 'link' && !column.options.linkBacklink));
const linkedValue = computed(() => linkedColumn.value ? props.row.values[linkedColumn.value.id] : undefined);
const linkedRowId = computed(() => {
  const value = linkedValue.value;
  return value?.type === 'link' ? value.rowIds[0] ?? '' : '';
});
const linkedLabel = computed(() => {
  const value = linkedValue.value;
  return value?.type === 'link' ? value.labels[0] || 'Linked row' : 'Linked row';
});
const ownerColumn = computed(() => visibleColumns.value.find(column => column.type === 'person'));
const ownerValue = computed(() => ownerColumn.value ? props.row.values[ownerColumn.value.id] : undefined);
const ownerName = computed(() => textValue(ownerValue.value).replace(/^agent:/i, '') || 'Unassigned');
const ownerInitials = computed(() => ownerName.value.split(/\s+/).filter(Boolean).slice(0, 2).map(name => name[0]?.toLocaleUpperCase('en-US')).join('') || '—');
const dateColumn = computed(() => visibleColumns.value.find(column => column.type === 'date'));
const dateCell = computed(() => dateColumn.value ? props.row.values[dateColumn.value.id] : undefined);
const dateValueLabel = computed(() => {
  const value = dateCell.value;
  return value?.type === 'date' ? dateLabel(value.iso) : 'No date';
});
const photosColumn = computed(() => visibleColumns.value.find(column => column.type === 'files'));
const photosValue = computed(() => photosColumn.value ? props.row.values[photosColumn.value.id] : undefined);
const photoCount = computed(() => photosValue.value?.type === 'files' ? photosValue.value.paths.length : 0);
const amountColumn = computed(() => visibleColumns.value.find(column => column.type === 'currency' || column.type === 'number'));
const amountValue = computed(() => amountColumn.value ? props.row.values[amountColumn.value.id] : undefined);
const amountLabel = computed(() => formatAmount(amountValue.value, amountColumn.value));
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
  const date = new Date(iso.length === 10 ? `${iso}T12:00:00` : iso);
  return Number.isNaN(date.getTime()) ? iso : new Intl.DateTimeFormat('en-US', { weekday:'short', month:'short', day:'numeric' }).format(date);
}

function formatAmount(value:SheetDbCellValue | undefined, column:SheetDbColumn | undefined):string {
  if (value?.type !== 'currency' && value?.type !== 'number') return '—';
  if (value.type === 'number') return new Intl.NumberFormat(undefined, { maximumFractionDigits:column?.options.decimals ?? 2 }).format(value.value);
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
  if (editingTitle.value || (event.target as HTMLElement | null)?.closest('.sheet-board-card-menu')) {
    event.preventDefault();
    return;
  }
  if (!event.dataTransfer) return;
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', props.row.rowId);
}

function moveTo(option:SheetDbStatusOption):void {
  closeMenu();
  emit('move', props.row.rowId, option);
}

function toggleMenu():void {
  menuOpen.value = !menuOpen.value;
  moveMenuOpen.value = false;
}

function closeMenu():void {
  menuOpen.value = false;
  moveMenuOpen.value = false;
}

function openCard():void {
  closeMenu();
  emit('open', props.row.rowId);
}

function requestDelete():void {
  closeMenu();
  emit('delete-row', props.row.rowId);
}

async function beginTitleEdit():Promise<void> {
  if (!titleColumn.value) {
    emit('open', props.row.rowId);
    return;
  }
  editingTitle.value = true;
  titleDraft.value = titleValue.value;
  await nextTick();
  titleInput.value?.focus();
  titleInput.value?.select();
}

function saveTitle():void {
  if (!editingTitle.value) return;
  const nextTitle = titleDraft.value.trim();
  editingTitle.value = false;
  if (nextTitle && nextTitle !== titleValue.value && titleColumn.value) {
    emit('rename', props.row.rowId, titleColumn.value.id, nextTitle);
  }
}

function cancelTitle():void {
  editingTitle.value = false;
  titleDraft.value = titleValue.value;
}

function closeMenuOnOutside(event:MouseEvent):void {
  if (event.target instanceof Node && !menuRoot.value?.contains(event.target)) closeMenu();
}

function closeMenuOnEscape(event:KeyboardEvent):void {
  if (event.key !== 'Escape' || !menuOpen.value) return;
  closeMenu();
  event.stopPropagation();
}

watch(() => props.focusTitle, focus => {
  if (focus) void beginTitleEdit();
});

onMounted(() => {
  document.addEventListener('click', closeMenuOnOutside);
  document.addEventListener('keydown', closeMenuOnEscape);
  if (props.focusTitle) void beginTitleEdit();
});

onBeforeUnmount(() => {
  document.removeEventListener('click', closeMenuOnOutside);
  document.removeEventListener('keydown', closeMenuOnEscape);
});
</script>

<style scoped>
.sheet-board-card{position:relative;display:flex;min-height:108px;box-sizing:border-box;flex-direction:column;gap:7px;border:1px solid var(--border-default);border-radius:12px;padding:9px 10px 8px;background:var(--bg-page,var(--bg-surface));box-shadow:var(--shadow-sm,0 2px 6px rgb(20 31 45 / 7%));cursor:grab;user-select:none;touch-action:pan-y}
.sheet-board-card:hover{border-color:var(--border-strong);box-shadow:var(--shadow-md,0 4px 12px rgb(20 31 45 / 10%))}
.sheet-board-card:focus-within{outline:2px solid var(--accent-primary);outline-offset:1px}
.sheet-board-card-open{display:flex;min-width:0;flex-direction:column;align-items:stretch;gap:2px;border:0;padding:0;color:var(--text-primary);background:transparent;text-align:left;cursor:pointer}
.sheet-board-card-open strong{display:-webkit-box;overflow:hidden;font-size:13px;font-weight:500;line-height:1.35;letter-spacing:-.01em;text-overflow:ellipsis;-webkit-box-orient:vertical;-webkit-line-clamp:2}
.sheet-board-card-number{color:var(--text-secondary);font-family:var(--font-mono,ui-monospace,monospace);font-size:11px;font-variant-numeric:tabular-nums}
.sheet-board-card-title-input{width:100%;min-height:28px;box-sizing:border-box;border:1px solid var(--accent-primary);border-radius:5px;padding:3px 6px;color:var(--text-primary);background:var(--bg-surface);font:inherit;font-size:13px}
.sheet-board-card-link{display:flex;max-width:100%;min-width:0;align-self:flex-start;align-items:center;gap:5px;overflow:hidden;border:1px solid var(--border-default);border-radius:999px;padding:2px 8px;color:var(--text-primary);background:var(--bg-surface);font-size:11px;line-height:1.35;cursor:pointer}
.sheet-board-card-link>span:last-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sheet-board-card-link:hover{border-color:var(--border-focus);background:var(--bg-surface-hover)}
.sheet-board-card-details{display:flex;min-width:0;align-items:center;gap:7px;color:var(--text-secondary);font-size:11px;line-height:1.3}
.sheet-board-card-owner{display:inline-flex;flex:0 0 auto;align-items:center}
.sheet-board-card-avatar{display:inline-grid;width:21px;height:21px;place-items:center;border-radius:50%;color:var(--text-primary);background:var(--bg-surface-hover);font-size:9px;font-weight:700}
.sheet-board-card-date,.sheet-board-card-photos{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sheet-board-card-photos{display:inline-flex;flex:0 0 auto;align-items:center;gap:3px}
.sheet-board-card-amount{min-width:0;margin-left:auto;overflow:hidden;color:var(--text-primary);font-size:11px;font-weight:500;font-variant-numeric:tabular-nums;text-overflow:ellipsis;white-space:nowrap}
.sheet-board-card-menu{position:absolute;top:6px;right:6px;z-index:2}
.sheet-board-card-menu-trigger{display:grid;width:24px;height:24px;place-items:center;border:0;border-radius:5px;padding:0;color:var(--text-secondary);background:var(--bg-page,var(--bg-surface));font-size:15px;line-height:1;cursor:pointer;opacity:0}
.sheet-board-card:hover .sheet-board-card-menu-trigger,.sheet-board-card-menu:focus-within .sheet-board-card-menu-trigger{opacity:1}
.sheet-board-card-menu-trigger:hover{color:var(--text-primary);background:var(--bg-surface-hover)}
.sheet-board-card-menu-items{position:absolute;top:27px;right:0;display:flex;min-width:150px;max-height:260px;flex-direction:column;overflow:auto;border:1px solid var(--border-default);border-radius:8px;padding:4px;background:var(--bg-surface);box-shadow:var(--shadow-md,0 6px 20px rgb(15 23 42 / 16%))}
.sheet-board-card-menu-items button{border:0;border-radius:5px;padding:6px 8px;color:var(--text-primary);background:transparent;text-align:left;font-size:11px;cursor:pointer}
.sheet-board-card-menu-items button:hover:not(:disabled){background:var(--bg-surface-hover)}
.sheet-board-card-menu-items button:disabled{color:var(--text-secondary);opacity:.6}
.sheet-board-card-menu-items button.danger{color:var(--status-error)}
.sheet-board-card-move-options{display:flex;max-height:150px;flex-direction:column;overflow:auto;border-top:1px solid var(--border-default);padding-top:3px}
@media(max-width:600px){.sheet-board-card-menu-trigger{opacity:1}}
</style>
