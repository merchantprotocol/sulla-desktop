// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SpreadsheetFileGateway, type SpreadsheetFileRef, type SpreadsheetFileSaveResult } from './io/SpreadsheetFileGateway';
import { SpreadsheetSaveScheduler, type SpreadsheetSaveSnapshot } from './io/SpreadsheetSaveScheduler';
import { SpreadsheetSaveSchedulerFactory } from './io/SpreadsheetSaveSchedulerFactory';
import { SpreadsheetCodecRegistry } from './SpreadsheetCodecRegistry';
import { SpreadsheetUniverSessionFactory } from './SpreadsheetUniverSessionFactory';
import { SpreadsheetLiveRefreshController, type SpreadsheetRemoteUpdate } from './SpreadsheetLiveRefreshController';
import type {
  SpreadsheetFilterHistorySnapshot,
  SpreadsheetFilterValue,
  SpreadsheetSortDirection,
  SpreadsheetSortFilterSnapshot,
} from './SpreadsheetSortFilterController';
import { SheetDatabaseActorProvider } from './database/SheetDatabaseActorProvider';
import { SheetDatabaseProvider } from './database/SheetDatabaseProvider';

import type { SpreadsheetDocument, SpreadsheetEdit, SpreadsheetStylePatch, SheetSummary } from '@pkg/shared/spreadsheet/SpreadsheetContracts';
import { SHEET_DB_ACTIVITY_SHEET, SHEET_DB_LINK_COMPANION_PREFIX, SHEET_DB_ROW_ID_HEADER, SHEET_DB_SCHEMA_SHEET } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import type { SheetDatabase, SheetDbActor, SheetDbOperation } from '@pkg/shared/spreadsheet/database/SheetDatabaseContracts';
import { SpreadsheetChartModelBuilder, type SpreadsheetChartType, type SpreadsheetChartViewModel } from '@pkg/shared/spreadsheet/SpreadsheetChartModelBuilder';
import type { WorkspaceDocumentFile } from '@pkg/shared/workspaceTabRequest';

export interface SpreadsheetEditorSnapshot {
  loading:boolean;
  fileName:string;
  sheets:readonly SheetSummary[];
  charts:readonly SpreadsheetChartViewModel[];
  activeSheetId:string;
  save:SpreadsheetSaveSnapshot;
  sortFilter:SpreadsheetSortFilterSnapshot;
  error:string;
  notice:string;
  remoteUpdate:SpreadsheetRemoteUpdate | null;
  remoteUpdateResolving:boolean;
  databaseAvailable:boolean;
  databaseModeActive:boolean;
  databaseRevision:number;
  databaseActor:SheetDbActor;
  databaseSelection:SpreadsheetDatabaseSelection | null;
  canUndo:boolean;
  canRedo:boolean;
}

/** The typed cell currently selected by the database grid. */
export interface SpreadsheetDatabaseSelection {
  address:string;
  value:string;
  columnName:string;
  typeHint:string;
  rowId?:string;
  columnId?:string;
  rowIndex?:number;
  colIndex?:number;
  readOnly?:boolean;
  rawFormula?:string;
}

export interface SpreadsheetPlainCopy {
  fileName:string;
  mimeType:string;
  bytes:Uint8Array;
}

interface SpreadsheetDocumentEditHistoryEntry {
  kind:'document';
  beforeEditCount:number;
  afterEditCount:number;
  edits:readonly SpreadsheetEdit[];
}

interface SpreadsheetFilterHistoryEntry {
  kind:'filter';
  beforeEditCount:number;
  afterEditCount:number;
  before:SpreadsheetFilterHistorySnapshot;
  after:SpreadsheetFilterHistorySnapshot;
}

type SpreadsheetHistoryEntry = SpreadsheetDocumentEditHistoryEntry | SpreadsheetFilterHistoryEntry;

/** Orchestrates the version-pinned Files read, document-backed grid edits, and scheduler saves. */
export class SpreadsheetEditorController {
  private document:SpreadsheetDocument | undefined;
  private scheduler:SpreadsheetSaveScheduler | undefined;
  private saveSubscription:(() => void) | undefined;
  private grid:ReturnType<SpreadsheetUniverSessionFactory['create']> | undefined;
  private gridContainer:HTMLElement | undefined;
  private database:SheetDatabase | undefined;
  private readonly plainModeSheets = new Set<string>();
  private databaseActor:SheetDbActor = { kind:'person', id:'local-person', name:'You' };
  private readonly liveRefresh:SpreadsheetLiveRefreshController;
  private readonly undoHistory:SpreadsheetHistoryEntry[] = [];
  private readonly redoHistory:SpreadsheetHistoryEntry[] = [];
  private reloadInProgress = false;
  private unsavedSaveFailure = false;
  private rollbackFailed = false;
  private lastSavedEditCount = 0;
  private pendingDatabaseOperations:Array<{ generation:number; operation:SheetDbOperation }> = [];
  private readonly pendingNonDatabaseSaveGenerations = new Set<number>();
  private databaseReplayAttempts = 0;
  private disposed = false;
  private darkMode = false;
  private stateValue:SpreadsheetEditorSnapshot = {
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
    databaseModeActive:false,
    databaseRevision:0,
    databaseActor:{ kind:'person', id:'local-person', name:'You' },
    databaseSelection:null,
    canUndo:false,
    canRedo:false,
  };

  constructor(
    private readonly documentFile:WorkspaceDocumentFile,
    private readonly gateway:SpreadsheetFileGateway,
    private readonly codecs:SpreadsheetCodecRegistry,
    private readonly gridFactory:SpreadsheetUniverSessionFactory,
    private readonly saveSchedulerFactory:SpreadsheetSaveSchedulerFactory,
    private readonly onSnapshot:(snapshot:SpreadsheetEditorSnapshot) => void,
    private readonly databaseProvider:SheetDatabaseProvider = new SheetDatabaseProvider(),
    private readonly databaseActorProvider:SheetDatabaseActorProvider = new SheetDatabaseActorProvider(async () => ({ kind:'person', id:'local-person', name:'You' })),
  ) {
    this.liveRefresh = new SpreadsheetLiveRefreshController(this.gateway, {
      currentVersionId:() => this.scheduler?.snapshot.versionId ?? '',
      hasUnsavedEdits:() => this.hasUnsavedLocalEdits(),
      reloadLatest:(versionId, discardLocalEdits) => this.reloadLatestFromFiles(versionId, discardLocalEdits),
      // A successful automatic refresh is intentionally silent. Publishing a transient
      // "refreshed" banner after the save scheduler is replaced makes the conflict UI
      // bounce back into view while the grid is being recreated.
      setRemoteUpdate:update => this.publish({ remoteUpdate:update?.refreshed ? null : update }),
      setNotice:notice => this.publish({ notice }),
      fileLocationChanged:(path, collectionId) => {
        this.documentFile.path = path;
        this.documentFile.collectionId = collectionId;
        this.publish({ fileName:path.split('/').at(-1) || this.stateValue.fileName });
      },
    });
  }

