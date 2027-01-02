<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <div ref="bar" class="spreadsheet-menu-bar sm-bar" role="menubar" aria-label="Spreadsheet document menu">
    <button
      ref="compactTrigger"
      type="button"
      class="sm-menuall"
      :class="{ on:openMenu !== null }"
      aria-label="Open spreadsheet menu"
      aria-haspopup="menu"
      :aria-expanded="openMenu !== null"
      @click="toggleMenu(openMenu ?? 'File')"
    >☰<span>Menu</span></button>

    <nav class="sm-menus" aria-label="Document menus">
      <button
        v-for="menu in menus"
        :key="menu"
        :ref="element => captureTrigger(menu, element)"
        type="button"
        role="menuitem"
        :class="{ on:openMenu === menu }"
        :aria-haspopup="'menu'"
        :aria-expanded="openMenu === menu"
        @click="toggleMenu(menu)"
        @mouseenter="switchMenu(menu)"
      >{{ menu }}</button>
    </nav>

    <div class="sm-bar-spacer" />
    <div class="sm-save" :class="[`is-${state.saveStatus}`, { dirty:state.saveStatus !== 'saved' }]" role="status" aria-live="polite">
      <i aria-hidden="true" />{{ state.saveLabel }}
    </div>
    <button
      v-if="state.activeFilterCount > 0 || state.activeViewKind !== 'grid'"
      type="button"
      class="sm-vpill"
      :class="{ filtered:state.activeFilterCount > 0 }"
      :title="`${state.activeViewName}${state.activeFilterCount ? ` · ${state.activeFilterCount} filter${state.activeFilterCount === 1 ? '' : 's'}` : ''}`"
      @click="run('open-view-settings')"
    ><span>{{ state.activeViewName }}<template v-if="state.activeFilterCount"> · {{ state.activeFilterCount }} filter{{ state.activeFilterCount === 1 ? '' : 's' }}</template></span></button>
    <span class="sm-div" aria-hidden="true" />
    <button type="button" class="sm-ib" aria-label="Undo" title="Undo" :disabled="!state.canUndo" @click="run('undo')">
      <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M8 14 3 9l5-5M3 9h9a5 5 0 0 1 0 10h-2" /></svg>
    </button>
    <button type="button" class="sm-ib" aria-label="Redo" title="Redo" :disabled="!state.canRedo" @click="run('redo')">
      <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m12 14 5-5-5-5m5 5H8a5 5 0 0 0 0 10h2" /></svg>
    </button>
    <span class="sm-div sm-optional-divider" aria-hidden="true" />
    <button type="button" class="sm-ib sm-optional-action" :class="{ on:state.activeDock === 'sites' }" aria-label="Connected sites" title="Connected sites" :aria-pressed="state.activeDock === 'sites'" @click="run('toggle-sites')">
      <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="7.5" /><path d="M2.7 10h14.6M10 2.5c2 2.1 3 4.6 3 7.5s-1 5.4-3 7.5c-2-2.1-3-4.6-3-7.5s1-5.4 3-7.5z" /></svg>
    </button>
    <button type="button" class="sm-ib sm-optional-action" aria-label="Version history" title="Version history" @click="run('history')">
      <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 9a7 7 0 1 1 2.2 5.1M3 4v5h5M10 6v4l2.5 1.5" /></svg>
    </button>
    <button type="button" class="sm-ib sm-optional-action" :class="{ on:state.activeDock === 'info' }" aria-label="File info" title="File info" :aria-pressed="state.activeDock === 'info'" @click="run('toggle-file-info')">
      <svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="7.5" /><path d="M10 9v5M10 6.5h.01" /></svg>
    </button>
    <button type="button" class="sm-ib sm-share-action" aria-label="Share" title="Share" @click="run('share')">
      <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 9v7h12V9M10 13V3M6.5 6.5 10 3l3.5 3.5" /></svg>
    </button>

    <Teleport to="body">
      <div
        v-if="openMenu"
        ref="dropdown"
        class="spreadsheet-menu-drop sm-drop"
        :class="{ 'is-compact':isCompact }"
        :style="dropdownPosition"
        role="menu"
        :aria-label="`${openMenu} menu`"
        @pointerdown.stop
        @keydown.esc.stop.prevent="closeMenu"
      >
        <div class="sm-mobile-menu-switcher" role="group" aria-label="Choose menu">
          <button v-for="menu in menus" :key="menu" type="button" :class="{ active:openMenu === menu }" @click="switchMenu(menu)">{{ menu }}</button>
        </div>
        <div class="sm-drop-title">{{ openMenu }}</div>

        <template v-if="openMenu === 'File'">
          <button role="menuitem" type="button" :disabled="state.saveStatus === 'saving'" @click="run('save')"><i class="sm-chk" />Save <kbd>⌘S</kbd></button>
          <button role="menuitem" type="button" :disabled="!state.canRenameFile" @click="run('rename-file')"><i class="sm-chk" />Rename…</button>
          <button role="menuitem" type="button" @click="run('history')"><i class="sm-chk" />Version history</button>
          <button role="menuitem" type="button" :disabled="!state.canRestorePreviousVersion" @click="run('restore')"><i class="sm-chk" />Restore previous version…</button>
          <hr />
          <button role="menuitem" type="button" @click="run('toggle-file-info')"><i class="sm-chk" />File info</button>
          <button role="menuitem" type="button" @click="run('open-default')"><i class="sm-chk" />Open in Excel / default app</button>
          <button role="menuitem" type="button" @click="run('download-copy')"><i class="sm-chk" />Download plain .xlsx copy</button>
          <button role="menuitem" type="button" @click="run('share')"><i class="sm-chk" />Share…</button>
          <hr />
          <button role="menuitem" type="button" @click="run('back-to-files')"><i class="sm-chk" />Back to Files <kbd>⌘W</kbd></button>
        </template>

        <template v-else-if="openMenu === 'Edit'">
          <button role="menuitem" type="button" :disabled="!state.canUndo" @click="run('undo')"><i class="sm-chk" />Undo <kbd>⌘Z</kbd></button>
          <button role="menuitem" type="button" :disabled="!state.canRedo" @click="run('redo')"><i class="sm-chk" />Redo <kbd>⇧⌘Z</kbd></button>
          <hr />
          <button role="menuitem" type="button" @click="run('cut')"><i class="sm-chk" />Cut <kbd>⌘X</kbd></button>
          <button role="menuitem" type="button" @click="run('copy')"><i class="sm-chk" />Copy <kbd>⌘C</kbd></button>
          <button role="menuitem" type="button" @click="run('paste')"><i class="sm-chk" />Paste <kbd>⌘V</kbd></button>
          <hr />
          <button role="menuitem" type="button" :disabled="!state.canManageSheets || !state.hasActiveRow" @click="run('delete-row')"><i class="sm-chk" />Delete selected row</button>
          <button role="menuitem" type="button" :disabled="!state.canManageSheets || !state.hasMultipleColumns" @click="run('delete-column')"><i class="sm-chk" />Delete selected column</button>
          <button role="menuitem" type="button" :disabled="!state.databaseModeActive" @click="run('find')"><i class="sm-chk" />Find…</button>
        </template>

        <template v-else-if="openMenu === 'View'">
          <div class="sub">View type</div>
          <button v-for="kind in viewKinds" :key="kind" role="menuitemradio" type="button" :aria-checked="state.activeViewKind === kind" :disabled="kind !== 'grid' && !state.databaseAvailable" @click="selectViewType(kind)">
            <i class="sm-chk">{{ state.activeViewKind === kind ? '✓' : '' }}</i>{{ viewLabel(kind) }}
          </button>
          <hr />
          <div class="sub">Saved views</div>
          <button role="menuitemradio" type="button" :aria-checked="state.activeViewId === '' && state.activeViewKind === 'grid'" :disabled="!state.databaseModeActive" @click="selectSavedView('')"><i class="sm-chk">{{ state.activeViewId === '' && state.activeViewKind === 'grid' ? '✓' : '' }}</i>All rows</button>
          <button v-for="view in state.savedViews" :key="view.id" role="menuitemradio" type="button" :aria-checked="state.activeViewId === view.id" @click="selectSavedView(view.id)"><i class="sm-chk">{{ state.activeViewId === view.id ? '✓' : '' }}</i>{{ view.name }}</button>
          <button role="menuitem" type="button" :disabled="!state.databaseModeActive" @click="run('save-view-as')"><i class="sm-chk" />Save current view as…</button>
          <button role="menuitem" type="button" :disabled="!state.savedViews.some(view => view.id === state.activeViewId)" @click="run('edit-view')"><i class="sm-chk" />Rename / delete active view…</button>
          <hr />
          <div class="sub">Show</div>
          <button role="menuitemcheckbox" type="button" :aria-checked="state.showFormattingToolbar" @click="run('toggle-formatting-toolbar')"><i class="sm-chk">{{ state.showFormattingToolbar ? '✓' : '' }}</i>Formatting toolbar</button>
          <button role="menuitemcheckbox" type="button" :aria-checked="state.showFormulaBar" @click="run('toggle-formula-bar')"><i class="sm-chk">{{ state.showFormulaBar ? '✓' : '' }}</i>Formula &amp; functions bar</button>
          <button role="menuitemcheckbox" type="button" :aria-checked="state.activeDock === 'sites'" @click="run('toggle-sites')"><i class="sm-chk">{{ state.activeDock === 'sites' ? '✓' : '' }}</i>Connected sites panel</button>
          <button role="menuitemcheckbox" type="button" :aria-checked="state.activeDock === 'info'" @click="run('toggle-file-info')"><i class="sm-chk">{{ state.activeDock === 'info' ? '✓' : '' }}</i>File info panel</button>
          <hr />
          <div class="sub">Mode</div>
          <button role="menuitemcheckbox" type="button" :aria-checked="state.databaseModeActive" :disabled="!state.databaseAvailable && !state.databaseModeActive" @click="run('toggle-database-mode')"><i class="sm-chk">{{ state.databaseModeActive ? '✓' : '' }}</i>Use column types (Database mode)</button>
        </template>

        <template v-else-if="openMenu === 'Insert'">
          <button role="menuitem" type="button" @click="run('new-row')"><i class="sm-chk" />New row <kbd>⌘↵</kbd></button>
          <button role="menuitem" type="button" @click="run('new-column')"><i class="sm-chk" />New column…</button>
          <button role="menuitem" type="button" :disabled="!state.canManageSheets" @click="run('new-sheet')"><i class="sm-chk" />New sheet</button>
          <hr />
          <div class="sub">Active sheet</div>
          <button role="menuitem" type="button" :disabled="!state.canManageSheets" @click="run('rename-active-sheet')"><i class="sm-chk" />Rename sheet…</button>
          <button role="menuitem" type="button" :disabled="!canDeleteActiveSheet" @click="run('delete-active-sheet')"><i class="sm-chk" />Delete sheet…</button>
          <button role="menuitem" type="button" :disabled="!canMoveSheetLeft" @click="run('move-sheet-left')"><i class="sm-chk" />Move sheet left</button>
          <button role="menuitem" type="button" :disabled="!canMoveSheetRight" @click="run('move-sheet-right')"><i class="sm-chk" />Move sheet right</button>
          <hr />
          <button role="menuitem" type="button" :disabled="!state.canManageSheets || state.databaseModeActive" :title="state.databaseModeActive ? 'Turn column types off to insert or view charts' : !state.canManageSheets ? 'Charts are unavailable for this file type' : ''" @click="run('chart')"><i class="sm-chk" />Chart…<span v-if="state.databaseModeActive" class="sm-note-inline">Turn column types off to insert or view charts</span></button>
          <button role="menuitem" type="button" @click="run('connect-html-page')"><i class="sm-chk" />Connect HTML page…</button>
        </template>

        <template v-else-if="openMenu === 'Format'">
          <button role="menuitem" type="button" :disabled="!state.canManageSheets" @click="run('bold')"><i class="sm-chk" />Bold <kbd>⌘B</kbd></button>
          <button role="menuitem" type="button" :disabled="!state.canManageSheets" @click="run('italic')"><i class="sm-chk" />Italic <kbd>⌘I</kbd></button>
          <hr />
          <button role="menuitem" type="button" :disabled="!state.canManageSheets" @click="run('currency')"><i class="sm-chk" />Currency</button>
          <button role="menuitem" type="button" :disabled="!state.canManageSheets" @click="run('percent')"><i class="sm-chk" />Percent</button>
          <button role="menuitem" type="button" :disabled="!state.canManageSheets" @click="run('date-format')"><i class="sm-chk" />Date</button>
          <hr />
          <div class="sub">Alignment</div>
          <button role="menuitem" type="button" :disabled="!state.canManageSheets" @click="run('align-left')"><i class="sm-chk" />Left</button>
          <button role="menuitem" type="button" :disabled="!state.canManageSheets" @click="run('align-center')"><i class="sm-chk" />Center</button>
          <button role="menuitem" type="button" :disabled="!state.canManageSheets" @click="run('align-right')"><i class="sm-chk" />Right</button>
          <button role="menuitemcheckbox" type="button" :disabled="!state.canManageSheets" :aria-checked="state.selectedCellStyle.wrap" @click="run('wrap-text')"><i class="sm-chk">{{ state.selectedCellStyle.wrap ? '✓' : '' }}</i>Wrap text</button>
          <button role="menuitem" type="button" :disabled="!state.databaseModeActive || !state.hasActiveCell" @click="run('column-settings')"><i class="sm-chk" />Column settings…</button>
        </template>

        <template v-else>
          <button role="menuitem" type="button" @click="run('sort')"><i class="sm-chk" />Sort…</button>
          <button role="menuitem" type="button" @click="run('filter')"><i class="sm-chk" />Filter…</button>
          <button role="menuitemcheckbox" type="button" :disabled="!state.canManageSheets" :aria-checked="state.freezeHeader" @click="run('toggle-freeze-header')"><i class="sm-chk">{{ state.freezeHeader ? '✓' : '' }}</i>Freeze header row</button>
          <hr v-if="state.activeViewKind === 'board' && state.boardGroupOptions.length" />
          <div v-if="state.activeViewKind === 'board' && state.boardGroupOptions.length" class="sub">Group by</div>
          <template v-if="state.activeViewKind === 'board'">
            <button v-for="option in state.boardGroupOptions" :key="option.columnId" role="menuitemradio" type="button" :aria-checked="state.activeBoardGroupColumnId === option.columnId" @click="selectGroupBy(option.columnId)"><i class="sm-chk">{{ state.activeBoardGroupColumnId === option.columnId ? '✓' : '' }}</i>{{ option.columnName }}</button>
          </template>
          <hr />
          <button role="menuitemcheckbox" type="button" :aria-checked="state.databaseModeActive" :disabled="!state.databaseAvailable && !state.databaseModeActive" @click="run('toggle-database-mode')"><i class="sm-chk">{{ state.databaseModeActive ? '✓' : '' }}</i>Turn column types {{ state.databaseModeActive ? 'off' : 'on' }}</button>
        </template>
      </div>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';

