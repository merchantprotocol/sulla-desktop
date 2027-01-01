<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <main class="spreadsheet-editor-shell">
    <header class="spreadsheet-editor-toolbar">
      <button type="button" class="spreadsheet-editor-back" @click="backToFiles">
        <span aria-hidden="true" v-html="backIcon" /> Files
      </button>
      <div class="spreadsheet-editor-breadcrumbs">
        <span v-if="breadcrumbPath" class="spreadsheet-editor-path">{{ breadcrumbPath }} /</span>
        <strong class="spreadsheet-editor-file-name" :title="breadcrumbFileName">{{ breadcrumbFileName }}</strong>
      </div>
      <span role="status" aria-live="polite" class="spreadsheet-save-status">{{ state.save.label }}</span>
      <button type="button" class="spreadsheet-save-button" :disabled="state.loading" @click="saveNow">
        Save
      </button>
    </header>

    <div v-if="!databaseTableActive" class="spreadsheet-format-toolbar" role="toolbar" aria-label="Cell formatting and sheet layout">
      <button type="button" @click="applyStyle({ bold: true })">Bold</button>
      <button type="button" @click="applyStyle({ bold: false })">Clear bold</button>
      <button type="button" @click="applyStyle({ italic: true })">Italic</button>
      <button type="button" @click="applyStyle({ italic: false })">Clear italic</button>
      <button type="button" @click="applyStyle({ underline: true })">Underline</button>
      <button type="button" @click="applyStyle({ underline: false })">Clear underline</button>
      <label>Text <input v-model="fontColor" aria-label="Text color" type="color" @change="applyStyle({ fontColor })" /></label>
      <label>Fill <input v-model="fillColor" aria-label="Fill color" type="color" @change="applyStyle({ fillColor })" /></label>
      <label>Border
        <select v-model="borderMode" aria-label="Border">
          <option value="all">All</option><option value="outer">Outside</option><option value="bottom">Bottom</option><option value="none">None</option>
        </select>
      </label>
      <button type="button" @click="applyStyle({ border: borderMode })">Apply border</button>
      <label>Format
        <select v-model="numberFormat" aria-label="Number format" @change="applyStyle({ numberFormat })">
          <option value="$#,##0.00">Currency</option><option value="yyyy-mm-dd">Date</option><option value="0%">Percent</option>
        </select>
      </label>
      <label>Horizontal
        <select v-model="horizontalAlign" aria-label="Horizontal alignment" @change="applyStyle({ horizontalAlign })">
          <option value="left">Left</option><option value="center">Center</option><option value="right">Right</option>
        </select>
      </label>
      <label>Vertical
        <select v-model="verticalAlign" aria-label="Vertical alignment" @change="applyStyle({ verticalAlign })">
          <option value="top">Top</option><option value="middle">Middle</option><option value="bottom">Bottom</option>
        </select>
      </label>
      <button type="button" @click="applyStyle({ wrap: true })">Wrap</button>
      <button type="button" @click="applyStyle({ wrap: false })">Unwrap</button>
      <span class="spreadsheet-merge-actions" :title="mergeTooltip">
        <button
          type="button"
          :disabled="state.loading || !supportsMerges || !activeSheet || activeSheetReadOnly"
          @click="controller.mergeSelection()"
        >Merge</button>
        <button
          type="button"
          :disabled="state.loading || !supportsMerges || !activeSheet || activeSheetReadOnly"
          @click="controller.unmergeSelection()"
        >Unmerge</button>
      </span>
      <label>Column px <input v-model.number="columnWidth" aria-label="Column width in pixels" type="number" min="6" max="1790" /></label>
      <button type="button" @click="applyColumnWidth">Set width</button>
      <label>Freeze rows <input v-model.number="freezeRows" aria-label="Frozen row count" type="number" min="0" max="1048575" /></label>
      <label>Freeze cols <input v-model.number="freezeCols" aria-label="Frozen column count" type="number" min="0" max="16383" /></label>
      <button type="button" @click="applyFreeze">Set freeze</button>
      <button type="button" @click="controller.applyFreeze(0, 0)">Unfreeze</button>
      <button type="button" class="spreadsheet-chart-action" :aria-pressed="chartPanelOpen" @click="toggleChartPanel">Chart</button>
    </div>

    <SpreadsheetSortFilterToolbar
      v-if="!databaseTableActive"
      :state="state.sortFilter"
      :disabled="state.loading || !activeSheet || activeSheetReadOnly"
      @sort="runSort"
      @toggle-filter="toggleFilter"
      @refresh="controller.refreshSortFilter()"
    />

    <div v-if="!databaseTableActive" class="spreadsheet-structure-toolbar" role="toolbar" aria-label="Insert or remove spreadsheet rows and columns">
      <button type="button" :disabled="state.loading || !activeSheet || activeSheetReadOnly" @click="controller.insertRows()">Insert row above</button>
      <button type="button" :disabled="state.loading || !activeSheet || activeSheetReadOnly" @click="controller.deleteRows()">Delete selected row(s)</button>
      <button type="button" :disabled="state.loading || !activeSheet || activeSheetReadOnly" @click="controller.insertColumns()">Insert column left</button>
      <button type="button" :disabled="state.loading || !activeSheet || activeSheetReadOnly" @click="controller.deleteColumns()">Delete selected column(s)</button>
    </div>

    <p v-if="state.notice" role="status" class="spreadsheet-notice">
      {{ state.notice }}
    </p>
    <section v-if="state.remoteUpdate" class="spreadsheet-remote-update" role="status">
      <div class="spreadsheet-remote-update-copy">
        <b>Sulla updated this file</b>
        <span v-if="state.remoteUpdate.hasLocalEdits"> while you had it open. Your unsaved edits are still here; choose Keep mine to save them over that version, or Use Sulla’s version to discard them.</span>
        <span v-else-if="state.remoteUpdate.refreshed"> while you had it open. The grid now shows the latest workbook.</span>
        <span v-else> while you had it open. The latest version could not be loaded; the current grid is unchanged.</span>
      </div>
      <div class="spreadsheet-remote-update-actions">
        <button v-if="state.remoteUpdate.hasLocalEdits" type="button" :disabled="state.remoteUpdateResolving" @click="keepMine">Keep mine</button>
        <button v-if="state.remoteUpdate.hasLocalEdits" type="button" class="primary" :disabled="state.remoteUpdateResolving" @click="reloadRemote">Use Sulla’s version</button>
        <button v-else-if="!state.remoteUpdate.refreshed" type="button" class="primary" :disabled="state.remoteUpdateResolving" @click="reloadRemote">Retry refresh</button>
        <button v-else type="button" @click="controller.dismissRemoteUpdate()">Dismiss</button>
      </div>
    </section>
    <p v-if="state.error" role="alert" class="spreadsheet-error">
      {{ state.error }}
    </p>

    <nav v-if="visibleSheets.length > 1 || supportsSheetStructure" aria-label="Workbook sheets" class="spreadsheet-sheet-picker">
      <div class="spreadsheet-sheet-tabs">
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
      </div>
      <div v-if="supportsSheetStructure" class="spreadsheet-sheet-actions" role="toolbar" aria-label="Workbook sheet actions">
        <button type="button" :disabled="state.loading || !state.activeSheetId" @click="controller.addSheet()">Add sheet</button>
        <button type="button" :disabled="state.loading || !activeSheet" @click="renameActiveSheet">Rename</button>
        <button type="button" :disabled="state.loading || !activeSheet || state.sheets.length <= 1" @click="requestDeleteActiveSheet">Delete</button>
        <button type="button" :disabled="state.loading || !activeSheet || activeVisibleSheetIndex <= 0" @click="moveActiveSheet(-1)">Move left</button>
        <button type="button" :disabled="state.loading || !activeSheet || activeVisibleSheetIndex >= visibleSheets.length - 1" @click="moveActiveSheet(1)">Move right</button>
      </div>
    </nav>

    <div v-if="state.databaseAvailable && !databaseTableActive" class="spreadsheet-database-upgrade" role="status">
      <span>Turn this sheet into a typed database to add status, people, dates and linked records.</span>
      <button type="button" :disabled="state.loading || !activeSheet || activeSheetReadOnly" @click="useColumnTypes">Use column types</button>
    </div>

    <SheetDatabaseViewBar
      v-if="databaseTableActive && controller.sheetDatabase"
      :database="controller.sheetDatabase!"
      :sheet-id="state.activeSheetId"
      :revision="state.databaseRevision"
      :active-view-id="activeDatabaseViewId"
      :apply-operations="controller.applyDatabaseOperations.bind(controller)"
      @select="selectDatabaseView"
    />
    <SheetDbConnectedPageView
      v-if="databaseTableActive && controller.sheetDatabase && props.documentFile.collectionId"
      :data-source="filesDataSource"
      :database="controller.sheetDatabase"
      :sheet-id="state.activeSheetId"
      :revision="state.databaseRevision"
      :collection-id="props.documentFile.collectionId"
      :committed-revision="committedRevision"
      @grant-updated="savePageGrant"
    />

    <div class="spreadsheet-grid-frame" :class="{ 'spreadsheet-database-mode':databaseTableActive }" @wheel.capture="onGridWheel">
      <div ref="gridRoot" class="spreadsheet-grid" />
      <SpreadsheetFilterHeaderOverlay
        v-if="!databaseTableActive"
        :key="state.activeSheetId"
        :enabled="state.sortFilter.enabled"
        :columns="state.sortFilter.columns"
        :controller="controller"
        :grid-width="gridWidth"
        :scroll-left="headerScrollLeft"
        :header-top="gridHeaderTop"
        @sort="sortFromFilter"
        @apply="applyFilterSelection"
        @clear="clearFilterSelection"
      />
      <div v-if="toastMessage && !databaseTableActive" class="spreadsheet-sort-toast" role="status" aria-live="polite">{{ toastMessage }}</div>
      <SpreadsheetChartOverlay v-if="!databaseTableActive" :charts="state.charts" :active-sheet-id="state.activeSheetId" />
      <section v-if="chartPanelOpen && !databaseTableActive" class="spreadsheet-chart-panel" aria-label="Create a chart">
        <header class="spreadsheet-chart-panel-header">
          <h2>Chart</h2>
          <button type="button" aria-label="Close chart panel" @click="chartPanelOpen = false">×</button>
        </header>
        <div class="spreadsheet-chart-panel-body">
          <div class="spreadsheet-chart-field">
            <span class="spreadsheet-chart-field-label">Type</span>
            <div class="spreadsheet-chart-types" role="group" aria-label="Chart type">
              <button
                v-for="item in chartTypes"
                :key="item.value"
                type="button"
                :class="{ active: chartType === item.value }"
                :aria-pressed="chartType === item.value"
                @click="chartType = item.value"
              >
                {{ item.label }}
              </button>
            </div>
          </div>
          <label class="spreadsheet-chart-field">
            <span class="spreadsheet-chart-field-label">Title</span>
            <input v-model="chartTitle" type="text" maxlength="255" placeholder="Chart title" />
          </label>
          <p class="spreadsheet-chart-hint">Select a table with a header row, category labels, and values. The chart stays linked to those cells.</p>
          <button type="button" class="spreadsheet-chart-insert" @click="insertChart">Insert chart</button>
        </div>
      </section>
      <div v-if="databaseTableActive && controller.sheetDatabase" class="spreadsheet-database-overlay">
        <SheetDatabaseGridPanel
          v-if="!activeDatabaseView || activeDatabaseView.kind === 'grid'"
          :database="databaseForGridView!"
          :sheet-id="state.activeSheetId"
          :sheets="state.sheets"
          :actor="controller.sheetDatabaseActor"
          :revision="state.databaseRevision"
          :apply-operations="controller.applyDatabaseOperations.bind(controller)"
          @cell-edit="edit => controller.recordDatabaseCellEdit(edit)"
        />
        <component
          :is="activeDatabaseViewComponent"
          v-else-if="activeDatabaseView && activeDatabaseViewComponent"
          :database="databaseForGridView!"
          :sheet-id="state.activeSheetId"
          :view="activeDatabaseView"
          :actor="controller.sheetDatabaseActor"
          :revision="state.databaseRevision"
          :apply-operations="controller.applyDatabaseOperations.bind(controller)"
          @open-row="openDatabaseRow"
        />
        <div v-else class="spreadsheet-database-view-unavailable" role="status">
          This view type is not registered in this build yet.
        </div>
        <SheetDatabaseRowCard
          v-if="openDatabaseRowId && controller.sheetDatabase"
          :database="databaseForGridView!"
          :sheet-id="openDatabaseSheetId"
          :row-id="openDatabaseRowId"
          :sheets="state.sheets"
          :actor="controller.sheetDatabaseActor"
          :revision="state.databaseRevision"
          :apply-operations="controller.applyDatabaseOperations.bind(controller)"
          @close="closeDatabaseRow"
        />
      </div>
      <div v-if="state.loading" class="spreadsheet-loading" role="status">Opening spreadsheet…</div>
    </div>
    <SheetDatabaseNameDialog
      :open="sheetNameDialogOpen"
      title="Rename sheet"
      :initial-name="sheetNameDialogInitialName"
      @cancel="cancelRenameSheet"
      @confirm="confirmRenameSheet"
    />
    <SpreadsheetConfirmDialog
      :open="deleteSheetDialogOpen"
      title="Delete sheet?"
      :message="`Delete the sheet “${ deleteSheetName }”? This cannot be undone.`"
      confirm-label="Delete sheet"
      @cancel="cancelDeleteActiveSheet"
      @confirm="confirmDeleteActiveSheet"
    />
  </main>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';

