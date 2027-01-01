// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SpreadsheetFileGateway, type SpreadsheetFileRef } from './io/SpreadsheetFileGateway';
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

import type { SpreadsheetDocument, SpreadsheetEdit, SpreadsheetStylePatch, SheetSummary } from '@pkg/shared/spreadsheet/SpreadsheetContracts';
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
  private readonly liveRefresh:SpreadsheetLiveRefreshController;
  private readonly undoHistory:SpreadsheetHistoryEntry[] = [];
  private readonly redoHistory:SpreadsheetHistoryEntry[] = [];
  private reloadInProgress = false;
  private unsavedSaveFailure = false;
  private rollbackFailed = false;
  private lastSavedEditCount = 0;
  private disposed = false;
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
  };

  constructor(
    private readonly documentFile:WorkspaceDocumentFile,
    private readonly gateway:SpreadsheetFileGateway,
    private readonly codecs:SpreadsheetCodecRegistry,
    private readonly gridFactory:SpreadsheetUniverSessionFactory,
    private readonly saveSchedulerFactory:SpreadsheetSaveSchedulerFactory,
    private readonly onSnapshot:(snapshot:SpreadsheetEditorSnapshot) => void,
  ) {
    this.liveRefresh = new SpreadsheetLiveRefreshController(this.gateway, {
      currentVersionId:() => this.scheduler?.snapshot.versionId ?? '',
      hasUnsavedEdits:() => this.hasUnsavedLocalEdits(),
      reloadLatest:(versionId, discardLocalEdits) => this.reloadLatestFromFiles(versionId, discardLocalEdits),
      setRemoteUpdate:update => this.publish({ remoteUpdate:update }),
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
      this.unsavedSaveFailure = false;
      this.rollbackFailed = false;
      this.lastSavedEditCount = 0;
      this.undoHistory.length = 0;
      this.redoHistory.length = 0;
      this.scheduler = this.saveSchedulerFactory.create(this.gateway, fileRef, file.version);
      this.saveSubscription = this.scheduler.subscribe(save => this.onSaveSnapshot(save));
      const firstSheet = this.document.sheets.find(sheet => !sheet.hidden) ?? this.document.sheets[0];

      this.publish({
        loading:false,
        fileName:file.name,
        sheets:this.document.sheets,
        charts:this.chartViews(),
        activeSheetId:firstSheet?.id ?? '',
        error:'',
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
      this.publish({ sortFilter:this.grid.filterSnapshot() });
      this.liveRefresh.connect(fileRef);
    }
    catch (error) {
      this.releaseResources();
      this.publish({ loading:false, error:this.errorMessage(error) });
    }
  }

  activateSheet(sheetId:string):void {
    if (!this.document || !this.grid) return;
    const sheet = this.document.sheets.find(candidate => candidate.id === sheetId);

    if (!sheet || sheet.hidden || !this.grid.activateSheet(sheetId)) return;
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

  applyFilter(column:number, values:readonly string[]):boolean {
    return this.changeFilter(() => this.grid?.applyFilter(column, values) ?? false);
  }

  clearFilter(column:number):boolean {
    return this.changeFilter(() => this.grid?.clearFilter(column) ?? false);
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

  clearSelectedCells():boolean {
    return this.grid?.clearSelectedCells() ?? false;
  }

  applyStyle(style:SpreadsheetStylePatch):boolean {
    if (!this.grid || this.disposed) return false;

    return this.grid.applyStyle(style);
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

    if (!remoteVersionId || !this.document || !this.scheduler || this.disposed || this.reloadInProgress) return;
    try {
      await this.scheduler.flush();
      const local = this.document.save();

      if (!local.ok) throw new Error('Your edits could not be packaged for saving.');
      // A save on the stale base surfaces the conflict; the rebase then writes these bytes on the newer version.
      if (this.scheduler.snapshot.status !== 'conflict') {
        this.scheduler.schedule(local.bytes, 'Kept local spreadsheet edits');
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
  }

  async reloadRemote():Promise<void> {
    await this.liveRefresh.reloadRemote();
  }

  dismissRemoteUpdate():void {
    this.liveRefresh.dismiss();
  }

  private applyGridEdits(edits:readonly SpreadsheetEdit[]):boolean {
    if (!this.document || !this.scheduler || this.disposed || this.reloadInProgress) return false;
    if (this.rollbackFailed) {
      this.publish({ error:'The previous edit could not be rolled back safely. Reload this spreadsheet before editing again.' });
      return false;
    }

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
      return true;
    }

    try {
      const label = edits.some(edit => edit.op === 'add-chart') ? 'Inserted spreadsheet chart'
        : edits.some(edit => this.isStructureEdit(edit)) ? 'Changed spreadsheet structure' : 'Edited spreadsheet cells';

      this.scheduler.schedule(saved.bytes, label);
      this.unsavedSaveFailure = false;
      this.rollbackFailed = false;
      this.recordEditHistory(beforeEditCount);
      this.lastSavedEditCount = this.document.editCount;
      this.publish({ save:this.scheduler.snapshot, error:'', notice:'' });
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
      // `unchanged` compares with the document's original bytes, not the latest Files version.
      // Undoing an edit that was already saved can recreate those original bytes, which still
      // need to replace the newer saved version on disk.
      scheduler.schedule(saved.bytes, direction === 'undo' ? 'Undid spreadsheet edit' : 'Redid spreadsheet edit');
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

    this.publish({ charts:this.chartViews(), sheets:document.sheets, activeSheetId, error:'', notice:'' });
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
      this.rollbackFailed = false;
      this.markSaveFailure(message);
      const activeSheetId = this.usableSheetId(this.stateValue.activeSheetId);

      this.publish({ charts:this.chartViews(), sheets:document.sheets, activeSheetId });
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
    this.stateValue = { ...this.stateValue, ...patch };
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
      const active = this.document.sheets.find(sheet => sheet.id === activeSheetId && !sheet.hidden)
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
      this.saveSubscription?.();
      this.saveSubscription = undefined;
      previousScheduler.dispose();
      this.grid?.dispose();
      this.grid = undefined;
      this.document = opened.document;
      this.undoHistory.length = 0;
      this.redoHistory.length = 0;
      this.scheduler = this.saveSchedulerFactory.create(this.gateway, this.fileReference(), file.version);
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
        this.scheduler = this.saveSchedulerFactory.create(this.gateway, this.fileReference(), previousScheduler.snapshot.versionId);
        this.saveSubscription = this.scheduler.subscribe(save => this.onSaveSnapshot(save));
        this.unsavedSaveFailure = previousSaveFailure;
        this.rollbackFailed = previousRollbackFailure;
        this.lastSavedEditCount = previousSavedEditCount;
        this.undoHistory.splice(0, this.undoHistory.length, ...previousUndoHistory);
        this.redoHistory.splice(0, this.redoHistory.length, ...previousRedoHistory);
        this.grid = undefined;
        if (previousHadLocalEdits) {
          const recovered = previousDocument.save();
          if (recovered.ok && !recovered.unchanged) this.scheduler.schedule(recovered.bytes, 'Preserved local edits after refresh failure');
        }
        const previousActive = this.usableSheetId(previousActiveSheetId, previousActiveIndex);
        this.publish({ fileName:previousFileName, sheets:previousDocument.sheets, charts:this.chartViews(), activeSheetId:previousActive });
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
    const visible = this.document.sheets.filter(sheet => !sheet.hidden);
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

  private isSheetStructureEdit(edit:SpreadsheetEdit):boolean {
    return edit.op === 'add-sheet' || edit.op === 'delete-sheet' || edit.op === 'rename-sheet' || edit.op === 'move-sheet';
  }

  private isGridStructureEdit(edit:SpreadsheetEdit):boolean {
    return edit.op === 'insert-rows' || edit.op === 'delete-rows' || edit.op === 'insert-cols' || edit.op === 'delete-cols';
  }

  private isStructureEdit(edit:SpreadsheetEdit):boolean {
    return this.isSheetStructureEdit(edit) || this.isGridStructureEdit(edit);
  }

  private errorMessage(error:unknown):string {
    return error instanceof Error ? error.message : String(error);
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