  get snapshot():SpreadsheetEditorSnapshot {
    return this.stateValue;
  }

  async open(container:HTMLElement):Promise<void> {
    if (this.disposed) return;
    this.publish({ loading:true, error:'', notice:'' });

    try {
      const fileRef = this.fileReference();
      const file = await this.gateway.read(fileRef);

      if (this.disposed) return;
      if (file.path) this.documentFile.path = file.path;
      if (file.collectionId) this.documentFile.collectionId = file.collectionId;
      const codec = this.codecs.forFileName(file.name || fileRef.path);
      const opened = codec.open(file.bytes, file.name || fileRef.path);

      if (!opened.ok) throw new Error(opened.refusal.message);
      this.document = opened.document;
      this.database = this.databaseProvider.open(this.document);
      this.plainModeSheets.clear();
      this.databaseActor = await this.databaseActorProvider.current();
      this.unsavedSaveFailure = false;
      this.rollbackFailed = false;
      this.lastSavedEditCount = 0;
      this.pendingDatabaseOperations = [];
      this.pendingNonDatabaseSaveGenerations.clear();
      this.undoHistory.length = 0;
      this.redoHistory.length = 0;
      this.scheduler = this.saveSchedulerFactory.create(this.gateway, fileRef, file.version, (conflict, description) => this.replayDatabaseConflict(conflict, description));
      this.saveSubscription = this.scheduler.subscribe(save => this.onSaveSnapshot(save));
      const firstSheet = this.document.sheets.find(sheet => !sheet.hidden && !sheet.name.startsWith('_sulla_')) ?? this.document.sheets.find(sheet => !sheet.hidden) ?? this.document.sheets[0];

      this.publish({
        loading:false,
        fileName:file.name,
        sheets:this.document.sheets,
        charts:this.chartViews(),
        activeSheetId:firstSheet?.id ?? '',
        error:'',
        databaseAvailable:Boolean(this.database),
        databaseModeActive:this.isDatabaseModeActive(firstSheet?.id ?? ''),
        databaseRevision:this.stateValue.databaseRevision + 1,
        databaseActor:this.databaseActor,
      });
      this.gridContainer = container;
      this.grid = this.gridFactory.create(
        container,
        this.document,
        file.name,
        edits => this.applyGridEdits(edits),
        message => this.publish({ error:message }),
        activeSheetId => this.refreshGrid(activeSheetId),
      );
      this.grid.setDarkMode(this.darkMode);
      this.publish({ sortFilter:this.grid.filterSnapshot() });
      this.liveRefresh.connect(fileRef);
    }
    catch (error) {
      this.releaseResources();
      this.publish({ loading:false, error:this.errorMessage(error) });
    }
  }

  setFileLocation(path:string, fileName?:string):void {
    this.documentFile.path = path;
    this.publish({ fileName:fileName ?? (path.split('/').at(-1) || this.stateValue.fileName) });
  }

  activateSheet(sheetId:string):void {
    if (!this.document || !this.grid) return;
    const sheet = this.document.sheets.find(candidate => candidate.id === sheetId);

    if (!sheet || sheet.hidden || sheet.name.startsWith('_sulla_') || !this.grid.activateSheet(sheetId)) return;
    this.publish({ activeSheetId:sheetId, sortFilter:this.grid.filterSnapshot() });
  }

  refreshSortFilter():void {
    if (!this.grid || this.disposed) return;

    this.publish({ sortFilter:this.grid.filterSnapshot() });
  }

  sortColumn(direction:SpreadsheetSortDirection, column?:number):boolean {
    if (!this.grid || this.disposed) return false;
    const sorted = this.grid.sortColumn(direction, column);

    if (sorted) this.publish({ sortFilter:this.grid.filterSnapshot() });
    return sorted;
  }

  toggleFilter(enabled:boolean):boolean {
    return this.changeFilter(() => this.grid?.toggleFilter(enabled) ?? false);
  }

  filterValues(column:number):readonly SpreadsheetFilterValue[] {
    return this.grid?.filterValues(column) ?? [];
  }

  filterSelection(column:number):readonly string[] {
    return this.grid?.filterSelection(column) ?? [];
  }

  isNumericColumn(column:number):boolean {
    return this.grid?.isNumericColumn(column) ?? false;
  }

  computedNumberAt(sheetId:string, row:number, col:number):number | undefined {
    return this.grid?.computedNumberAt(sheetId, row, col);
  }

  applyFilter(column:number, values:readonly string[]):boolean {
    return this.changeFilter(() => this.grid?.applyFilter(column, values) ?? false);
  }

  clearFilter(column:number):boolean {
    return this.changeFilter(() => this.grid?.clearFilter(column) ?? false);
  }

  get sheetDatabase():SheetDatabase | undefined {
    return this.database;
  }

  get sheetDatabaseActor():SheetDbActor {
    return this.databaseActor;
  }

  get databaseSelection():SpreadsheetDatabaseSelection | null {
    return this.stateValue.databaseSelection;
  }

  readSelectedCellStyle():SpreadsheetStylePatch | undefined {
    const document = this.document;
    const viewport = this.grid?.captureViewport();
    const selection = viewport?.selection;
    if (!document || !viewport || !selection) return undefined;
    return document.readCell(viewport.activeSheetId, { row:selection.startRow, col:selection.startColumn }).style;
  }

  isDatabaseModeActive(sheetId:string):boolean {
    return Boolean(sheetId && this.database?.isTable(sheetId) && !this.plainModeSheets.has(sheetId));
  }

  setDatabaseMode(enabled:boolean, sheetId = this.stateValue.activeSheetId):boolean {
    if (!sheetId || !this.document || !this.database || this.disposed) return false;
    const isTable = this.database.isTable(sheetId);

    if (!enabled) {
      if (!isTable) return true;
      this.plainModeSheets.add(sheetId);
      this.publish({ databaseModeActive:false });
      return true;
    }

    if (isTable) {
      this.plainModeSheets.delete(sheetId);
      this.publish({ databaseModeActive:this.isDatabaseModeActive(sheetId) });
      return true;
    }

    const wasPlain = this.plainModeSheets.delete(sheetId);
    const applied = this.applyDatabaseOperations([{ op:'make-table', sheetId }]);
    if (!applied && wasPlain) this.plainModeSheets.add(sheetId);
    if (applied) this.publish({ databaseModeActive:this.isDatabaseModeActive(sheetId) });
    return applied;
  }

  setDatabaseSelection(selection:SpreadsheetDatabaseSelection | null):void {
    if (this.disposed) return;
    if (selection && !selection.address.trim()) return;
    this.publish({ databaseSelection:selection ? { ...selection } : null });
  }