import { CsvSpreadsheetCodec } from '@pkg/shared/spreadsheet/csv/CsvSpreadsheetCodec';
import { OoxmlSpreadsheetCodec } from '@pkg/shared/spreadsheet/ooxml/OoxmlSpreadsheetCodec';
import { openWorkspaceTab, registerBrowserTabCloseGuard } from '@pkg/composables/useBrowserTabs';
import { useTheme } from '@pkg/composables/useTheme';
import { SpreadsheetEditorController } from './SpreadsheetEditorController';
import { DesktopFilesDataSource } from '../DesktopFilesDataSource';
import { FilesFolderReturn } from '../FilesFolderReturn';
import SheetDbConnectedPageView from '../sheet-pages/SheetDbConnectedPageView.vue';
import { SheetDatabaseActorProvider } from './database/SheetDatabaseActorProvider';
import { SheetDatabaseProvider } from './database/SheetDatabaseProvider';
import { WorkbookSheetDatabaseOpener } from '@pkg/shared/spreadsheet/database/WorkbookSheetDatabaseOpener';
import SheetDatabaseGridPanel from './database/SheetDatabaseGridPanel.vue';
import SheetDatabaseNameDialog from './database/SheetDatabaseNameDialog.vue';
import SpreadsheetConfirmDialog from './SpreadsheetConfirmDialog.vue';
import SheetDatabaseViewBar from './views/SheetDatabaseViewBar.vue';
import SheetDatabaseRowCard from './database/SheetDatabaseRowCard.vue';
import SheetBoardView from './views/SheetBoardView.vue';
import { SheetCalendarTimelineFormRegistrar } from './views/SheetCalendarTimelineFormRegistrar';
import { SheetDatabaseViewDataSource } from './views/SheetDatabaseViewDataSource';
import { SheetViewRegistry } from './views/SheetViewRegistry';
import { SpreadsheetCodecRegistry } from './SpreadsheetCodecRegistry';
import { DesktopSpreadsheetFileIoPort } from './io/DesktopSpreadsheetFileIoPort';
import { SpreadsheetFileGateway } from './io/SpreadsheetFileGateway';
import { SpreadsheetSaveSchedulerFactory } from './io/SpreadsheetSaveSchedulerFactory';
import { SpreadsheetUniverSessionFactory } from './SpreadsheetUniverSessionFactory';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import SpreadsheetChartOverlay from './SpreadsheetChartOverlay.vue';
import SpreadsheetFilterHeaderOverlay from './SpreadsheetFilterHeaderOverlay.vue';
import SpreadsheetSortFilterToolbar from './SpreadsheetSortFilterToolbar.vue';
import { SullaSettingsModel } from '@pkg/agent/database/models/SullaSettingsModel';

