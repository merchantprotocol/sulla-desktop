<!--
  Sulla Desktop · https://sulladesktop.com
  Copyright (c) 2026 Praxeic Inc.
  SPDX-License-Identifier: GPL-2.0-or-later
  "Sulla" is a trademark. See TRADEMARK.md.
-->
<template>
  <main class="spreadsheet-editor-shell" :class="{ 'spreadsheet-database-active':databaseTableActive }">
    <header class="spreadsheet-editor-toolbar">
      <button type="button" class="spreadsheet-editor-back" @click="backToFiles">
        <span aria-hidden="true" v-html="backIcon" />{{ parentFolderName || 'Files' }}
      </button>
      <div class="spreadsheet-editor-breadcrumbs">
        <strong class="spreadsheet-editor-file-name" :title="breadcrumbFileName">{{ breadcrumbFileName }}</strong>
        <span class="spreadsheet-file-type-chip" :title="`This is a normal ${fileDescription.kindLabel}`">
          <svg aria-hidden="true" viewBox="0 0 16 16"><path d="M3 1.75h6l4 4v8.5H3zM9 1.75v4h4M5.5 9h5M5.5 11.5h5" /></svg>
          {{ fileDescription.kindLabel }} · {{ sheetCountLabel }}
        </span>
      </div>
      <span class="spreadsheet-header-spacer" />
      <div class="spreadsheet-save-status" role="status" aria-live="polite">
        <span class="spreadsheet-save-indicator" :class="`is-${state.save.status}`" />
        <span><strong>{{ state.save.label }}</strong><span class="spreadsheet-version-long"> · version {{ fileVersionLabel }}</span></span>
        <button type="button" class="spreadsheet-restore-button" :disabled="state.loading || !state.save.versionId" @click="restorePreviousVersion">Restore</button>
      </div>
      <span class="spreadsheet-user-avatar" :title="actorName">{{ actorInitial }}</span>
      <div class="spreadsheet-header-actions" role="toolbar" aria-label="File actions">
        <button type="button" class="spreadsheet-header-action" :class="{ active:activeDock === 'sites' }" aria-label="Sites" title="Connected sites" :aria-pressed="activeDock === 'sites'" @click="toggleDock('sites')">
          <svg aria-hidden="true" viewBox="0 0 20 20"><circle cx="10" cy="10" r="7.5" /><path d="M2.7 10h14.6M10 2.5c2 2.1 3 4.6 3 7.5s-1 5.4-3 7.5c-2-2.1-3-4.6-3-7.5s1-5.4 3-7.5z" /></svg>
        </button>
        <button type="button" class="spreadsheet-header-action" :class="{ active:activeDock === 'info' }" aria-label="File info" title="File info" :aria-pressed="activeDock === 'info'" @click="toggleDock('info')">
          <svg aria-hidden="true" viewBox="0 0 20 20"><circle cx="10" cy="10" r="7.5" /><path d="M10 9v5M10 6.5h.01" /></svg>
        </button>
        <button type="button" class="spreadsheet-header-action" aria-label="Version history" title="History" @click="openFileSection('versions')">
          <svg aria-hidden="true" viewBox="0 0 20 20"><path d="M3 9a7 7 0 1 1 2.2 5.1M3 4v5h5M10 6v4l2.5 1.5" /></svg>
        </button>
        <button type="button" class="spreadsheet-header-action" aria-label="Share file" title="Share" @click="openFileSection('share-review')">
          <svg aria-hidden="true" viewBox="0 0 20 20"><path d="M4 9v7h12V9M10 13V3M6.5 6.5 10 3l3.5 3.5" /></svg>
        </button>
        <button type="button" class="spreadsheet-header-action spreadsheet-more-button" aria-label="More" title="More" :aria-expanded="headerMoreOpen" @click="headerMoreOpen = !headerMoreOpen">
          <svg aria-hidden="true" viewBox="0 0 20 20"><circle cx="4" cy="10" r="1" /><circle cx="10" cy="10" r="1" /><circle cx="16" cy="10" r="1" /></svg>
        </button>
      </div>
      <div v-if="headerMoreOpen" class="spreadsheet-more-menu" role="menu">
        <button type="button" role="menuitem" @click="toggleDock('sites'); headerMoreOpen = false">Connected sites</button>
        <button type="button" role="menuitem" @click="toggleDock('info'); headerMoreOpen = false">File info</button>
        <button type="button" role="menuitem" @click="openFileSection('versions'); headerMoreOpen = false">Version history</button>
        <button type="button" role="menuitem" @click="openFileSection('share-review'); headerMoreOpen = false">Share file</button>
        <template v-if="supportsSheetStructure && activeSheet">
          <span class="spreadsheet-more-divider" />
          <button type="button" role="menuitem" :disabled="state.loading" @click="controller.addSheet(); headerMoreOpen = false">Add sheet</button>
          <button type="button" role="menuitem" :disabled="state.loading" @click="renameActiveSheet(); headerMoreOpen = false">Rename {{ activeSheet.name }}</button>
          <button type="button" role="menuitem" :disabled="state.loading || state.sheets.length <= 1" @click="requestDeleteActiveSheet(); headerMoreOpen = false">Delete {{ activeSheet.name }}</button>
          <button type="button" role="menuitem" :disabled="activeVisibleSheetIndex <= 0" @click="moveActiveSheet(-1); headerMoreOpen = false">Move sheet left</button>
          <button type="button" role="menuitem" :disabled="activeVisibleSheetIndex >= visibleSheets.length - 1" @click="moveActiveSheet(1); headerMoreOpen = false">Move sheet right</button>
        </template>
      </div>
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
      :ephemeral-view="ephemeralDatabaseView"
      :apply-operations="controller.applyDatabaseOperations.bind(controller)"
      @select="selectDatabaseView"
      @select-ephemeral="selectEphemeralDatabaseView"
    />

    <div v-if="databaseGridViewActive" class="spreadsheet-database-format-toolbar" role="toolbar" aria-label="Cell formatting and spreadsheet tools">
      <button type="button" aria-label="Undo" title="Undo" :disabled="state.loading" @click="controller.undo()"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M8 14 3 9l5-5M3 9h9a5 5 0 0 1 0 10h-2" /></svg></button>
      <button type="button" aria-label="Redo" title="Redo" :disabled="state.loading" @click="controller.redo()"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="m12 14 5-5-5-5m5 5H8a5 5 0 0 0 0 10h2" /></svg></button>
      <span class="spreadsheet-tool-separator" />
      <label class="spreadsheet-db-format-select"><span class="sr-only">Number format</span><select v-model="numberFormat" aria-label="Number format" @change="applyStyle({ numberFormat })"><option value="$#,##0.00">Currency</option><option value="0%">Percent</option><option value="yyyy-mm-dd">Date</option></select><span aria-hidden="true">⌄</span></label>
      <button type="button" class="spreadsheet-db-text-button" aria-label="Currency format" title="Currency" @click="applyStyle({ numberFormat:'$#,##0.00' })">$</button>
      <button type="button" class="spreadsheet-db-text-button" aria-label="Percent format" title="Percent" @click="applyStyle({ numberFormat:'0%' })">%</button>
      <span class="spreadsheet-tool-separator" />
      <button type="button" aria-label="Bold" title="Bold" @click="applyStyle({ bold:true })"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 3h6a4 4 0 0 1 0 8H5zM5 11h7a4 4 0 0 1 0 8H5z" /></svg></button>
      <button type="button" aria-label="Italic" title="Italic" @click="applyStyle({ italic:true })"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M15 3H8M12 17H5M13 3 7 17" /></svg></button>
      <label class="spreadsheet-database-color-control" title="Text colour">
        <span class="spreadsheet-database-color-glyph" aria-hidden="true">A</span>
        <span class="spreadsheet-database-color-swatch" :style="{ '--spreadsheet-tool-color':fontColor }" aria-hidden="true" />
        <input v-model="fontColor" class="spreadsheet-database-color-input" type="color" aria-label="Text colour" @change="applyStyle({ fontColor })">
      </label>
      <label class="spreadsheet-database-color-control" title="Fill colour">
        <svg viewBox="0 0 20 20" aria-hidden="true"><path d="m4 10 6-6 6 6-6 6-6-6Z" /><path d="M3 16h14M13.5 12.5c0 1 1.5 2.1 1.5 3a1.5 1.5 0 0 1-3 0c0-.9 1.5-2 1.5-3Z" /></svg>
        <span class="spreadsheet-database-color-swatch" :style="{ '--spreadsheet-tool-color':fillColor }" aria-hidden="true" />
        <input v-model="fillColor" class="spreadsheet-database-color-input" type="color" aria-label="Fill colour" @change="applyStyle({ fillColor })">
      </label>
      <span class="spreadsheet-tool-separator" />
      <button type="button" aria-label="Align left" title="Align left" @click="applyStyle({ horizontalAlign:'left' })"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 4h14M3 8h9M3 12h14M3 16h9" /></svg></button>
      <button type="button" aria-label="Align centre" title="Align centre" @click="applyStyle({ horizontalAlign:'center' })"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 4h14M5 8h10M3 12h14M5 16h10M10 2v16" /></svg></button>
      <button type="button" aria-label="Align right" title="Align right" @click="applyStyle({ horizontalAlign:'right' })"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 4h14M8 8h9M3 12h14M8 16h9" /></svg></button>
      <button type="button" aria-label="Wrap text" title="Wrap text" @click="applyStyle({ wrap:true })"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 5h12a3 3 0 0 1 0 6H8" /><path d="m10 8-3 3 3 3M3 15h7" /></svg></button>
      <span class="spreadsheet-tool-separator" />
      <button type="button" aria-label="Freeze" title="Freeze top row" @click="controller.applyFreeze(1, 0)"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 6h14M6 3v14M4 4l12 12" /></svg><span class="spreadsheet-tool-label">Freeze</span><span aria-hidden="true">⌄</span></button>
      <button type="button" aria-label="Sort" title="Sort selected typed column" @click="sortDatabaseSelection"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 4v12M2.5 13 5 16l2.5-3M15 16V4m-2.5 3L15 4l2.5 3" /></svg><span class="spreadsheet-tool-label">Sort</span></button>
      <button type="button" aria-label="Filter" title="Filter" @click="toggleFilter"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 4h14l-5.5 6v5l-3 1v-6z" /></svg><span class="spreadsheet-tool-label">Filter</span></button>
      <span class="spreadsheet-tool-separator" />
      <button type="button" aria-label="Chart" title="Chart" :aria-pressed="chartPanelOpen" @click="toggleChartPanel"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 17h14M5 15V9M10 15V4M15 15v-6" /></svg><span class="spreadsheet-tool-label">Chart</span></button>
      <div class="spreadsheet-functions-anchor">
        <button type="button" aria-label="Functions" title="Functions" :aria-expanded="functionsMenuOpen" @click="functionsMenuOpen = !functionsMenuOpen"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 6h14M5 6v11m0-6h8m2-5v11" /><path d="M3 3h14" /></svg><span class="spreadsheet-tool-label">Functions</span><span aria-hidden="true">⌄</span></button>
        <div v-if="functionsMenuOpen" class="spreadsheet-functions-menu" role="menu">
          <strong>Functions</strong><button v-for="formula in spreadsheetFunctions" :key="formula.name" type="button" role="menuitem" @click="insertFunctionHint(formula.name)">{{ formula.name }}<small>{{ formula.description }}</small></button>
        </div>
      </div>
    </div>
    <div v-if="databaseGridViewActive" class="spreadsheet-database-formula-bar" aria-label="Selected typed cell">
      <span class="spreadsheet-database-name-box">{{ state.databaseSelection?.address || '—' }}</span>
      <span class="spreadsheet-database-fx" aria-hidden="true">fx</span>
      <span class="spreadsheet-database-formula-value">{{ state.databaseSelection ? state.databaseSelection.value : 'Select a typed cell' }}</span>
      <span v-if="state.databaseSelection" class="spreadsheet-database-formula-hint">{{ state.databaseSelection.columnName }} · {{ state.databaseSelection.typeHint }}</span>
    </div>

    <section class="spreadsheet-editor-content">
      <div class="spreadsheet-editor-workarea">
        <div class="spreadsheet-grid-workspace">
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
            <section v-if="chartPanelOpen && (!databaseTableActive || databaseGridViewActive)" class="spreadsheet-chart-panel" aria-label="Create a chart">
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
          :collection-id="props.documentFile.collectionId"
          :workbook-path="props.documentFile.path"
          :files-data-source="filesDataSource"
          :sheets="state.sheets"
          :actor="controller.sheetDatabaseActor"
          :revision="state.databaseRevision"
          :apply-operations="controller.applyDatabaseOperations.bind(controller)"
          @selection-change="captureDatabaseSelection"
          @open-sheet="openDatabaseSheetRow"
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
          :collection-id="props.documentFile.collectionId"
          :workbook-path="props.documentFile.path"
          :files-data-source="filesDataSource"
          :sheets="state.sheets"
          :actor="controller.sheetDatabaseActor"
          :revision="state.databaseRevision"
          :apply-operations="controller.applyDatabaseOperations.bind(controller)"
          @close="closeDatabaseRow"
          @open-sheet="openDatabaseSheetRow"
        />
            </div>
            <div v-if="state.loading" class="spreadsheet-loading" role="status">Opening spreadsheet…</div>
          </div>
        </div>
        <aside v-if="activeDock" class="spreadsheet-right-dock" :class="`is-${activeDock}`">
          <SheetDbConnectedPageView
            v-if="activeDock === 'sites' && databaseTableActive && controller.sheetDatabase && props.documentFile.collectionId"
            :data-source="filesDataSource"
            :database="controller.sheetDatabase"
            :sheet-id="state.activeSheetId"
            :revision="state.databaseRevision"
            :collection-id="props.documentFile.collectionId"
            :committed-revision="committedRevision"
            v-bind="{ onClose:closeDock }"
            @grant-updated="savePageGrant"
          />
          <p v-else-if="activeDock === 'sites'" class="spreadsheet-dock-empty">Make this sheet useful on a site. No connected pages yet.</p>
          <SpreadsheetFileInfoPanel
            v-else-if="activeDock === 'info'"
            :file-name="breadcrumbFileName"
            :file-kind="fileDescription.kindLabel"
            :file-extension="fileDescription.extensionLabel"
            :version-label="fileVersionLabel"
            :sheet-names="visibleSheets.map(sheet => sheet.name)"
            :sheet-count-label="sheetCountLabel"
            :preview="filePreview"
            @close="closeDock"
            @open-file="openInDefaultApp"
            @download-plain-copy="downloadPlainCopy"
          />
        </aside>
      </div>

      <nav v-if="visibleSheets.length > 1 || supportsSheetStructure" aria-label="Workbook sheets" class="spreadsheet-sheet-picker">
        <div class="spreadsheet-sheet-tabs">
          <button
            v-for="sheet in visibleSheets"
            :key="sheet.id"
            type="button"
            :aria-pressed="state.activeSheetId === sheet.id"
            :class="{ active:state.activeSheetId === sheet.id }"
            @click="activateSheet(sheet.id)"
          >
            {{ sheet.name }}<span>{{ sheetRowCount(sheet.id) }}</span>
          </button>
          <button v-if="supportsSheetStructure" type="button" class="spreadsheet-add-sheet" aria-label="Add sheet" title="Add sheet" :disabled="state.loading" @click="controller.addSheet()">＋</button>
        </div>
      </nav>
      <footer v-if="databaseTableActive" class="spreadsheet-database-summary" aria-label="Sheet summary">
        <span>{{ summary.rowCount }} of {{ summary.totalRows }} rows</span>
        <span v-for="metric in summary.metrics" :key="metric">{{ metric }}</span>
      </footer>
    </section>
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
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';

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
import SpreadsheetFileInfoPanel from './chrome/SpreadsheetFileInfoPanel.vue';
import { SpreadsheetFileInfoPresenter } from './chrome/SpreadsheetFileInfoPresenter';
import { SpreadsheetDatabaseSelectionPresenter } from './chrome/SpreadsheetDatabaseSelectionPresenter';
import { SpreadsheetSummaryPresenter } from './chrome/SpreadsheetSummaryPresenter';