  createPlainCopy():SpreadsheetPlainCopy {
    const source = this.document;
    if (!source) throw new Error('The spreadsheet is not open yet.');

    const saved = source.save();
    if (!saved.ok) throw new Error('Could not prepare the current spreadsheet edits for a plain copy.');

    const sourceName = this.stateValue.fileName || this.documentFile.path;
    const fileName = sourceName.split(/[\\/]/).at(-1) || sourceName;
    const opened = this.codecs.forFileName(fileName).open(saved.bytes, fileName);
    if (!opened.ok) throw new Error(opened.refusal.message);

    const copy = opened.document;
    const userSheets = copy.sheets.filter(sheet => !sheet.hidden && !this.isPlainCopyMetadataSheet(sheet.name));
    if (userSheets.length === 0) throw new Error('This spreadsheet has no visible user sheets to include in a plain copy.');

    const userSheetIds = new Set(userSheets.map(sheet => sheet.id));
    const edits:SpreadsheetEdit[] = copy.sheets
      .filter(sheet => !userSheetIds.has(sheet.id))
      .map(sheet => ({ op:'delete-sheet', sheetId:sheet.id }));
    const tables = this.database?.schema().tables ?? [];

    for (const sheet of userSheets) {
      if (sheet.colCount < 1 || sheet.rowCount < 1) continue;
      const table = tables.find(candidate => candidate.sheetId === sheet.id);
      const headerRow = Math.min(table?.headerRow ?? 0, sheet.rowCount - 1);
      const headers = copy.readRange(sheet.id, {
        start:{ row:headerRow, col:0 },
        end:{ row:headerRow, col:sheet.colCount - 1 },
      })[0] ?? [];
      const internalColumns = headers.flatMap((cell, index) => {
        if (cell.value.kind !== 'text') return [];
        const header = cell.value.text.trim();
        return header === SHEET_DB_ROW_ID_HEADER || header.startsWith(SHEET_DB_LINK_COMPANION_PREFIX) ? [index] : [];
      });

      for (const columnIndex of internalColumns.reverse()) edits.push({ op:'delete-cols', sheetId:sheet.id, index:columnIndex, count:1 });
    }

    const blocked = copy.apply(edits);
    if (blocked.length) throw new Error(`Could not remove hidden database metadata from the plain copy: ${blocked.map(item => item.reason).join('; ')}`);

    const plain = copy.save();
    if (!plain.ok) throw new Error('Could not encode the plain spreadsheet copy.');
    return { fileName, mimeType:this.plainCopyMimeType(copy.format), bytes:plain.bytes };
  }

  applyDatabaseOperations(operations:readonly SheetDbOperation[]):boolean {
    if (!this.database || !this.document || !this.scheduler || this.disposed || this.reloadInProgress) return false;
    if (this.rollbackFailed) {
      this.publish({ error:'The previous edit could not be rolled back safely. Reload this spreadsheet before editing again.' });
      return false;
    }

    const beforeEditCount = this.document.editCount;
    let results:ReturnType<SheetDatabase['apply']>;
    try {
      results = this.database.apply(operations, this.databaseActor);
    }
    catch (error) {
      this.publish({ error:this.errorMessage(error) });
      return false;
    }
    const failure = results.find(result => !result.ok);
    if (failure && !failure.ok) {
      this.publish({ error:failure.reason });
      return false;
    }

    let saved:ReturnType<SpreadsheetDocument['save']>;
    try {
      saved = this.document.save();
    }
    catch (error) {
      return this.rollbackUnsavedEdits(error);
    }
    if (!saved.ok) return this.rollbackUnsavedEdits(saved.blocked.map(issue => issue.reason).join(' ') || 'The database edit cannot be saved safely.');
    if (saved.unchanged && this.lastSavedEditCount === 0) {
      this.document.revertTo?.(beforeEditCount);
      this.database = this.databaseProvider.open(this.document);
      this.publish({ databaseAvailable:Boolean(this.database), databaseRevision:this.stateValue.databaseRevision + 1 });
      return true;
    }

    try {
      const generation = this.scheduler.schedule(saved.bytes, 'Edited spreadsheet database');
      this.pendingDatabaseOperations.push(...operations.map(operation => ({ generation, operation })));
      this.unsavedSaveFailure = false;
      this.rollbackFailed = false;
      this.database = this.databaseProvider.open(this.document);
      this.recordEditHistory(beforeEditCount);
      this.lastSavedEditCount = this.document.editCount;
      this.publish({
        save:this.scheduler.snapshot,
        error:'',
        notice:'',
        sheets:this.document.sheets,
        databaseAvailable:Boolean(this.database),
        databaseRevision:this.stateValue.databaseRevision + 1,
      });
      this.refreshGrid(this.stateValue.activeSheetId);
      return true;
    }
    catch (error) {
      return this.rollbackUnsavedEdits(error);
    }
  }

  setDatabaseCellFormula(sheetId:string, row:number, col:number, rawFormula:string):boolean {
    const formula = rawFormula.trim().replace(/^=/, '').trim();
    const table = this.database?.schema().tables.find(candidate => candidate.sheetId === sheetId);
    const column = table?.columns.find(candidate => candidate.lastKnownIndex === col) ?? table?.columns[col];
    if (!formula || !Number.isInteger(row) || row < 0 || !Number.isInteger(col) || col < 0 || !table || !column || column.readOnly || column.type === 'link' || column.type === 'rollup' || row <= table.headerRow || !this.database?.listRows(sheetId).some(candidate => candidate.rowIndex === row) || !this.isDatabaseModeActive(sheetId)) return false;
    return this.applyGridEdits([{ op:'set-cell', sheetId, address:{ row, col }, input:`=${formula}` }], true);
  }