import type { SpreadsheetEditorSnapshot } from './SpreadsheetEditorController';
import type { SpreadsheetSortDirection } from './SpreadsheetSortFilterController';
import type { BrowserTab } from '@pkg/composables/useBrowserTabs';
import type { SpreadsheetStylePatch } from '@pkg/shared/spreadsheet/SpreadsheetContracts';
import type { SpreadsheetChartType } from '@pkg/shared/spreadsheet/SpreadsheetChartModelBuilder';
import type { SheetDbPageGrant } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';

const props = defineProps<{ tabId:string; documentFile:NonNullable<BrowserTab['documentFile']> }>();
const { isDark } = useTheme();
const folderReturn = new FilesFolderReturn(openWorkspaceTab);
const backIcon = '<svg viewBox="0 0 24 24"><path d="m15 18-6-6 6-6"/></svg>';
const gridRoot = ref<HTMLElement | null>(null);
const fontColor = ref('#000000');
const fillColor = ref('#fff2cc');
const borderMode = ref<'none' | 'all' | 'outer' | 'bottom'>('all');
const numberFormat = ref('$#,##0.00');
const horizontalAlign = ref<'left' | 'center' | 'right'>('left');
const verticalAlign = ref<'top' | 'middle' | 'bottom'>('middle');
const columnWidth = ref(120);
const freezeRows = ref(1);
const freezeCols = ref(0);
const chartPanelOpen = ref(false);
const chartType = ref<SpreadsheetChartType>('bar');
const chartTitle = ref('');
const headerScrollLeft = ref(0);
const gridWidth = ref(0);
const gridHeaderTop = ref(0);
const toastMessage = ref('');
const committedRevision = ref(0);
const chartTypes = [
  { value:'bar', label:'Bar' },
  { value:'line', label:'Line' },
  { value:'pie', label:'Pie' },
] as const;
const state = ref<SpreadsheetEditorSnapshot>({
  loading:true,
  fileName:'',
  sheets:[],
  charts:[],
  activeSheetId:'',
  save:{ status:'saved', label:'Saved', versionId:'' },
  sortFilter:{ enabled:false, active:false, visibleRows:0, totalRows:0, selectedColumn:0, selectedColumnLabel:'Column A', selectedColumnNumeric:false, columns:[] },
  error:'',
  notice:'',
  remoteUpdate:null,
  remoteUpdateResolving:false,
  databaseAvailable:false,
  databaseRevision:0,
});
let unregisterCloseGuard:(() => void) | undefined;
let resizeObserver:ResizeObserver | undefined;
let gridLayoutObserver:MutationObserver | undefined;
let gridMountObserver:MutationObserver | undefined;
let gridMeasureFrame:number | undefined;
let toastTimer:number | undefined;
const databaseProvider = new SheetDatabaseProvider(new WorkbookSheetDatabaseOpener());
const filesDataSource = new DesktopFilesDataSource();
const databaseActorProvider = new SheetDatabaseActorProvider(async () => {
  try {
    const [account, savedName] = await Promise.all([
      ipcRenderer.invoke('sulla-cloud:get-status'),
      SullaSettingsModel.get('primaryUserName', 'You'),
    ]);
    const configuredName = typeof savedName === 'string' ? savedName.trim() : '';
    return {
      kind:'person',
      id:account.signedIn && account.userId ? account.userId : 'local-person',
      name:account.signedIn && account.name.trim() ? account.name.trim() : configuredName || 'You',
    };
  }
  catch {
    return { kind:'person', id:'local-person', name:'You' };
  }
});
const controller = new SpreadsheetEditorController(
  props.documentFile,
  new SpreadsheetFileGateway(new DesktopSpreadsheetFileIoPort()),
  new SpreadsheetCodecRegistry([new CsvSpreadsheetCodec(), new OoxmlSpreadsheetCodec()]),
  new SpreadsheetUniverSessionFactory(),
  new SpreadsheetSaveSchedulerFactory(),
  snapshot => { state.value = snapshot; },
  databaseProvider,
  databaseActorProvider,
);
const databaseViewRegistry = new SheetViewRegistry();
databaseViewRegistry.register('board', SheetBoardView);
new SheetCalendarTimelineFormRegistrar().register(databaseViewRegistry);
const activeDatabaseViewId = ref('');
const activeDatabaseView = computed(() => {
  void state.value.databaseRevision;
  return controller.sheetDatabase?.schema().views.find(view => view.id === activeDatabaseViewId.value && view.sheetId === state.value.activeSheetId);
});
const activeDatabaseViewComponent = computed(() => activeDatabaseView.value ? databaseViewRegistry.resolve(activeDatabaseView.value.kind) : undefined);
const databaseForGridView = computed(() => {
  void state.value.databaseRevision;
  const database = controller.sheetDatabase;
  const view = activeDatabaseView.value?.kind === 'grid' ? activeDatabaseView.value : undefined;
  return database ? new SheetDatabaseViewDataSource(database, view, (sheetId, row, col) => controller.computedNumberAt(sheetId, row, col)) : undefined;
});
const openDatabaseSheetId = ref('');
const openDatabaseRowId = ref('');
const sheetNameDialogOpen = ref(false);
const sheetNameDialogInitialName = ref('');
const sheetNameDialogTargetId = ref('');
const deleteSheetDialogOpen = ref(false);
const deleteSheetTargetId = ref('');
const deleteSheetName = ref('');
const visibleSheets = computed(() => state.value.sheets.filter(sheet => !sheet.hidden && !/^_sulla_/i.test(sheet.name.trim())));
const activeSheet = computed(() => state.value.sheets.find(sheet => sheet.id === state.value.activeSheetId));
const activeVisibleSheetIndex = computed(() => visibleSheets.value.findIndex(sheet => sheet.id === state.value.activeSheetId));
const activeSheetReadOnly = computed(() => activeSheet.value?.readOnly ?? false);
const supportsSheetStructure = computed(() => /\.(?:xlsx|xlsm)$/i.test(props.documentFile.path));
const supportsMerges = computed(() => /\.(?:xlsx|xlsm)$/i.test(props.documentFile.path));
const mergeTooltip = computed(() => supportsMerges.value ? 'Merge or unmerge selected cells' : 'Merging needs an Excel file');
const fallbackName = computed(() => props.documentFile.path.split('/').at(-1) || 'Spreadsheet');
const breadcrumbPath = computed(() => props.documentFile.path.split('/').slice(0, -1).filter(Boolean).join(' / '));
const breadcrumbFileName = computed(() => state.value.fileName || fallbackName.value);
const databaseTableActive = computed(() => {
  void state.value.databaseRevision;
  return state.value.databaseAvailable && Boolean(controller.sheetDatabase?.isTable(state.value.activeSheetId));
});