import type { SpreadsheetDocumentMenuState, SpreadsheetTopMenuId } from './SpreadsheetDocumentMenuContracts';
import type { SheetDbViewKind } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

type SpreadsheetMenuAction =
  | 'save' | 'rename-file' | 'history' | 'restore' | 'toggle-file-info' | 'open-default' | 'download-copy' | 'share' | 'back-to-files'
  | 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'delete-row' | 'delete-column' | 'find'
  | 'open-view-settings' | 'save-view-as' | 'edit-view' | 'toggle-formatting-toolbar' | 'toggle-formula-bar' | 'toggle-sites' | 'toggle-database-mode'
  | 'new-row' | 'new-column' | 'new-sheet' | 'rename-active-sheet' | 'delete-active-sheet' | 'move-sheet-left' | 'move-sheet-right' | 'chart' | 'connect-html-page'
  | 'bold' | 'italic' | 'currency' | 'percent' | 'date-format' | 'align-left' | 'align-center' | 'align-right' | 'wrap-text' | 'column-settings'
  | 'sort' | 'filter' | 'toggle-freeze-header';

const props = defineProps<{
  state:SpreadsheetDocumentMenuState;
  canDeleteActiveSheet:boolean;
  canMoveSheetLeft:boolean;
  canMoveSheetRight:boolean;
}>();
const emit = defineEmits<{
  action:[action:SpreadsheetMenuAction];
  'view-type':[kind:SheetDbViewKind];
  'saved-view':[viewId:string];
  'group-by':[columnId:string];
  'open-change':[open:boolean];
}>();