  private async replayDatabaseConflict(
    conflict:{ currentVersion:string | null },
    description:string,
  ):Promise<SpreadsheetFileSaveResult | undefined> {
    const scheduler = this.scheduler;
    if (!scheduler) return { conflict };
    const savedGeneration = scheduler.snapshot.savedGeneration ?? 0;
    const pendingOperations = this.pendingDatabaseOperations.filter(item => item.generation > savedGeneration);
    if (!pendingOperations.length) return { conflict };
    if ([...this.pendingNonDatabaseSaveGenerations].some(generation => generation > (scheduler.snapshot.savedGeneration ?? 0))) return { conflict };
    if (this.databaseReplayAttempts >= 3) {
      this.databaseReplayAttempts = 0;
      this.publish({ error:'The workbook kept changing while the typed edit was being replayed. Your edit remains unsaved; review the latest version and try again.' });
      return { conflict };
    }
    this.databaseReplayAttempts++;
    this.reloadInProgress = true;
    try {
      const file = await this.gateway.read(this.fileReference());
      if (this.disposed) return { conflict };
      const codec = this.codecs.forFileName(file.name || this.documentFile.path);
      const opened = codec.open(file.bytes, file.name || this.documentFile.path);
      if (!opened.ok) throw new Error(opened.refusal.message);
      const database = this.databaseProvider.open(opened.document);
      if (!database) throw new Error('The latest workbook no longer contains a typed database table.');
      const results = database.apply(pendingOperations.map(item => item.operation), this.databaseActor);
      const failure = results.find(result => !result.ok);
      if (failure && !failure.ok) {
        this.publish({ error:`The latest workbook could not accept the pending typed edit: ${ failure.reason }` });
        return { conflict:{ currentVersion:file.version } };
      }
      const saved = opened.document.save();
      if (!saved.ok) throw new Error(saved.blocked.map(issue => issue.reason).join(' ') || 'The replayed database edit cannot be saved safely.');

      if (file.path) this.documentFile.path = file.path;
      if (file.collectionId) this.documentFile.collectionId = file.collectionId;
      this.document = opened.document;
      this.database = database;
      this.publish({
        fileName:file.name,
        sheets:opened.document.sheets,
        databaseAvailable:true,
        databaseRevision:this.stateValue.databaseRevision + 1,
        error:'',
      });
      if (!this.refreshGrid(this.stateValue.activeSheetId)) throw new Error(this.stateValue.error || 'The replayed workbook could not be displayed.');
      const replayed = await scheduler.rebase(file.version, saved.bytes, description || 'Reapplied typed database edit');
      if (replayed && 'version' in replayed) {
        this.databaseReplayAttempts = 0;
      }
      return replayed;
    }
    catch (error) {
      this.publish({ error:this.errorMessage(error) });
      return { conflict };
    }
    finally {
      this.reloadInProgress = false;
    }
  }

  undo():boolean {
    return this.replayEditHistory('undo');
  }

  redo():boolean {
    return this.replayEditHistory('redo');
  }

  hasUncommittedEdit():boolean {
    return this.grid?.hasUncommittedEdit() ?? false;
  }

  setDarkMode(isDark:boolean):void {
    if (this.disposed) return;
    this.darkMode = isDark;
    this.grid?.setDarkMode(isDark);
  }

  clearSelectedCells():boolean {
    return this.grid?.clearSelectedCells() ?? false;
  }

  applyStyle(style:SpreadsheetStylePatch):boolean {
    if (!this.grid || this.disposed) return false;

    return this.grid.applyStyle(style);
  }

  applyStyleAtAddress(address:string, style:SpreadsheetStylePatch):boolean {
    if (!this.grid || this.disposed) return false;
    const coordinates = this.parseCellAddress(address);
    if (!coordinates) return false;

    return this.grid.applyStyle(style, coordinates);
  }

  applyDatabaseCellStyle(sheetId:string, row:number, col:number, style:SpreadsheetStylePatch):boolean {
    if (!this.database?.isTable(sheetId) || !this.document || this.disposed) return false;
    const range = { start:{ row, col }, end:{ row, col } };
    const viewport = this.grid?.captureViewport();
    if (!this.applyGridEdits([{ op:'set-style', sheetId, range, style }])) return false;
    // Recreating the hidden Univer session mirrors the same document-backed style edit.
    if (this.refreshGrid(this.stateValue.activeSheetId) && viewport) this.currentGrid()?.restoreViewport(viewport, this.stateValue.activeSheetId);
    return true;
  }

  applyColumnWidth(width:number):boolean {
    if (!this.grid || this.disposed) return false;

    return this.grid.applyColumnWidth(width);
  }

  applyFreeze(rows:number, cols:number):boolean {
    if (!this.grid || this.disposed) return false;

    return this.grid.applyFreeze(rows, cols);
  }

  mergeSelection():boolean {
    return this.grid?.mergeSelection() ?? false;
  }

  unmergeSelection():boolean {
    return this.grid?.unmergeSelection() ?? false;
  }

  createChart(type:SpreadsheetChartType, title:string):boolean {
    if (!this.grid || this.disposed) return false;

    return this.grid.createChart(type, title);
  }

  insertRows():boolean {
    if (!this.grid || this.disposed) return false;

    return this.grid.insertRows();
  }

  deleteRows():boolean {
    if (!this.grid || this.disposed) return false;

    return this.grid.deleteRows();
  }

  insertColumns():boolean {
    if (!this.grid || this.disposed) return false;

    return this.grid.insertColumns();
  }

  deleteColumns():boolean {
    if (!this.grid || this.disposed) return false;

    return this.grid.deleteColumns();
  }

  addSheet():boolean {
    if (!this.document || this.disposed) return false;
    const currentIndex = this.document.sheets.findIndex(sheet => sheet.id === this.stateValue.activeSheetId);
    const index = currentIndex < 0 ? this.document.sheets.length : currentIndex + 1;
    const name = this.nextSheetName();

    return this.applyStructureEdit({ op:'add-sheet', name, index }, undefined, index);
  }

  renameSheet(sheetId:string, name:string):boolean {
    if (!this.document || this.disposed) return false;
    const activeSheetId = this.stateValue.activeSheetId;

    return this.applyStructureEdit({ op:'rename-sheet', sheetId, name }, activeSheetId);
  }

  deleteSheet(sheetId:string):boolean {
    if (!this.document || this.disposed) return false;
    const sheetPosition = this.document.sheets.findIndex(sheet => sheet.id === sheetId);
    const deletedIndex = this.document.sheets.slice(0, sheetPosition).filter(sheet => !sheet.hidden).length;
    const activeSheetId = this.stateValue.activeSheetId;
    const activeWillBeDeleted = activeSheetId === sheetId;

    return this.applyStructureEdit(
      { op:'delete-sheet', sheetId },
      activeWillBeDeleted ? undefined : activeSheetId,
      deletedIndex,
    );
  }

  moveSheet(sheetId:string, index:number):boolean {
    if (!this.document || this.disposed) return false;
    const activeSheetId = this.stateValue.activeSheetId;

    return this.applyStructureEdit({ op:'move-sheet', sheetId, index }, activeSheetId);
  }

  async saveNow():Promise<boolean> {
    if (!this.scheduler || this.disposed) return true;
    if (this.reloadInProgress) return false;
    if (!this.unsavedSaveFailure) this.publish({ error:'' });

    try {
      const result = await this.scheduler.flush();

      if (result && 'conflict' in result) {
        this.publish({ notice:'This spreadsheet changed in Files. Your local edits are held here; saving will keep refusing the stale version.' });
      }
      else if (result) this.publish({ notice:'Spreadsheet changes saved to Files.' });
      return !this.unsavedSaveFailure && this.scheduler.snapshot.status === 'saved';
    }
    catch (error) {
      const message = this.errorMessage(error);

      this.publish({ save:this.scheduler.snapshot, error:message });
      return false;
    }
  }