function useColumnTypes():void {
  if (!state.value.activeSheetId) return;
  controller.applyDatabaseOperations([{ op:'make-table', sheetId:state.value.activeSheetId }]);
}

function backToFiles():void {
  void folderReturn.openFileFolder(props.documentFile.path, props.documentFile.collectionId)
    .catch(error => console.warn('[SpreadsheetEditorShell] Could not open File Manager tab:', error));
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown, true);
  window.addEventListener('resize', scheduleGridFrameMeasurement, { passive:true });
  unregisterCloseGuard = registerBrowserTabCloseGuard(props.tabId, () => controller.saveNow());
  const root = gridRoot.value;

  if (root) {
    gridWidth.value = root.clientWidth;
    resizeObserver = new ResizeObserver(scheduleGridFrameMeasurement);
    resizeObserver.observe(root);
    controller.setDarkMode(isDark.value);
    observeGridMount(root);
    void controller.open(root).then(() => {
      if (root !== gridRoot.value) return;
      scheduleGridFrameMeasurement();
      const firstVisibleSheet = visibleSheets.value[0];
      if (firstVisibleSheet && firstVisibleSheet.id !== state.value.activeSheetId) controller.activateSheet(firstVisibleSheet.id);
    });
  }
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown, true);
  window.removeEventListener('resize', scheduleGridFrameMeasurement);
  resizeObserver?.disconnect();
  gridLayoutObserver?.disconnect();
  gridMountObserver?.disconnect();
  if (gridMeasureFrame !== undefined) window.cancelAnimationFrame(gridMeasureFrame);
  gridMeasureFrame = undefined;
  if (toastTimer !== undefined) window.clearTimeout(toastTimer);
  unregisterCloseGuard?.();
  void controller.flushAndDispose();
});