import type { SpreadsheetDatabaseSelection, SpreadsheetEditorSnapshot } from './SpreadsheetEditorController';
import type { SpreadsheetSortDirection } from './SpreadsheetSortFilterController';
import type { BrowserTab } from '@pkg/composables/useBrowserTabs';
import type { SpreadsheetStylePatch } from '@pkg/shared/spreadsheet/SpreadsheetContracts';
import type { SpreadsheetChartType } from '@pkg/shared/spreadsheet/SpreadsheetChartModelBuilder';
import type { SheetDbPageGrant, SheetDbView } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { FilesVersion } from '../filesItemTypes';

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
const activeDock = ref<'sites' | 'info' | null>(null);
const headerMoreOpen = ref(false);
const functionsMenuOpen = ref(false);
const fileVersionLabel = ref('—');
let historyLookup = 0;
const chartTypes = [
  { value:'bar', label:'Bar' },
  { value:'line', label:'Line' },
  { value:'pie', label:'Pie' },
] as const;
const spreadsheetFunctions = [
  { name:'SUM', description:'Add values in a range' },
  { name:'AVERAGE', description:'Find the mean of a range' },
  { name:'COUNT', description:'Count numeric cells' },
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
  databaseActor:{ kind:'person', id:'local-person', name:'You' },
  databaseSelection:null,
});
let unregisterCloseGuard:(() => void) | undefined;
let resizeObserver:ResizeObserver | undefined;
let gridLayoutObserver:MutationObserver | undefined;
let gridMountObserver:MutationObserver | undefined;
let gridMeasureFrame:number | undefined;
let toastTimer:number | undefined;
const databaseProvider = new SheetDatabaseProvider(new WorkbookSheetDatabaseOpener());
const filesDataSource = new DesktopFilesDataSource();
const summaryPresenter = new SpreadsheetSummaryPresenter();
const fileInfoPresenter = new SpreadsheetFileInfoPresenter();
const selectionPresenter = new SpreadsheetDatabaseSelectionPresenter();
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
const ephemeralDatabaseView = ref<SheetDbView | null>(null);
const activeDatabaseView = computed(() => {
  void state.value.databaseRevision;
  const saved = controller.sheetDatabase?.schema().views.find(view => view.id === activeDatabaseViewId.value && view.sheetId === state.value.activeSheetId);
  if (saved) return saved;
  return ephemeralDatabaseView.value?.sheetId === state.value.activeSheetId ? ephemeralDatabaseView.value : undefined;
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
const parentFolderName = computed(() => breadcrumbPath.value.split('/').filter(Boolean).at(-1) ?? '');
const breadcrumbFileName = computed(() => state.value.fileName || fallbackName.value);
const fileDescription = computed(() => fileInfoPresenter.describeFile(breadcrumbFileName.value));
const sheetCountLabel = computed(() => fileInfoPresenter.sheetCountLabel(visibleSheets.value.length));
const actorName = computed(() => state.value.databaseActor.name || 'You');
const actorInitial = computed(() => actorName.value.trim().charAt(0).toLocaleUpperCase('en-US') || 'Y');
const databaseTableActive = computed(() => {
  void state.value.databaseRevision;
  return state.value.databaseAvailable && Boolean(controller.sheetDatabase?.isTable(state.value.activeSheetId));
});
const databaseGridViewActive = computed(() => databaseTableActive.value && (!activeDatabaseView.value || activeDatabaseView.value.kind === 'grid'));
const summary = computed(() => summaryPresenter.present(controller.sheetDatabase, state.value.activeSheetId, activeDatabaseView.value?.id));
const filePreview = computed(() => fileInfoPresenter.present(controller.sheetDatabase, state.value.activeSheetId));

function sheetRowCount(sheetId:string):number {
  const database = controller.sheetDatabase;
  return database?.isTable(sheetId) ? database.countRows(sheetId) : state.value.sheets.find(sheet => sheet.id === sheetId)?.rowCount ?? 0;
}

function captureDatabaseSelection(selection:SpreadsheetDatabaseSelection):void {
  const selectionWithLinkedLabel = selectionPresenter.presentAddress(controller.sheetDatabase, state.value.activeSheetId, selection.address) ?? selection;
  controller.setDatabaseSelection(selectionWithLinkedLabel);
}

function toggleDock(dock:'sites' | 'info'):void {
  activeDock.value = activeDock.value === dock ? null : dock;
  headerMoreOpen.value = false;
}

function closeDock():void {
  activeDock.value = null;
}

async function openFileSection(section:'versions' | 'share-review'):Promise<void> {
  try {
    await openWorkspaceTab({
      mode:'files',
      title:'File Manager',
      filesNavigation:{
        fileId:props.documentFile.fileId,
        path:props.documentFile.path,
        section,
        ...(props.documentFile.collectionId ? { collectionId:props.documentFile.collectionId } : {}),
        ...(state.value.save.versionId ? { versionId:state.value.save.versionId } : {}),
      },
    });
  }
  catch (error) {
    showToast(error instanceof Error ? error.message : 'Could not open the file view.');
  }
}

async function loadFileVersions():Promise<FilesVersion[]> {
  const versionId = state.value.save.versionId;
  const lookup = ++historyLookup;
  if (!versionId) {
    fileVersionLabel.value = '—';
    return [];
  }

  try {
    const versions = await filesDataSource.history(props.documentFile.fileId, versionId);
    if (lookup !== historyLookup || versionId !== state.value.save.versionId) return versions;
    const current = versions.find(version => version.id === versionId) ?? versions.find(version => version.current);
    fileVersionLabel.value = current?.versionNumber || String(versions.length || 1);
    return versions;
  }
  catch {
    if (lookup === historyLookup) fileVersionLabel.value = '—';
    return [];
  }
}

async function restorePreviousVersion():Promise<void> {
  const currentVersionId = state.value.save.versionId;
  if (!currentVersionId) return;
  const versions = await loadFileVersions();
  const previous = versions.find(version => !version.current && !version.deleted && version.id !== currentVersionId);
  if (!previous) {
    showToast('There is no earlier version to restore.');
    return;
  }

  try {
    await filesDataSource.restoreVersion(props.documentFile.fileId, previous.id, currentVersionId);
    showToast(`Restored version ${previous.versionNumber || previous.id.slice(-6)}.`);
  }
  catch (error) {
    showToast(error instanceof Error ? error.message : 'Could not restore that version.');
  }
}

async function openInDefaultApp():Promise<void> {
  try {
    const open = filesDataSource.openFileWithDefaultApp ?? filesDataSource.openFile;
    await open.call(filesDataSource, props.documentFile.fileId, state.value.save.versionId || undefined);
  }
  catch (error) {
    showToast(error instanceof Error ? error.message : 'Could not open this workbook in its default spreadsheet app.');
  }
}

async function downloadPlainCopy():Promise<void> {
  try {
    const plainCopy = controller.createPlainCopy();
    const download = document.createElement('a');
    download.href = URL.createObjectURL(new Blob([plainCopy.bytes], { type:plainCopy.mimeType }));
    download.download = plainCopy.fileName;
    download.click();
    const objectUrl = download.href;
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
    showToast('Downloaded a plain copy with only visible sheets.');
  }
  catch (error) {
    showToast(error instanceof Error ? error.message : 'Could not create the plain spreadsheet copy.');
  }
}

function sortDatabaseSelection():void {
  const selection = state.value.databaseSelection;
  const table = controller.sheetDatabase?.schema().tables.find(candidate => candidate.sheetId === state.value.activeSheetId);
  const column = table?.columns.find(candidate => candidate.name === selection?.columnName);
  const columnIndex = column?.lastKnownIndex;
  if (columnIndex === undefined) {
    showToast('Select a typed cell to choose a sort column.');
    return;
  }
  runSort('ascending', columnIndex);
}

function insertFunctionHint(name:string):void {
  functionsMenuOpen.value = false;
  showToast(`${name} is available in spreadsheet formulas.`);
}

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
  ephemeralDatabaseView.value = null;
  controller.setDatabaseSelection(null);
  closeDatabaseRow();
});