const menus:readonly SpreadsheetTopMenuId[] = ['File', 'Edit', 'View', 'Insert', 'Format', 'Data'];
const viewKinds:readonly SheetDbViewKind[] = ['grid', 'board', 'calendar', 'timeline', 'form'];
const bar = ref<HTMLElement | null>(null);
const compactTrigger = ref<HTMLElement | null>(null);
const dropdown = ref<HTMLElement | null>(null);
const triggerElements = new Map<SpreadsheetTopMenuId, HTMLElement>();
const openMenu = ref<SpreadsheetTopMenuId | null>(null);
const dropdownPosition = ref({ left:'8px', top:'52px' });
const isCompact = ref(false);
let barResizeObserver:ResizeObserver | undefined;

watch(openMenu, async menu => {
  emit('open-change', menu !== null);
  if (menu) {
    await nextTick();
    positionDropdown();
  }
});

function captureTrigger(menu:SpreadsheetTopMenuId, element:unknown):void {
  if (element instanceof HTMLElement) triggerElements.set(menu, element);
  else triggerElements.delete(menu);
}

function toggleMenu(menu:SpreadsheetTopMenuId):void {
  openMenu.value = openMenu.value === menu ? null : menu;
}

function switchMenu(menu:SpreadsheetTopMenuId):void {
  if (openMenu.value === null || openMenu.value === menu) return;
  openMenu.value = menu;
  void nextTick(positionDropdown);
}