let observedGridCanvas:HTMLElement | null = null;
let observedFormulaBar:HTMLElement | null = null;

function observeGridMount(root:HTMLElement):void {
  if (!gridMountObserver) {
    gridMountObserver = new MutationObserver(() => attachGridLayoutObservers(root));
    // Univer can mount well after the editor shell. Watch only insertions until
    // both layout targets exist, then switch to the narrow observers below.
    gridMountObserver.observe(root, { childList:true, subtree:true });
  }
  attachGridLayoutObservers(root);
}

function findFormulaBar(root:HTMLElement):HTMLElement | null {
  return root.querySelector<HTMLElement>(
    '[data-u-comp="formula-bar"], [data-u-comp="formulaBar"], [class*="formula-bar"], [class*="formulaBar"]',
  );
}

function attachGridLayoutObservers(root:HTMLElement):void {
  const formulaBar = findFormulaBar(root);
  const canvas = findSheetCanvas(root);

  if (!formulaBar || !canvas) {
    scheduleGridFrameMeasurement();
    return;
  }

  if (observedFormulaBar !== formulaBar) {
    if (observedFormulaBar) resizeObserver?.unobserve(observedFormulaBar);
    gridLayoutObserver?.disconnect();
    observedFormulaBar = formulaBar;
    resizeObserver?.observe(formulaBar);
    gridLayoutObserver = new MutationObserver(scheduleGridFrameMeasurement);
    gridLayoutObserver.observe(formulaBar, {
      attributes:true,
      attributeFilter:['aria-hidden', 'class', 'hidden', 'style'],
      childList:true,
    });
  }

  gridMountObserver?.disconnect();
  gridMountObserver = undefined;
  scheduleGridFrameMeasurement();
}

// The sheet canvas (column headers + cells) is the largest canvas Univer renders; the formula bar has its own,
// smaller canvas above it. Filter arrows sit on the sheet canvas's top edge, which is the column-header row.
function findSheetCanvas(root:HTMLElement):HTMLElement | null {
  const formulaBar = findFormulaBar(root);
  let best:HTMLElement | null = null;
  let bestArea = 0;
  let firstCandidate:HTMLElement | null = null;

  for (const canvas of Array.from(root.querySelectorAll<HTMLElement>('canvas'))) {
    if (formulaBar?.contains(canvas)) continue;
    firstCandidate ??= canvas;
    const rect = canvas.getBoundingClientRect();
    const area = rect.width * rect.height;

    if (area > bestArea) {
      best = canvas;
      bestArea = area;
    }
  }

  return best ?? firstCandidate;
}

function scheduleGridFrameMeasurement():void {
  if (gridMeasureFrame !== undefined) return;
  gridMeasureFrame = window.requestAnimationFrame(() => {
    gridMeasureFrame = undefined;
    measureGridFrame();
  });
}

function measureGridFrame():void {
  const root = gridRoot.value;

  gridWidth.value = root?.clientWidth ?? 0;
  const canvas = root ? findSheetCanvas(root) : null;

  if (canvas !== observedGridCanvas) {
    if (observedGridCanvas) resizeObserver?.unobserve(observedGridCanvas);
    if (canvas) resizeObserver?.observe(canvas);
    observedGridCanvas = canvas;
  }
  gridHeaderTop.value = canvas && root ? Math.max(0, canvas.getBoundingClientRect().top - root.getBoundingClientRect().top) : 0;
}

watch(isDark, dark => { controller.setDarkMode(dark); });

watch(() => state.value.activeSheetId, () => {
  headerScrollLeft.value = 0;
  activeDatabaseViewId.value = '';
  closeDatabaseRow();
});