  dispose():void {
    if (this.disposed) return;
    this.disposed = true;
    this.releaseResources();
  }

  async flushAndDispose():Promise<void> {
    if (await this.saveNow()) this.dispose();
  }

  /** Keep mine: explicitly save this tab's workbook as the newest Files version over the remote one. */
  async keepMine():Promise<void> {
    const remoteVersionId = this.stateValue.remoteUpdate?.versionId;

    if (!remoteVersionId || !this.document || !this.scheduler || this.disposed || this.reloadInProgress || this.stateValue.remoteUpdateResolving) return;
    this.publish({ remoteUpdateResolving:true });
    try {
      await this.scheduler.flush();
      const local = this.document.save();

      if (!local.ok) throw new Error('Your edits could not be packaged for saving.');
      // A save on the stale base surfaces the conflict; the rebase then writes these bytes on the newer version.
      if (this.scheduler.snapshot.status !== 'conflict') {
        this.scheduleNonDatabaseSave(this.scheduler, local.bytes, 'Kept local spreadsheet edits');
        await this.scheduler.flush();
      }
      const result = this.scheduler.snapshot.status === 'conflict'
        ? await this.scheduler.rebase(
          this.scheduler.snapshot.conflict?.currentVersion ?? remoteVersionId,
          local.bytes,
          'Kept local spreadsheet edits over Sulla update',
        )
        : undefined;

      if (result && 'conflict' in result || this.scheduler.snapshot.status !== 'saved') {
        this.liveRefresh.keepMine();
        return;
      }
      this.liveRefresh.keptMineSaved();
      this.publish({ notice:'Your version was saved. Sulla’s version is still in this file’s history.' });
    }
    catch (error) {
      this.liveRefresh.keepMine();
      this.publish({ error:this.errorMessage(error) });
    }
    finally {
      this.publish({ remoteUpdateResolving:false });
    }
  }

  async reloadRemote():Promise<void> {
    if (this.disposed || this.reloadInProgress || this.stateValue.remoteUpdateResolving) return;
    this.publish({ remoteUpdateResolving:true });
    try {
      await this.liveRefresh.reloadRemote();
    }
    finally {
      this.publish({ remoteUpdateResolving:false });
    }
  }

  dismissRemoteUpdate():void {
    this.liveRefresh.dismiss();
  }

  dismissError():void {
    this.publish({ error:'' });
  }

  private applyGridEdits(edits:readonly SpreadsheetEdit[], allowDatabaseFormula = false):boolean {
    if (!this.document || !this.scheduler || this.disposed || this.reloadInProgress) return false;
    if (this.rollbackFailed) {
      this.publish({ error:'The previous edit could not be rolled back safely. Reload this spreadsheet before editing again.' });
      return false;
    }
    if (edits.some(edit => this.isTypedCellEdit(edit) && this.isDatabaseModeActive(edit.sheetId) && !(allowDatabaseFormula && edit.op === 'set-cell'))) {
      this.publish({ error:'Typed records must be edited in the database grid so their values and activity are saved together.' });
      return false;
    }
    if (edits.some(edit => this.isTypedCellEdit(edit) && this.isDatabaseMetadataCell(edit))) {
      this.publish({ error:'Internal database ID and link columns cannot be edited in plain spreadsheet mode.' });
      return false;
    }

    const touchedTableSheetIds = new Set(edits.flatMap(edit => edit.sheetId && this.database?.isTable(edit.sheetId) ? [edit.sheetId] : []));

    const beforeEditCount = this.document.editCount;

    let blocked:ReturnType<SpreadsheetDocument['apply']>;

    try {
      blocked = this.document.apply(edits);
    }
    catch (error) {
      return this.rollbackUnsavedEdits(error);
    }

    if (blocked.length) {
      this.publish({ error:blocked.map(issue => issue.reason).join(' ') });
      return false;
    }

    this.publish({ charts:this.chartViews(), sheets:this.document.sheets, sortFilter:this.grid?.filterSnapshot() ?? this.stateValue.sortFilter });

    let saved:ReturnType<SpreadsheetDocument['save']>;

    try {
      saved = this.document.save();
    }
    catch (error) {
      return this.rollbackUnsavedEdits(error);
    }

    if (!saved.ok) {
      return this.rollbackUnsavedEdits(saved.blocked.map(issue => issue.reason).join(' ') || 'The spreadsheet cannot be saved safely.');
    }
    // `unchanged` means the bytes match the file as opened. That is only a no-op while nothing has
    // been saved since open; after a save, typing a cell back to its original value must still save.
    if (saved.unchanged && this.lastSavedEditCount === 0) {
      this.document.revertTo?.(beforeEditCount);
      if (touchedTableSheetIds.size) {
        this.database = this.databaseProvider.open(this.document);
        this.publish({ databaseAvailable:Boolean(this.database), databaseRevision:this.stateValue.databaseRevision + 1 });
      }
      return true;
    }

    try {
      const label = edits.some(edit => edit.op === 'add-chart') ? 'Inserted spreadsheet chart'
        : edits.some(edit => this.isStructureEdit(edit)) ? 'Changed spreadsheet structure' : 'Edited spreadsheet cells';

      this.scheduleNonDatabaseSave(this.scheduler, saved.bytes, label);
      this.unsavedSaveFailure = false;
      this.rollbackFailed = false;
      if (touchedTableSheetIds.size) this.database = this.databaseProvider.open(this.document);
      this.recordEditHistory(beforeEditCount);
      this.lastSavedEditCount = this.document.editCount;
      this.publish({
        save:this.scheduler.snapshot,
        error:'',
        notice:'',
        ...(touchedTableSheetIds.size ? { databaseAvailable:Boolean(this.database), databaseRevision:this.stateValue.databaseRevision + 1 } : {}),
      });
      return true;
    }
    catch (error) {
      return this.rollbackUnsavedEdits(error);
    }
  }

  private changeFilter(action:() => boolean):boolean {
    const grid = this.grid;

    if (!grid || this.disposed) return false;
    const before = grid.filterHistorySnapshot();
    const changed = action();

    if (!changed) return false;
    const after = grid.filterHistorySnapshot();

    if (JSON.stringify(before) !== JSON.stringify(after)) this.recordFilterHistory(before, after);
    this.publish({ sortFilter:grid.filterSnapshot() });
    return true;
  }

  private recordFilterHistory(before:SpreadsheetFilterHistorySnapshot, after:SpreadsheetFilterHistorySnapshot):void {
    const editCount = this.document?.editCount;

    if (editCount === undefined) return;
    this.undoHistory.push({ kind:'filter', beforeEditCount:editCount, afterEditCount:editCount, before, after });
    this.redoHistory.length = 0;
  }