watch(() => state.value.save.versionId, () => { void loadFileVersions(); }, { immediate:true });

watch(() => state.value.save.versionId, (versionId, previousVersionId) => {
  if (versionId && versionId !== previousVersionId) committedRevision.value += 1;
}, { immediate:true });

watch(() => state.value.databaseRevision, () => {
  const viewId = activeDatabaseViewId.value;
  if (viewId && !controller.sheetDatabase?.schema().views.some(view => view.id === viewId && view.sheetId === state.value.activeSheetId)) {
    activeDatabaseViewId.value = '';
  }
  const ephemeralId = ephemeralDatabaseView.value?.id;
  if (ephemeralId && controller.sheetDatabase?.schema().views.some(view => view.id === ephemeralId && view.sheetId === state.value.activeSheetId)) {
    activeDatabaseViewId.value = ephemeralId;
    ephemeralDatabaseView.value = null;
  }
  const selection = controller.databaseSelection;
  if (selection && databaseGridViewActive.value) {
    controller.setDatabaseSelection(selectionPresenter.presentAddress(databaseForGridView.value, state.value.activeSheetId, selection.address));
  }
});

function selectDatabaseView(viewId:string):void {
  activeDatabaseViewId.value = viewId;
  if (viewId) ephemeralDatabaseView.value = null;
  controller.setDatabaseSelection(null);
  closeDatabaseRow();
}