watch(() => state.value.save.versionId, (versionId, previousVersionId) => {
  if (versionId && versionId !== previousVersionId) committedRevision.value += 1;
}, { immediate:true });

watch(() => state.value.databaseRevision, () => {
  const viewId = activeDatabaseViewId.value;
  if (viewId && !controller.sheetDatabase?.schema().views.some(view => view.id === viewId && view.sheetId === state.value.activeSheetId)) {
    activeDatabaseViewId.value = '';
  }
});

function selectDatabaseView(viewId:string):void {
  activeDatabaseViewId.value = viewId;
  closeDatabaseRow();
}

function savePageGrant(grant:SheetDbPageGrant):void {
  if (!controller.applyDatabaseOperations([{ op:'save-page-grant', grant }])) {
    toastMessage.value = 'The page sharing update could not be saved to this workbook.';
  }
}

function openDatabaseRow(sheetId:string, rowId:string):void {
  if (!controller.sheetDatabase?.getRow(sheetId, rowId)) return;
  openDatabaseSheetId.value = sheetId;
  openDatabaseRowId.value = rowId;
}

function closeDatabaseRow():void {
  openDatabaseSheetId.value = '';
  openDatabaseRowId.value = '';
}

function activateSheet(sheetId:string):void {
  controller.activateSheet(sheetId);
}

function renameActiveSheet():void {
  const sheet = activeSheet.value;

  if (!sheet) return;
  sheetNameDialogTargetId.value = sheet.id;
  sheetNameDialogInitialName.value = sheet.name;
  sheetNameDialogOpen.value = true;
}

function confirmRenameSheet(name:string):void {
  const sheetId = sheetNameDialogTargetId.value;
  sheetNameDialogOpen.value = false;
  sheetNameDialogTargetId.value = '';
  if (sheetId) controller.renameSheet(sheetId, name);
}

function cancelRenameSheet():void {
  sheetNameDialogOpen.value = false;
  sheetNameDialogTargetId.value = '';
}

function requestDeleteActiveSheet():void {
  const sheet = activeSheet.value;

  if (!sheet) return;
  deleteSheetTargetId.value = sheet.id;
  deleteSheetName.value = sheet.name;
  deleteSheetDialogOpen.value = true;
}

function confirmDeleteActiveSheet():void {
  const sheetId = deleteSheetTargetId.value;

  deleteSheetDialogOpen.value = false;
  deleteSheetTargetId.value = '';
  deleteSheetName.value = '';
  if (sheetId) controller.deleteSheet(sheetId);
}

function cancelDeleteActiveSheet():void {
  deleteSheetDialogOpen.value = false;
  deleteSheetTargetId.value = '';
  deleteSheetName.value = '';
}

function moveActiveSheet(direction:-1 | 1):void {
  const sheet = activeSheet.value;
  const neighbor = visibleSheets.value[activeVisibleSheetIndex.value + direction];

  if (!sheet || !neighbor) return;
  const targetIndex = state.value.sheets.findIndex(candidate => candidate.id === neighbor.id);

  if (targetIndex >= 0) controller.moveSheet(sheet.id, targetIndex);
}

function saveNow():void {
  void controller.saveNow();
}

function keepMine():void {
  void controller.keepMine();
}

function reloadRemote():void {
  void controller.reloadRemote();
}

function applyStyle(style:SpreadsheetStylePatch):void {
  controller.applyStyle(style);
}

function applyColumnWidth():void {
  controller.applyColumnWidth(columnWidth.value);
}

function applyFreeze():void {
  controller.applyFreeze(freezeRows.value, freezeCols.value);
}

function toggleChartPanel():void {
  chartPanelOpen.value = !chartPanelOpen.value;
}

function insertChart():void {
  if (controller.createChart(chartType.value, chartTitle.value)) chartPanelOpen.value = false;
}