function updateCompactState():void {
  isCompact.value = Boolean(bar.value && bar.value.clientWidth <= 640);
}

function positionDropdown():void {
  const compact = compactTrigger.value;
  updateCompactState();
  const compactVisible = Boolean(compact?.getClientRects().length && window.getComputedStyle(compact).display !== 'none');
  const anchor = (compactVisible ? compact : triggerElements.get(openMenu.value ?? 'File'))?.getBoundingClientRect();
  const menu = dropdown.value;
  if (!anchor || !menu) return;
  const margin = 8;
  const bounds = menu.getBoundingClientRect();
  const left = Math.max(margin, Math.min(anchor.left, window.innerWidth - bounds.width - margin));
  const below = anchor.bottom + 4;
  const top = below + bounds.height <= window.innerHeight - margin ? below : Math.max(margin, anchor.top - bounds.height - 4);
  dropdownPosition.value = { left:`${left}px`, top:`${top}px` };
}

function onOutsidePointerDown(event:PointerEvent):void {
  const target = event.target;
  if (!(target instanceof Node)) return;
  if (bar.value?.contains(target) || dropdown.value?.contains(target)) return;
  closeMenu();
}

function closeMenu():void {
  openMenu.value = null;
}

function run(action:SpreadsheetMenuAction):void {
  closeMenu();
  emit('action', action);
}

