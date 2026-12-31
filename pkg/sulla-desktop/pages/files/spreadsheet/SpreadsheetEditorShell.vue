<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <main class="spreadsheet-editor-shell">
    <header class="spreadsheet-editor-toolbar">
      <div class="spreadsheet-editor-title">
        <strong>{{ state.fileName || fallbackName }}</strong>
        <span role="status" aria-live="polite" class="spreadsheet-save-status">{{ state.save.label }}</span>
      </div>
      <button type="button" class="spreadsheet-save-button" :disabled="state.loading" @click="saveNow">
        Save
      </button>
    </header>

    <p v-if="state.notice" role="status" class="spreadsheet-notice">
      {{ state.notice }}
    </p>
    <p v-if="state.error" role="alert" class="spreadsheet-error">
      {{ state.error }}
    </p>

    <nav v-if="visibleSheets.length > 1" aria-label="Workbook sheets" class="spreadsheet-sheet-picker">
      <button
        v-for="sheet in visibleSheets"
        :key="sheet.id"
        type="button"
        :aria-pressed="state.activeSheetId === sheet.id"
        :class="{ active: state.activeSheetId === sheet.id }"
        @click="activateSheet(sheet.id)"
      >
        {{ sheet.name }}
      </button>
    </nav>

    <div class="spreadsheet-grid-frame">
      <div ref="gridRoot" class="spreadsheet-grid" />
      <div v-if="state.loading" class="spreadsheet-loading" role="status">Opening spreadsheet…</div>
    </div>
  </main>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';

import { CsvSpreadsheetCodec } from '@pkg/shared/spreadsheet/csv/CsvSpreadsheetCodec';
import { OoxmlSpreadsheetCodec } from '@pkg/shared/spreadsheet/ooxml/OoxmlSpreadsheetCodec';
import { registerBrowserTabCloseGuard } from '@pkg/composables/useBrowserTabs';
import { SpreadsheetEditorController } from './SpreadsheetEditorController';
import { SpreadsheetCodecRegistry } from './SpreadsheetCodecRegistry';
import { DesktopSpreadsheetFileIoPort } from './io/DesktopSpreadsheetFileIoPort';
import { SpreadsheetFileGateway } from './io/SpreadsheetFileGateway';
import { SpreadsheetSaveSchedulerFactory } from './io/SpreadsheetSaveSchedulerFactory';
import { SpreadsheetUniverSessionFactory } from './SpreadsheetUniverSessionFactory';

import type { SpreadsheetEditorSnapshot } from './SpreadsheetEditorController';
import type { BrowserTab } from '@pkg/composables/useBrowserTabs';

const props = defineProps<{ tabId:string; documentFile:NonNullable<BrowserTab['documentFile']> }>();
const gridRoot = ref<HTMLElement | null>(null);
const state = ref<SpreadsheetEditorSnapshot>({
  loading:true,
  fileName:'',
  sheets:[],
  activeSheetId:'',
  save:{ status:'saved', label:'Saved', versionId:'' },
  error:'',
  notice:'',
});
let unregisterCloseGuard:(() => void) | undefined;
const controller = new SpreadsheetEditorController(
  props.documentFile,
  new SpreadsheetFileGateway(new DesktopSpreadsheetFileIoPort()),
  new SpreadsheetCodecRegistry([new CsvSpreadsheetCodec(), new OoxmlSpreadsheetCodec()]),
  new SpreadsheetUniverSessionFactory(),
  new SpreadsheetSaveSchedulerFactory(),
  snapshot => { state.value = snapshot; },
);
const visibleSheets = computed(() => state.value.sheets.filter(sheet => !sheet.hidden));
const fallbackName = computed(() => props.documentFile.path.split('/').at(-1) || 'Spreadsheet');

onMounted(() => {
  window.addEventListener('keydown', onKeydown);
  unregisterCloseGuard = registerBrowserTabCloseGuard(props.tabId, () => controller.saveNow());
  if (gridRoot.value) void controller.open(gridRoot.value);
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown);
  unregisterCloseGuard?.();
  void controller.flushAndDispose();
});

function activateSheet(sheetId:string):void {
  controller.activateSheet(sheetId);
}

function saveNow():void {
  void controller.saveNow();
}

function onKeydown(event:KeyboardEvent):void {
  if ((event.metaKey || event.ctrlKey) && event.key.toLocaleLowerCase('en-US') === 's') {
    event.preventDefault();
    saveNow();
  }
}
</script>

<style scoped>
.spreadsheet-editor-shell {
  display: flex;
  height: 100%;
  min-height: 0;
  flex-direction: column;
  overflow: hidden;
  color: var(--text-primary);
  background: var(--bg-surface);
}

.spreadsheet-editor-toolbar {
  display: flex;
  min-height: 46px;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  border-bottom: 1px solid var(--border-default);
  padding: 6px 14px;
}

.spreadsheet-editor-title {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 12px;
}

.spreadsheet-editor-title strong {
  overflow: hidden;
  font-size: 14px;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.spreadsheet-save-status,
.spreadsheet-notice {
  color: var(--text-secondary);
  font-size: 12px;
}

.spreadsheet-save-button,
.spreadsheet-sheet-picker button {
  border: 1px solid var(--border-default);
  border-radius: 6px;
  padding: 5px 10px;
  color: var(--text-primary);
  background: var(--bg-surface);
  font-size: 12px;
}

.spreadsheet-save-button:disabled {
  cursor: wait;
  opacity: .6;
}

.spreadsheet-sheet-picker {
  display: flex;
  flex: 0 0 auto;
  gap: 4px;
  overflow-x: auto;
  border-bottom: 1px solid var(--border-default);
  padding: 5px 12px;
}

.spreadsheet-sheet-picker button.active {
  border-color: var(--border-focus);
  background: var(--bg-surface-hover);
}

.spreadsheet-notice,
.spreadsheet-error {
  flex: 0 0 auto;
  margin: 8px 12px 0;
  border-radius: 6px;
  padding: 7px 10px;
}

.spreadsheet-notice {
  background: var(--bg-surface-hover);
}

.spreadsheet-error {
  color: var(--status-error);
  background: var(--bg-error);
  font-size: 12px;
}

.spreadsheet-grid-frame {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
}

.spreadsheet-grid {
  width: 100%;
  height: 100%;
  min-height: 280px;
}

.spreadsheet-loading {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  color: var(--text-secondary);
  background: var(--bg-surface);
  font-size: 13px;
}
</style>