function onKeydown(event:KeyboardEvent):void {
  const target = event.target as HTMLElement | null;
  const key = event.key.toLocaleLowerCase('en-US');

  if (target?.closest('dialog[open], [role="dialog"][aria-modal="true"]')) return;
  if (key === 'backspace' || key === 'delete') {
    if (event.metaKey || event.ctrlKey || event.altKey || controller.hasUncommittedEdit()) return;
    const spreadsheetTarget = target?.closest('.spreadsheet-editor-shell, [data-u-comp="editor"]');

    if (!spreadsheetTarget || target?.closest('input, textarea, select')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    controller.clearSelectedCells();
    return;
  }
  if (!(event.metaKey || event.ctrlKey)) return;

  if (key === 's') {
    event.preventDefault();
    event.stopPropagation();
    saveNow();
    return;
  }
  // While an actual cell/formula-bar edit is active, keep the text editor's native history.
  if (controller.hasUncommittedEdit()) return;
  if (key === 'z') {
    if (isEditingTextOrDatabaseCell(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.shiftKey) controller.redo();
    else controller.undo();
    return;
  }
  if (key === 'y' && event.ctrlKey) {
    if (isEditingTextOrDatabaseCell(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    controller.redo();
  }
}

function isEditingTextOrDatabaseCell(target:EventTarget | null):boolean {
  if (!(target instanceof Element)) return false;
  // The normal cell editor stays mounted while idle; actual popup fields inside the grid still need native undo.
  if (target.closest('#__editor___INTERNAL_EDITOR__DOCS_NORMAL')) return false;
  return target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], .database-cell-editor') !== null;
}

function toggleFilter():void {
  controller.toggleFilter(!state.value.sortFilter.enabled);
}

function applyFilterSelection(column:number, values:string[]):void {
  controller.applyFilter(column, values);
}

function clearFilterSelection(column:number):void {
  controller.clearFilter(column);
}

function sortFromFilter(column:number, direction:SpreadsheetSortDirection):void {
  runSort(direction, column);
}

function runSort(direction:SpreadsheetSortDirection, column?:number):void {
  const name = column === undefined ? state.value.sortFilter.selectedColumnLabel
    : state.value.sortFilter.columns.find(item => item.index === column)?.label ?? `Column ${ column + 1 }`;

  if (!controller.sortColumn(direction, column)) {
    if (state.value.error.toLocaleLowerCase('en-US').includes('merged')) showToast(state.value.error);
    return;
  }
  showToast(`Sorted by ${ name }. Undo with ⌘Z.`);
}

function showToast(message:string):void {
  toastMessage.value = message;
  if (toastTimer !== undefined) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => { toastMessage.value = ''; }, 2600);
}

function onGridWheel(event:WheelEvent):void {
  const horizontalDelta = event.shiftKey && event.deltaX === 0 ? event.deltaY : event.deltaX;

  if (!horizontalDelta) return;
  const totalWidth = state.value.sortFilter.columns.reduce((sum, column) => sum + column.width, 0);
  const maxOffset = Math.max(0, totalWidth - Math.max(0, gridWidth.value - 46));

  headerScrollLeft.value = Math.min(maxOffset, Math.max(0, headerScrollLeft.value + horizontalDelta));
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
  box-sizing: border-box;
  display: flex;
  width: 100%;
  min-height: 46px;
  min-width: 0;
  align-items: center;
  gap: 8px;
  border-bottom: 1px solid var(--border-default);
  padding: 6px 14px;
}

.spreadsheet-editor-back {
  display: flex;
  flex: none;
  align-items: center;
  gap: 4px;
  padding: 4px 6px;
  border: 0;
  border-radius: 7px;
  color: var(--text-secondary);
  background: transparent;
  font-size: 13px;
  cursor: pointer;
  white-space: nowrap;
}

.spreadsheet-editor-back span {
  display: flex;
  width: 16px;
  height: 16px;
  align-items: center;
}

.spreadsheet-editor-back :deep(svg) {
  width: 16px;
  height: 16px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.spreadsheet-editor-back:focus-visible {
  outline: 2px solid var(--accent-primary);
  outline-offset: 2px;
}

.spreadsheet-editor-breadcrumbs {
  display: flex;
  flex: 1;
  min-width: 0;
  align-items: center;
  gap: 6px;
  overflow: hidden;
  color: var(--text-muted);
  font-size: 12.5px;
  white-space: nowrap;
}

.spreadsheet-editor-path {
  flex: none;
  max-width: 50%;
  overflow: hidden;
  color: var(--text-muted);
  text-overflow: ellipsis;
}

.spreadsheet-editor-file-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--text-primary);
  font-size: 12.5px;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.spreadsheet-save-status,
.spreadsheet-notice {
  color: var(--text-secondary);
  font-size: 12px;
}

.spreadsheet-save-status {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 120px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.spreadsheet-save-button,
.spreadsheet-sheet-picker button,
.spreadsheet-structure-toolbar button,
.spreadsheet-format-toolbar button,
.spreadsheet-format-toolbar select,
.spreadsheet-format-toolbar input[type="number"] {
  border: 1px solid var(--border-default);
  border-radius: 6px;
  padding: 5px 10px;
  color: var(--text-primary);
  background: var(--bg-surface);
  font-size: 12px;
}

.spreadsheet-save-button {
  flex: none;
  white-space: nowrap;
}

@media (max-width: 640px) {
  .spreadsheet-editor-toolbar {
    gap: 6px;
    padding-right: 10px;
    padding-left: 10px;
  }

  .spreadsheet-editor-path {
    display: none;
  }

  .spreadsheet-save-status {
    max-width: 80px;
  }
}

.spreadsheet-format-toolbar {
  position: relative;
  z-index: 20;
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 6px;
  overflow-x: auto;
  border-bottom: 1px solid var(--border-default);
  padding: 5px 10px;
  white-space: nowrap;
}

.spreadsheet-grid :deep(header.univer-w-screen) {
  position: relative;
  z-index: 20;
}

.spreadsheet-format-toolbar label {
  display: flex;
  align-items: center;
  gap: 4px;
  color: var(--text-secondary);
  font-size: 11px;
}

.spreadsheet-format-toolbar input[type="color"] {
  width: 26px;
  height: 25px;
  padding: 1px;
}

.spreadsheet-format-toolbar input[type="number"] {
  width: 70px;
}

.spreadsheet-merge-actions {
  position: relative;
  z-index: 20;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.spreadsheet-sort-toast {
  position: absolute;
  z-index: 9;
  right: 12px;
  bottom: 12px;
  max-width: calc(100% - 24px);
  border: 1px solid var(--border-default);
  border-radius: 8px;
  padding: 9px 12px;
  color: var(--text-primary);
  background: var(--bg-surface);
  box-shadow: var(--shadow-md, 0 6px 20px rgb(15 23 42 / 14%));
  font-size: 12px;
}

.spreadsheet-save-button:disabled {
  cursor: wait;
  opacity: .6;
}

.spreadsheet-sheet-picker {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  overflow-x: auto;
  border-bottom: 1px solid var(--border-default);
  padding: 5px 12px;
}

.spreadsheet-sheet-tabs,
.spreadsheet-sheet-actions {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 6px;
}

.spreadsheet-structure-toolbar {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 6px;
  overflow-x: auto;
  border-bottom: 1px solid var(--border-default);
  padding: 5px 10px;
  white-space: nowrap;
}

.spreadsheet-structure-toolbar button:disabled,
.spreadsheet-sheet-picker button:disabled {
  cursor: not-allowed;
  opacity: .55;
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

.spreadsheet-remote-update {
  display: flex;
  flex: 0 0 auto;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  margin: 8px 12px 0;
  border: 1px solid var(--border-default);
  border-radius: 8px;
  padding: 9px 11px;
  background: var(--bg-surface-hover);
  font-size: 12px;
}

.spreadsheet-remote-update-copy {
  flex: 1 1 260px;
}

.spreadsheet-remote-update-copy span {
  color: var(--text-secondary);
}

.spreadsheet-remote-update-actions {
  display: flex;
  flex: 0 0 auto;
  flex-wrap: wrap;
  gap: 6px;
}

.spreadsheet-remote-update-actions button {
  border: 1px solid var(--border-default);
  border-radius: 6px;
  padding: 5px 9px;
  color: var(--text-primary);
  background: var(--bg-surface);
  font-size: 12px;
}

.spreadsheet-remote-update-actions button.primary {
  border-color: var(--accent-primary);
  background: var(--accent-primary);
  color: var(--text-on-accent, white);
  font-weight: 600;
}

.spreadsheet-remote-update-actions button:disabled {
  cursor: default;
  opacity: .65;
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

.spreadsheet-chart-action[aria-pressed="true"] {
  border-color: var(--border-focus);
  background: var(--bg-surface-hover);
}

.spreadsheet-chart-panel {
  position: absolute;
  z-index: 7;
  top: 0;
  right: 0;
  bottom: 0;
  display: flex;
  width: 312px;
  max-width: calc(100% - 16px);
  flex-direction: column;
  overflow: hidden;
  border-left: 1px solid var(--border-default);
  color: var(--text-primary);
  background: var(--bg-page);
  box-shadow: var(--shadow-md, 0 10px 28px rgb(15 23 42 / 14%));
}

.spreadsheet-chart-panel-header {
  display: flex;
  height: 48px;
  flex: none;
  align-items: center;
  justify-content: space-between;
  border-bottom: 1px solid var(--border-default);
  padding: 0 12px 0 16px;
}

.spreadsheet-chart-panel-header h2 {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
}

.spreadsheet-chart-panel-header button,
.spreadsheet-chart-types button,
.spreadsheet-chart-field input,
.spreadsheet-chart-insert {
  border: 1px solid var(--border-default);
  border-radius: 8px;
  color: var(--text-primary);
  background: var(--bg-surface);
  font-size: 12px;
}

.spreadsheet-chart-panel-header button {
  width: 30px;
  height: 30px;
  font-size: 20px;
}

.spreadsheet-chart-panel-body {
  overflow: auto;
  padding: 14px 16px 20px;
}

.spreadsheet-chart-field {
  display: grid;
  gap: 6px;
  margin-bottom: 16px;
}

.spreadsheet-chart-field-label {
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 500;
}

.spreadsheet-chart-types {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 4px;
  border: 1px solid var(--border-default);
  border-radius: 10px;
  padding: 3px;
  background: var(--bg-surface-hover);
}

.spreadsheet-chart-types button {
  padding: 8px 4px;
  color: var(--text-secondary);
  background: transparent;
}

.spreadsheet-chart-types button.active {
  color: var(--text-primary);
  background: var(--bg-page);
  box-shadow: 0 1px 2px rgb(15 23 42 / 12%);
}

.spreadsheet-chart-field input {
  height: 34px;
  padding: 0 10px;
  outline: none;
}

.spreadsheet-chart-field input:focus {
  border-color: var(--border-focus);
}

.spreadsheet-chart-hint {
  margin: 0 0 16px;
  border-radius: 10px;
  padding: 10px 12px;
  color: var(--text-secondary);
  background: var(--bg-surface-hover);
  font-size: 12px;
  line-height: 1.45;
}

.spreadsheet-chart-insert {
  width: 100%;
  padding: 9px 12px;
  border-color: var(--accent-primary);
  color: var(--text-on-accent, #fff);
  background: var(--accent-primary);
  font-weight: 600;
}

.spreadsheet-grid {
  width: 100%;
  height: 100%;
  min-height: 280px;
}

.spreadsheet-database-upgrade {
  display:flex;
  flex:0 0 auto;
  align-items:center;
  justify-content:space-between;
  gap:12px;
  border-bottom:1px solid var(--border-default);
  padding:8px 12px;
  color:var(--text-secondary);
  background:var(--bg-surface-hover);
  font-size:12px;
}

.spreadsheet-database-upgrade button {
  flex:0 0 auto;
  border:1px solid var(--accent-primary);
  border-radius:7px;
  padding:6px 10px;
  color:var(--text-on-accent,#fff);
  background:var(--accent-primary);
  font-size:12px;
  font-weight:600;
}

.spreadsheet-database-upgrade button:disabled { opacity:.6; }

.spreadsheet-database-overlay {
  position:absolute;
  /* Univer sets an inline z-index of 8 on its canvas layer; the typed table must paint and take clicks above it, below the Univer header (20) and menus (30+). */
  z-index:12;
  /* Univer's formula bar occupies the top 28px of the grid frame; keep typed-table controls below it. */
  top:28px;
  right:0;
  bottom:0;
  left:0;
  overflow:hidden;
  background:var(--bg-surface);
}

.spreadsheet-database-view-unavailable {
  display: grid;
  height: 100%;
  place-items: center;
  padding: 20px;
  color: var(--text-secondary);
  text-align: center;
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

@media (max-width: 560px) {
  .spreadsheet-database-upgrade { align-items:flex-start; flex-direction:column; }
  .spreadsheet-database-upgrade button { width:100%; }
  .spreadsheet-chart-panel {
    top: auto;
    right: 0;
    bottom: 0;
    left: 0;
    width: auto;
    max-height: 62%;
    border-top: 1px solid var(--border-default);
    border-left: 0;
    border-radius: 18px 18px 0 0;
  }
}
</style>