  private recordEditHistory(beforeEditCount:number):void {
    const document = this.document;

    if (!document) return;
    const afterEditCount = document.editCount;

    if (afterEditCount <= beforeEditCount) return;
    this.undoHistory.push({
      kind:'document',
      beforeEditCount,
      afterEditCount,
      edits:document.edits.slice(beforeEditCount),
    });
    this.redoHistory.length = 0;
  }

  private replayEditHistory(direction:'undo' | 'redo'):boolean {
    const document = this.document;
    const scheduler = this.scheduler;
    const source = direction === 'undo' ? this.undoHistory : this.redoHistory;
    const entry = source.at(-1);

    if (!document || !scheduler || !entry || this.disposed || this.reloadInProgress) return false;
    const previousEditCount = document.editCount;
    const expectedEditCount = direction === 'undo' ? entry.afterEditCount : entry.beforeEditCount;

    if (previousEditCount !== expectedEditCount) {
      this.publish({ error:'Spreadsheet undo history no longer matches the current edit log. Reload the spreadsheet before continuing.' });
      return false;
    }
    // Typed operations are already reflected by the document edit log. Discard their
    // conflict-replay queue before moving the history cursor so an undone edit cannot
    // be applied again on a later save conflict.
    this.pendingDatabaseOperations = [];
    if (entry.kind === 'filter') return this.replayFilterHistory(direction, source, entry);
    if (!document.revertTo) return false;
    const viewport = this.grid?.captureViewport();

    try {
      if (direction === 'undo') document.revertTo(entry.beforeEditCount);
      else {
        const blocked = document.apply(entry.edits);

        if (blocked.length) throw new Error(blocked.map(issue => issue.reason).join(' '));
      }
      const saved = document.save();

      if (!saved.ok) throw new Error(saved.blocked.map(issue => issue.reason).join(' ') || 'The spreadsheet could not be saved safely.');
      this.database = this.databaseProvider.open(document);
      // `unchanged` compares with the document's original bytes, not the latest Files version.
      // Undoing an edit that was already saved can recreate those original bytes, which still
      // need to replace the newer saved version on disk.
      this.scheduleNonDatabaseSave(scheduler, saved.bytes, direction === 'undo' ? 'Undid spreadsheet edit' : 'Redid spreadsheet edit');
    }
    catch (error) {
      try {
        if (direction === 'undo') {
          const blocked = document.apply(entry.edits);

          if (blocked.length) throw new Error(blocked.map(issue => issue.reason).join(' '));
        } else document.revertTo(previousEditCount);
      }
      catch (rollbackError) {
        this.rollbackFailed = true;
        this.publish({ error:`Undo/redo failed and the edit log could not be restored safely: ${ this.errorMessage(rollbackError) }. Reload the spreadsheet before editing again.` });
        return false;
      }
      this.database = this.databaseProvider.open(document);
      this.publish({ error:this.errorMessage(error) });
      return false;
    }

    source.pop();
    if (direction === 'undo') this.redoHistory.push(entry);
    else this.undoHistory.push({ kind:'document', beforeEditCount:previousEditCount, afterEditCount:document.editCount, edits:entry.edits });
    this.lastSavedEditCount = document.editCount;
    this.unsavedSaveFailure = false;
    this.rollbackFailed = false;
    const activeSheetId = this.usableSheetId(this.stateValue.activeSheetId);

    this.publish({
      charts:this.chartViews(),
      sheets:document.sheets,
      activeSheetId,
      error:'',
      notice:'',
      databaseAvailable:Boolean(this.database),
      databaseRevision:this.stateValue.databaseRevision + 1,
    });
    if (!this.refreshGrid(activeSheetId)) return false;
    if (viewport) this.currentGrid()?.restoreViewport(viewport, activeSheetId);
    return true;
  }

  private replayFilterHistory(
    direction:'undo' | 'redo',
    source:SpreadsheetHistoryEntry[],
    entry:SpreadsheetFilterHistoryEntry,
  ):boolean {
    const grid = this.grid;

    if (!grid) return false;
    const target = direction === 'undo' ? entry.before : entry.after;
    const rollback = direction === 'undo' ? entry.after : entry.before;
    const viewport = grid.captureViewport();

    try {
      if (!grid.restoreFilterHistory(target)) throw new Error('The filter history could not be restored.');
    }
    catch (error) {
      try {
        if (!grid.restoreFilterHistory(rollback)) throw new Error('The prior filter state could not be restored.');
      }
      catch (rollbackError) {
        this.publish({ error:`Filter undo/redo failed and the prior filter state could not be restored: ${ this.errorMessage(rollbackError) }.` });
        return false;
      }
      this.publish({ error:this.errorMessage(error) });
      return false;
    }

    source.pop();
    if (direction === 'undo') this.redoHistory.push(entry);
    else this.undoHistory.push(entry);
    const activeSheetId = this.usableSheetId(this.stateValue.activeSheetId);

    this.publish({ activeSheetId, sortFilter:grid.filterSnapshot(), error:'', notice:'' });
    grid.restoreViewport(viewport, activeSheetId);
    return true;
  }

  private onSaveSnapshot(save:SpreadsheetSaveSnapshot):void {
    this.liveRefresh.onSaveSnapshot(save);
    const savedGeneration = save.savedGeneration ?? 0;
    const pendingDatabaseCount = this.pendingDatabaseOperations.length;
    this.pendingDatabaseOperations = this.pendingDatabaseOperations.filter(item => item.generation > savedGeneration);
    for (const generation of this.pendingNonDatabaseSaveGenerations) {
      if (generation <= savedGeneration) this.pendingNonDatabaseSaveGenerations.delete(generation);
    }
    if (this.pendingDatabaseOperations.length < pendingDatabaseCount || save.status === 'saved') this.databaseReplayAttempts = 0;
    if (!this.unsavedSaveFailure) {
      this.publish({ save });
      return;
    }

    this.publish({
      save:{ ...save, status:'error', label:'Not saved', error:this.stateValue.save.error ?? 'The spreadsheet edit was not saved.' },
    });
  }

  private rollbackUnsavedEdits(error:unknown):false {
    const message = this.errorMessage(error);
    const document = this.document;

    if (!document?.revertTo) {
      return this.markSaveFailure(`${ message } The spreadsheet codec cannot roll back this edit safely; reload before trying again.`, true);
    }

    try {
      document.revertTo(this.lastSavedEditCount);
      this.pendingDatabaseOperations = [];
      this.database = this.databaseProvider.open(document);
      this.rollbackFailed = false;
      this.markSaveFailure(message);
      const activeSheetId = this.usableSheetId(this.stateValue.activeSheetId);

      this.publish({
        charts:this.chartViews(),
        sheets:document.sheets,
        activeSheetId,
        databaseAvailable:Boolean(this.database),
        databaseRevision:this.stateValue.databaseRevision + 1,
      });
      this.refreshGrid(activeSheetId);
    }
    catch (rollbackError) {
      return this.markSaveFailure(
        `${ message } The edit could not be rolled back safely: ${ this.errorMessage(rollbackError) }. Reload this spreadsheet before editing again.`,
        true,
      );
    }

    return false;
  }