function selectViewType(kind:SheetDbViewKind):void {
  closeMenu();
  emit('view-type', kind);
}

function selectSavedView(viewId:string):void {
  closeMenu();
  emit('saved-view', viewId);
}

function selectGroupBy(columnId:string):void {
  closeMenu();
  emit('group-by', columnId);
}

function viewLabel(kind:SheetDbViewKind):string {
  return `${kind[0]?.toLocaleUpperCase('en-US') ?? ''}${kind.slice(1)}`;
}

onMounted(() => {
  updateCompactState();
  if (bar.value && typeof ResizeObserver !== 'undefined') {
    barResizeObserver = new ResizeObserver(() => {
      updateCompactState();
      if (openMenu.value) void nextTick(positionDropdown);
    });
    barResizeObserver.observe(bar.value);
  }
  document.addEventListener('pointerdown', onOutsidePointerDown);
  window.addEventListener('resize', positionDropdown, { passive:true });
  window.addEventListener('scroll', positionDropdown, { passive:true, capture:true });
});
onBeforeUnmount(() => {
  barResizeObserver?.disconnect();
  document.removeEventListener('pointerdown', onOutsidePointerDown);
  window.removeEventListener('resize', positionDropdown);
  window.removeEventListener('scroll', positionDropdown, true);
});

defineExpose({ closeMenu });
</script>