function selectEphemeralDatabaseView(view:SheetDbView | null):void {
  ephemeralDatabaseView.value = view;
  if (view) activeDatabaseViewId.value = '';
  controller.setDatabaseSelection(null);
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

async function openDatabaseSheetRow(sheetId:string, rowId:string):Promise<void> {
  if (!controller.sheetDatabase?.getRow(sheetId, rowId)) return;
  if (state.value.activeSheetId !== sheetId) {
    controller.activateSheet(sheetId);
    await nextTick();
  }
  if (state.value.activeSheetId === sheetId) openDatabaseRow(sheetId, rowId);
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
  const selected = state.value.databaseSelection;
  if (databaseGridViewActive.value && selected) controller.applyStyleAtAddress(selected.address, style);
  else controller.applyStyle(style);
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
/* Approved slate palette (C-21): only in the Noir dark theme, and only inside this editor. */
:global(.theme-noir-dark .spreadsheet-editor-shell) {
  --nx-paper: #101729;
  --nx-surface: #101729;
  --nx-glass: rgba(32, 41, 58, 0.78);
  --nx-indicator-bg: #181f31;
  --body-bg: #101729;
  --bg-page: #101729;
  --bg-surface: #101729;
  --bg-surface-alt: #0d1425;
  --bg-chrome: #20293a;
  --bg-surface-hover: #181f31;
  --bg-elevated: #181f31;
  --bg-header: rgba(32, 41, 58, 0.94);
  --bg-input: #0d1425;
  --bg-editor-canvas: #101729;
  --bg-primary: #101729;
  --editor-bg: #101729;
  --header-bg: #20293a;
  --footer-bg: #101729;
}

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
  /* Do not create a stacking context: row cards and fixed popovers must escape above the grid chrome. */
  z-index:auto;
  inset:0;
  overflow:visible;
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

/* Epic C workbook chrome */
.spreadsheet-editor-toolbar{position:relative;z-index:200;min-height:50px;flex:none;gap:10px;border-bottom:1px solid var(--border-default);padding:6px 12px;background:var(--bg-chrome,var(--bg-surface))}
.spreadsheet-editor-back{gap:5px;color:var(--text-secondary)}
.spreadsheet-editor-breadcrumbs{flex:0 1 auto;gap:9px}
.spreadsheet-editor-file-name{flex:0 1 auto;font-size:13px}
.spreadsheet-file-type-chip{display:inline-flex;flex:none;align-items:center;gap:5px;border:1px solid var(--border-default);border-radius:999px;padding:4px 8px;color:var(--text-secondary);background:var(--bg-surface);font-size:10px;font-weight:500}
.spreadsheet-file-type-chip svg{width:13px;height:13px;fill:none;stroke:currentColor;stroke-width:1.2;stroke-linecap:round;stroke-linejoin:round}
.spreadsheet-header-spacer{flex:1 1 auto;min-width:8px}
.spreadsheet-save-status{display:flex;flex:none;max-width:none;align-items:center;gap:6px;overflow:visible;border:1px solid var(--border-default);border-radius:999px;padding:5px 8px;color:var(--text-secondary);background:var(--bg-surface);font-size:11px;text-overflow:clip}
.spreadsheet-save-status strong{color:var(--text-primary);font-weight:600}
.spreadsheet-save-indicator{width:7px;height:7px;flex:none;border-radius:50%;background:var(--status-success)}
.spreadsheet-save-indicator.is-saving{background:var(--status-warning)}
.spreadsheet-save-indicator.is-error,.spreadsheet-save-indicator.is-conflict{background:var(--status-error)}
.spreadsheet-version-long{color:var(--text-muted)}
.spreadsheet-restore-button{border:0;padding:0 0 0 4px;color:var(--accent-primary);background:transparent;font-size:11px;cursor:pointer}
.spreadsheet-restore-button:disabled{cursor:not-allowed;opacity:.5}
.spreadsheet-user-avatar{display:grid;width:24px;height:24px;flex:none;place-items:center;border:1px solid var(--border-default);border-radius:50%;color:var(--text-primary);background:var(--accent-primary);font-size:11px;font-weight:600}
.spreadsheet-header-actions{display:flex;flex:none;align-items:center;gap:4px}
.spreadsheet-header-action{display:grid;width:30px;height:30px;flex:none;place-items:center;border:1px solid transparent;border-radius:7px;color:var(--text-secondary);background:transparent;cursor:pointer}
.spreadsheet-header-action:hover,.spreadsheet-header-action.active{border-color:var(--border-default);color:var(--text-primary);background:var(--bg-surface)}
.spreadsheet-header-action svg{width:17px;height:17px;fill:none;stroke:currentColor;stroke-width:1.45;stroke-linecap:round;stroke-linejoin:round}
.spreadsheet-more-menu{position:absolute;z-index:150;top:calc(100% + 4px);right:10px;display:flex;width:216px;max-height:min(70vh,520px);flex-direction:column;overflow:auto;border:1px solid var(--border-default);border-radius:9px;padding:5px;background:var(--bg-surface);box-shadow:var(--shadow-md,0 8px 24px rgb(15 23 42 / 18%))}
.spreadsheet-more-menu button{border:0;border-radius:5px;padding:8px 9px;color:var(--text-primary);background:transparent;text-align:left;font-size:12px;cursor:pointer}
.spreadsheet-more-menu button:hover:not(:disabled){background:var(--bg-surface-hover)}
.spreadsheet-more-menu button:disabled{color:var(--text-muted);cursor:not-allowed}
.spreadsheet-more-divider{height:1px;margin:4px 3px;background:var(--border-default)}
.spreadsheet-editor-content{display:flex;min-height:0;flex:1 1 auto;flex-direction:column;overflow:hidden}
.spreadsheet-editor-workarea{position:relative;display:flex;min-width:0;min-height:0;flex:1 1 auto;overflow:hidden}
.spreadsheet-grid-workspace{position:relative;display:flex;min-width:0;min-height:0;flex:1 1 auto}
.spreadsheet-grid-frame{width:100%;height:100%;min-width:0}
.spreadsheet-database-format-toolbar{position:relative;z-index:22;display:flex;min-height:34px;flex:none;align-items:center;gap:2px;overflow:visible;border-bottom:1px solid var(--border-default);padding:3px 10px;background:var(--bg-surface);white-space:nowrap}
.spreadsheet-database-format-toolbar>button,.spreadsheet-functions-anchor>button{display:inline-flex;min-width:28px;height:27px;flex:none;align-items:center;justify-content:center;gap:5px;border:1px solid transparent;border-radius:5px;padding:3px 6px;color:var(--text-primary);background:transparent;font-size:11px;cursor:pointer}
.spreadsheet-database-format-toolbar>button:hover,.spreadsheet-functions-anchor>button:hover,.spreadsheet-database-format-toolbar>button[aria-pressed="true"]{border-color:var(--border-default);background:var(--bg-surface-hover)}
.spreadsheet-database-format-toolbar>button:disabled{cursor:not-allowed;opacity:.5}
.spreadsheet-database-color-control{position:relative;display:inline-flex;min-width:28px;height:27px;flex:none;align-items:center;justify-content:center;gap:4px;box-sizing:border-box;border:1px solid transparent;border-radius:5px;padding:3px 6px;color:var(--text-primary);cursor:pointer}
.spreadsheet-database-color-control:hover{border-color:var(--border-default);background:var(--bg-surface-hover)}
.spreadsheet-database-color-control:focus-within{outline:2px solid var(--accent-primary);outline-offset:1px}
.spreadsheet-database-color-control svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:1.45;stroke-linecap:round;stroke-linejoin:round}
.spreadsheet-database-color-glyph{font-size:15px;font-weight:600;line-height:1}
.spreadsheet-database-color-swatch{position:absolute;right:7px;bottom:3px;left:7px;height:2px;background:var(--spreadsheet-tool-color)}
.spreadsheet-database-color-input{position:absolute;inset:0;width:100%;height:100%;opacity:0;cursor:pointer}
.spreadsheet-database-format-toolbar svg,.spreadsheet-functions-anchor svg{width:15px;height:15px;fill:none;stroke:currentColor;stroke-width:1.45;stroke-linecap:round;stroke-linejoin:round}
.spreadsheet-tool-label{font-size:11px}
.spreadsheet-tool-separator{width:1px;height:18px;flex:none;margin:0 4px;background:var(--border-default)}
.spreadsheet-db-text-button{font-family:var(--font-mono);font-size:12px!important;font-weight:600}
.spreadsheet-db-format-select{position:relative;display:flex;align-items:center}
.spreadsheet-db-format-select select{max-width:102px;height:27px;appearance:none;border:1px solid var(--border-default);border-radius:5px;padding:3px 20px 3px 8px;color:var(--text-primary);background:var(--bg-surface);font-size:11px}
.spreadsheet-db-format-select>span:last-child{position:absolute;right:6px;color:var(--text-muted);font-size:10px;pointer-events:none}
.spreadsheet-functions-anchor{position:relative;flex:none}
.spreadsheet-functions-menu{position:absolute;z-index:40;top:calc(100% + 5px);right:0;display:flex;width:220px;flex-direction:column;border:1px solid var(--border-default);border-radius:8px;padding:6px;color:var(--text-primary);background:var(--bg-surface);box-shadow:var(--shadow-md,0 8px 24px rgb(15 23 42 / 18%))}
.spreadsheet-functions-menu strong{padding:6px 7px;font-size:11px}
.spreadsheet-functions-menu button{border:0;border-radius:5px;padding:7px;color:var(--text-primary);background:transparent;text-align:left;font-size:12px;cursor:pointer}
.spreadsheet-functions-menu button:hover{background:var(--bg-surface-hover)}
.spreadsheet-functions-menu small{display:block;margin-top:2px;color:var(--text-muted);font-size:10px}
.spreadsheet-database-formula-bar{z-index:21;display:flex;min-height:34px;flex:none;align-items:center;gap:10px;border-bottom:1px solid var(--border-default);padding:0 10px;background:var(--bg-surface);font-size:12px}
.spreadsheet-database-name-box{min-width:39px;border-right:1px solid var(--border-default);padding:0 10px 0 2px;color:var(--text-primary);font-family:var(--font-mono)}
.spreadsheet-database-fx{color:var(--text-muted);font-family:var(--font-display);font-style:italic}
.spreadsheet-database-formula-value{overflow:hidden;flex:1 1 auto;color:var(--text-primary);text-overflow:ellipsis;white-space:nowrap}
.spreadsheet-database-formula-hint{flex:none;max-width:40%;overflow:hidden;color:var(--text-muted);font-size:11px;text-overflow:ellipsis;white-space:nowrap}
.spreadsheet-right-dock{display:flex;width:390px;min-width:310px;max-width:44vw;flex:0 0 auto;border-left:1px solid var(--border-default);background:var(--bg-page)}
.spreadsheet-right-dock.is-sites{width:min(620px,48vw);min-width:420px}
.spreadsheet-dock-empty{align-self:flex-start;margin:0;padding:20px;color:var(--text-muted);font-size:12px}
.spreadsheet-sheet-picker{min-height:33px;border-top:1px solid var(--border-default);border-bottom:1px solid var(--border-default);padding:3px 9px;background:var(--bg-surface)}
.spreadsheet-sheet-tabs{gap:4px}
.spreadsheet-sheet-picker button{min-height:27px;border:1px solid transparent;border-radius:6px 6px 0 0;padding:4px 10px;color:var(--text-secondary);background:transparent;font-size:11px}
.spreadsheet-sheet-picker button.active{border-color:var(--border-default);border-bottom-color:var(--bg-surface);color:var(--text-primary);background:var(--bg-page)}
.spreadsheet-sheet-picker button span{margin-left:6px;color:var(--text-muted);font-family:var(--font-mono);font-size:10px}
.spreadsheet-sheet-picker button.spreadsheet-add-sheet{width:28px;padding:3px;font-size:17px}
.spreadsheet-database-summary{display:flex;min-height:28px;flex:none;align-items:center;gap:14px;overflow:auto;border-top:1px solid var(--border-default);padding:0 11px;color:var(--text-secondary);background:var(--bg-surface);font-size:10.5px;white-space:nowrap}
.spreadsheet-database-summary span:not(:first-child){color:var(--text-muted)}
.spreadsheet-database-summary span:first-child{font-variant-numeric:tabular-nums}
.spreadsheet-database-active .spreadsheet-grid :deep([data-u-comp="formula-bar"]),.spreadsheet-database-active .spreadsheet-grid :deep([data-u-comp="formulaBar"]),.spreadsheet-database-active .spreadsheet-grid :deep([class*="formula-bar"]),.spreadsheet-database-active .spreadsheet-grid :deep([class*="formulaBar"]){display:none!important}
.spreadsheet-database-active .spreadsheet-database-overlay{top:0}
/* Keep Univer's canvas (inline z-index 8) and header (20) inside their own layer in database mode, so the overlay, which no longer creates a stacking context, still paints and takes clicks above them. */
.spreadsheet-database-mode>.spreadsheet-grid{position:relative;z-index:0}
.spreadsheet-database-active :deep(.database-grid-panel){min-height:0}
.spreadsheet-database-active :deep(.database-table thead tr){counter-reset:spreadsheet-column}
.spreadsheet-database-active :deep(.database-table thead tr th:not(:first-child):not(.database-add-head)){counter-increment:spreadsheet-column}
.spreadsheet-database-active :deep(.database-table thead tr th:not(:first-child):not(.database-add-head)::before){display:block;margin-bottom:4px;color:var(--text-muted);content:counter(spreadsheet-column,upper-alpha);font-family:var(--font-mono);font-size:10px;font-weight:500}

@media (max-width:900px){.spreadsheet-right-dock{width:340px;min-width:300px}.spreadsheet-right-dock.is-sites{width:48vw;min-width:340px}.spreadsheet-version-long{display:none}}
@media (max-width:480px){
  .spreadsheet-editor-toolbar{min-height:46px;gap:6px;padding:5px 8px}
  .spreadsheet-editor-back{width:25px;padding:4px 2px;font-size:0}
  .spreadsheet-editor-back span{width:20px;height:20px}
  .spreadsheet-editor-breadcrumbs{flex:1 1 0;gap:5px}
  .spreadsheet-editor-file-name{flex:1 1 auto;font-size:12px}
  .spreadsheet-file-type-chip,.spreadsheet-header-spacer,.spreadsheet-user-avatar{display:none}
  .spreadsheet-save-status{gap:4px;border:0;padding:0;background:transparent;font-size:10px}
  .spreadsheet-version-long,.spreadsheet-restore-button{display:none}
  .spreadsheet-header-actions{gap:0}
  .spreadsheet-header-action{width:28px;height:28px}
  .spreadsheet-header-action:not(.spreadsheet-more-button){display:none}
  .spreadsheet-more-menu{right:5px}
  .spreadsheet-database-format-toolbar,.spreadsheet-database-formula-bar{display:none}
  .spreadsheet-editor-content,.spreadsheet-editor-workarea,.spreadsheet-grid-workspace{min-height:0}
  .spreadsheet-right-dock,.spreadsheet-right-dock.is-sites{position:absolute;z-index:180;top:0;right:0;bottom:0;left:0;width:auto;min-width:0;max-width:none;border-left:0;box-shadow:var(--shadow-lg,0 12px 35px rgb(15 23 42 / 18%))}
  .spreadsheet-sheet-picker{min-height:32px;padding:2px 6px}
  .spreadsheet-sheet-tabs{gap:2px}
  .spreadsheet-sheet-picker button{padding:4px 7px;font-size:10px}
  .spreadsheet-sheet-picker button span{margin-left:4px;font-size:9px}
  .spreadsheet-database-summary{min-height:25px;gap:10px;padding:0 7px;font-size:9.5px}
  .spreadsheet-database-summary span:nth-child(n+3){display:none}
  :deep(.sheet-view-bar){min-height:40px;flex-direction:row;align-items:center;gap:3px;overflow:hidden;padding:3px 5px}
  :deep(.sheet-view-tabs){min-width:0;flex:1 1 auto;gap:2px;overflow:auto;scrollbar-width:none}
  :deep(.sheet-view-tabs button){padding:5px 6px;font-size:10px}
  :deep(.sheet-view-actions){flex:none;gap:0}
  :deep(.sheet-view-actions button:not(:first-child)){display:none}
  :deep(.sheet-view-actions button:first-child){padding:5px 6px;font-size:10px}
  :deep(.database-grid-toolbar){min-height:33px;flex-direction:row;align-items:center;gap:5px;padding:4px 7px}
  :deep(.database-grid-heading){gap:5px;font-size:10px}
  :deep(.database-grid-actions){width:auto;margin-left:auto}
  :deep(.database-grid-actions button){min-height:25px;flex:none;padding:4px 6px;font-size:10px}
  :deep(.sheet-board-toolbar){min-height:28px;gap:6px;padding:3px 8px}
  :deep(.sheet-board-toolbar label){gap:4px;font-size:10px}
  :deep(.sheet-board-toolbar select){max-width:125px;padding:4px 6px;font-size:10px}
  :deep(.database-dialog-backdrop){top:46px;z-index:160}
  :deep(.database-card-backdrop){top:46px;z-index:150}
  :deep(.database-row-card){top:46px;bottom:0}
}
</style>