  private scheduleNonDatabaseSave(scheduler:SpreadsheetSaveScheduler, bytes:Uint8Array, description:string):void {
    this.pendingNonDatabaseSaveGenerations.add(scheduler.schedule(bytes, description));
  }

  private markSaveFailure(message:string, rollbackFailed = false):false {
    this.unsavedSaveFailure = true;
    this.rollbackFailed = rollbackFailed;
    this.publish({
      save:{ ...this.stateValue.save, status:'error', label:'Not saved', error:message },
      error:message,
      notice:'',
    });
    return false;
  }

  private fileReference():SpreadsheetFileRef {
    if (!this.documentFile.collectionId) throw new Error('This spreadsheet is missing its Files collection ID.');
    return { fileId:this.documentFile.fileId, collectionId:this.documentFile.collectionId, path:this.documentFile.path };
  }

  private publish(patch:Partial<SpreadsheetEditorSnapshot>):void {
    if (this.disposed) return;
    const next = { ...this.stateValue, ...patch };
    this.stateValue = {
      ...next,
      canUndo:this.undoHistory.length > 0,
      canRedo:this.redoHistory.length > 0,
      databaseModeActive:this.isDatabaseModeActive(next.activeSheetId),
    };
    this.onSnapshot(this.stateValue);
  }

  private releaseResources():void {
    this.liveRefresh.close();
    this.saveSubscription?.();
    this.saveSubscription = undefined;
    this.scheduler?.dispose();
    this.scheduler = undefined;
    this.grid?.dispose();
    this.grid = undefined;
    this.database = undefined;
    this.plainModeSheets.clear();
    this.publish({ databaseAvailable:false });
    this.gridContainer = undefined;
  }

  private applyStructureEdit(edit:SpreadsheetEdit, preferredActiveSheetId?:string, preferredIndex?:number):boolean {
    if (!this.document || !this.scheduler || this.disposed) return false;
    if (!this.applyGridEdits([edit])) return false;
    const activeSheetId = edit.op === 'add-sheet'
      ? this.usableSheetId(this.document.sheets[edit.index]?.id)
      : this.usableSheetId(preferredActiveSheetId, preferredIndex);

    this.publish({ activeSheetId, sheets:this.document.sheets });
    this.refreshGrid(activeSheetId);
    return true;
  }

  private refreshGrid(activeSheetId:string):boolean {
    if (!this.document || !this.gridContainer || this.disposed) return false;
    const filterHistory = this.grid?.filterHistorySnapshots() ?? [];

    this.grid?.dispose();
    try {
      this.grid = this.gridFactory.create(
        this.gridContainer,
        this.document,
        this.stateValue.fileName,
        edits => this.applyGridEdits(edits),
        message => this.publish({ error:message }),
        sheetId => this.refreshGrid(sheetId),
      );
      this.grid.setDarkMode(this.darkMode);
      const active = this.document.sheets.find(sheet => sheet.id === activeSheetId && !sheet.hidden && !sheet.name.startsWith('_sulla_'))
        ?? this.document.sheets.find(sheet => !sheet.hidden && !sheet.name.startsWith('_sulla_'))
        ?? this.document.sheets.find(sheet => !sheet.hidden)
        ?? this.document.sheets[0];

      if (active) this.grid.activateSheet(active.id);
      this.grid.restoreFilterHistorySnapshots(filterHistory);
      this.publish({
        sheets:this.document.sheets,
        charts:this.chartViews(),
        activeSheetId:active?.id ?? '',
        sortFilter:this.grid.filterSnapshot(),
      });
      return true;
    }
    catch (error) {
      this.grid = undefined;
      this.publish({ error:`The spreadsheet structure changed, but the grid could not be refreshed: ${ this.errorMessage(error) }` });
      return false;
    }
  }

  private async reloadLatestFromFiles(_versionId:string, discardLocalEdits:boolean):Promise<boolean> {
    if (!this.document || !this.scheduler || !this.grid || this.disposed || this.reloadInProgress) return false;
    if (!discardLocalEdits && this.hasUnsavedLocalEdits()) return false;
    const startingVersion = this.scheduler.snapshot.versionId;
    const previousDocument = this.document;
    const previousDatabase = this.database;
    const previousScheduler = this.scheduler;
    const previousFileName = this.stateValue.fileName;
    const previousActiveSheetId = this.stateValue.activeSheetId;
    const previousActiveIndex = this.document.sheets.filter(sheet => !sheet.hidden).findIndex(sheet => sheet.id === previousActiveSheetId);
    const previousViewport = this.grid.captureViewport();
    const previousHadLocalEdits = this.hasUnsavedLocalEdits();
    const previousSaveFailure = this.unsavedSaveFailure;
    const previousRollbackFailure = this.rollbackFailed;
    const previousSavedEditCount = this.lastSavedEditCount;
    const previousUndoHistory = [...this.undoHistory];
    const previousRedoHistory = [...this.redoHistory];
    let replaced = false;

    this.reloadInProgress = true;
    this.publish({ loading:true, error:'', notice:'' });
    try {
      const file = await this.gateway.read(this.fileReference());

      if (this.disposed) return false;
      if (!discardLocalEdits && (this.hasUnsavedLocalEdits() || this.scheduler?.snapshot.versionId !== startingVersion)) {
        this.publish({ loading:false });
        return false;
      }
      const codec = this.codecs.forFileName(file.name || this.documentFile.path);
      const opened = codec.open(file.bytes, file.name || this.documentFile.path);

      if (!opened.ok) throw new Error(opened.refusal.message);
      if (file.version === startingVersion && !discardLocalEdits) {
        this.publish({ loading:false });
        return true;
      }

      replaced = true;
      this.pendingDatabaseOperations = [];
      this.pendingNonDatabaseSaveGenerations.clear();
      this.saveSubscription?.();
      this.saveSubscription = undefined;
      previousScheduler.dispose();
      this.grid?.dispose();
      this.grid = undefined;
      this.document = opened.document;
      this.database = this.databaseProvider.open(this.document);
      this.undoHistory.length = 0;
      this.redoHistory.length = 0;
      this.scheduler = this.saveSchedulerFactory.create(this.gateway, this.fileReference(), file.version, (conflict, description) => this.replayDatabaseConflict(conflict, description));
      this.saveSubscription = this.scheduler.subscribe(save => this.onSaveSnapshot(save));
      this.unsavedSaveFailure = false;
      this.rollbackFailed = false;
      this.lastSavedEditCount = 0;
      const activeSheetId = this.usableSheetId(previousActiveSheetId, previousActiveIndex);

      this.publish({
        loading:false,
        fileName:file.name,
        sheets:this.document.sheets,
        charts:this.chartViews(),
        activeSheetId,
        error:'',
        notice:'',
        databaseAvailable:Boolean(this.database),
        databaseRevision:this.stateValue.databaseRevision + 1,
      });
      if (!this.refreshGrid(activeSheetId)) throw new Error(this.stateValue.error || 'The refreshed workbook could not be displayed.');
      this.currentGrid()?.restoreViewport(previousViewport, activeSheetId);
      return true;
    }
    catch (error) {
      if (replaced) {
        this.saveSubscription?.();
        this.scheduler?.dispose();
        this.grid?.dispose();
        this.document = previousDocument;
        this.database = previousDatabase;
        this.scheduler = this.saveSchedulerFactory.create(this.gateway, this.fileReference(), previousScheduler.snapshot.versionId, (conflict, description) => this.replayDatabaseConflict(conflict, description));
        this.saveSubscription = this.scheduler.subscribe(save => this.onSaveSnapshot(save));
        this.unsavedSaveFailure = previousSaveFailure;
        this.rollbackFailed = previousRollbackFailure;
        this.lastSavedEditCount = previousSavedEditCount;
        this.undoHistory.splice(0, this.undoHistory.length, ...previousUndoHistory);
        this.redoHistory.splice(0, this.redoHistory.length, ...previousRedoHistory);
        this.grid = undefined;
        if (previousHadLocalEdits) {
          const recovered = previousDocument.save();
          if (recovered.ok && !recovered.unchanged) this.scheduleNonDatabaseSave(this.scheduler, recovered.bytes, 'Preserved local edits after refresh failure');
        }
        const previousActive = this.usableSheetId(previousActiveSheetId, previousActiveIndex);
        this.publish({ fileName:previousFileName, sheets:previousDocument.sheets, charts:this.chartViews(), activeSheetId:previousActive, databaseAvailable:Boolean(previousDatabase), databaseRevision:this.stateValue.databaseRevision + 1 });
        if (this.refreshGrid(previousActive)) this.currentGrid()?.restoreViewport(previousViewport, previousActive);
      }
      this.publish({ loading:false, error:this.errorMessage(error) });
      return false;
    }
    finally {
      this.reloadInProgress = false;
    }
  }

  /** Reads the grid through a call so TypeScript does not keep the `undefined` narrowing from before refreshGrid() re-created it. */
  private currentGrid():ReturnType<SpreadsheetUniverSessionFactory['create']> | undefined {
    return this.grid;
  }

  private hasUnsavedLocalEdits():boolean {
    return Boolean(this.grid?.hasUncommittedEdit() || this.scheduler && (this.scheduler.snapshot.status !== 'saved' || this.unsavedSaveFailure));
  }

  private usableSheetId(sheetId?:string, preferredIndex?:number):string {
    if (!this.document) return '';
    const visible = this.document.sheets.filter(sheet => !sheet.hidden && !sheet.name.startsWith('_sulla_'));
    const preferred = visible.find(sheet => sheet.id === sheetId);

    if (preferred) return preferred.id;
    const nearby = preferredIndex === undefined ? undefined : visible[Math.min(Math.max(preferredIndex, 0), visible.length - 1)];

    return nearby?.id ?? visible[0]?.id ?? this.document.sheets[0]?.id ?? '';
  }

  private nextSheetName():string {
    const existing = new Set(this.document?.sheets.map(sheet => sheet.name.toLocaleLowerCase('en-US')) ?? []);
    let number = 1;
    let name = `Sheet${ number }`;

    while (existing.has(name.toLocaleLowerCase('en-US'))) name = `Sheet${ ++number }`;
    return name;
  }

  private isPlainCopyMetadataSheet(name:string):boolean {
    const normalized = name.trim().toLocaleLowerCase('en-US');
    return normalized === SHEET_DB_SCHEMA_SHEET || normalized === SHEET_DB_ACTIVITY_SHEET || normalized.startsWith('_sulla_');
  }

  private plainCopyMimeType(format:SpreadsheetDocument['format']):string {
    if (format === 'csv') return 'text/csv;charset=utf-8';
    if (format === 'xlsm') return 'application/vnd.ms-excel.sheet.macroEnabled.12';
    return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  }

  private isSheetStructureEdit(edit:SpreadsheetEdit):boolean {
    return edit.op === 'add-sheet' || edit.op === 'delete-sheet' || edit.op === 'rename-sheet' || edit.op === 'move-sheet';
  }

  private isGridStructureEdit(edit:SpreadsheetEdit):boolean {
    return edit.op === 'insert-rows' || edit.op === 'delete-rows' || edit.op === 'insert-cols' || edit.op === 'delete-cols';
  }

  private isTypedCellEdit(edit:SpreadsheetEdit):edit is Extract<SpreadsheetEdit, { op:'set-cell' | 'set-cell-value' | 'set-cell-result' }> {
    return edit.op === 'set-cell' || edit.op === 'set-cell-value' || edit.op === 'set-cell-result';
  }

  private isDatabaseMetadataCell(edit:SpreadsheetEdit):boolean {
    if (!this.isTypedCellEdit(edit) || !this.document || !this.database?.isTable(edit.sheetId)) return false;
    const table = this.database.schema().tables.find(candidate => candidate.sheetId === edit.sheetId);
    if (!table) return false;

    try {
      const header = this.document.readCell(edit.sheetId, { row:table.headerRow ?? 0, col:edit.address.col }).value;
      if (header.kind !== 'text') return false;
      const name = header.text.trim();
      return name === SHEET_DB_ROW_ID_HEADER || name.startsWith(SHEET_DB_LINK_COMPANION_PREFIX);
    }
    catch {
      return true;
    }
  }

  private isStructureEdit(edit:SpreadsheetEdit):boolean {
    return this.isSheetStructureEdit(edit) || this.isGridStructureEdit(edit);
  }

  private errorMessage(error:unknown):string {
    return error instanceof Error ? error.message : String(error);
  }

  private parseCellAddress(address:string):{ row:number; col:number } | undefined {
    const match = /^([A-Z]+)([1-9]\d*)$/i.exec(address.trim());
    if (!match) return undefined;
    let col = 0;
    for (const character of match[1].toLocaleUpperCase('en-US')) col = col * 26 + character.charCodeAt(0) - 64;
    return { row:Number(match[2]) - 1, col:col - 1 };
  }

  private chartViews():readonly SpreadsheetChartViewModel[] {
    if (!this.document) return [];

    try {
      return new SpreadsheetChartModelBuilder(this.document).viewModels(this.document.charts ?? []);
    }
    catch (error) {
      this.publish({ error:this.errorMessage(error) });
      return [];
    }
  }
}
