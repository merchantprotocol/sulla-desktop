// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SpreadsheetFileGateway, type SpreadsheetFileChange, type SpreadsheetFileRef, type SpreadsheetFileWatchHandle } from './io/SpreadsheetFileGateway';
import { SpreadsheetSaveScheduler, type SpreadsheetSaveSnapshot } from './io/SpreadsheetSaveScheduler';
import { SpreadsheetSaveSchedulerFactory } from './io/SpreadsheetSaveSchedulerFactory';
import { SpreadsheetCodecRegistry } from './SpreadsheetCodecRegistry';
import { SpreadsheetUniverSessionFactory } from './SpreadsheetUniverSessionFactory';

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
  error:string;
  notice:string;
}

/** Orchestrates the version-pinned Files read, document-backed grid edits, and scheduler saves. */
export class SpreadsheetEditorController {
  private document:SpreadsheetDocument | undefined;
  private scheduler:SpreadsheetSaveScheduler | undefined;
  private saveSubscription:(() => void) | undefined;
  private watch:SpreadsheetFileWatchHandle | undefined;
  private grid:ReturnType<SpreadsheetUniverSessionFactory['create']> | undefined;
  private gridContainer:HTMLElement | undefined;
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
    error:'',
    notice:'',
  };

  constructor(
    private readonly documentFile:WorkspaceDocumentFile,
    private readonly gateway:SpreadsheetFileGateway,
    private readonly codecs:SpreadsheetCodecRegistry,
    private readonly gridFactory:SpreadsheetUniverSessionFactory,
    private readonly saveSchedulerFactory:SpreadsheetSaveSchedulerFactory,
    private readonly onSnapshot:(snapshot:SpreadsheetEditorSnapshot) => void,
  ) {}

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
      const codec = this.codecs.forFileName(file.name || fileRef.path);
      const opened = codec.open(file.bytes, file.name || fileRef.path);

      if (!opened.ok) throw new Error(opened.refusal.message);
      this.document = opened.document;
      this.unsavedSaveFailure = false;
      this.rollbackFailed = false;
      this.lastSavedEditCount = 0;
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
      this.attachWatch();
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
    this.publish({ activeSheetId:sheetId });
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
    if (!this.unsavedSaveFailure) this.publish({ error:'' });

    try {
      const result = await this.scheduler.flush();

      if (result && 'conflict' in result) {
        this.publish({ notice:'This spreadsheet changed in Files. Your edits are held locally; reload the current version before saving again.' });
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

  private applyGridEdits(edits:readonly SpreadsheetEdit[]):boolean {
    if (!this.document || !this.scheduler || this.disposed) return false;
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

    this.publish({ charts:this.chartViews(), sheets:this.document.sheets });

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
    if (saved.unchanged) return true;

    const appliedEditCount = this.document.editCount - beforeEditCount;

    try {
      const label = edits.some(edit => edit.op === 'add-chart') ? 'Inserted spreadsheet chart'
        : edits.some(edit => this.isStructureEdit(edit)) ? 'Changed spreadsheet structure' : 'Edited spreadsheet cells';

      this.scheduler.schedule(saved.bytes, label);
      this.unsavedSaveFailure = false;
      this.rollbackFailed = false;
      this.lastSavedEditCount += appliedEditCount;
      this.publish({ save:this.scheduler.snapshot, error:'', notice:'' });
      return true;
    }
    catch (error) {
      return this.rollbackUnsavedEdits(error);
    }
  }

  private onSaveSnapshot(save:SpreadsheetSaveSnapshot):void {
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

  private attachWatch():void {
    if (!this.documentFile.collectionId) return;

    try {
      this.watch = this.gateway.watch(this.fileReference(), change => this.onFilesChange(change));
      void this.watch.ready.catch(() => this.publish({ notice:'Live Files version checks are unavailable; save will still use its opened base version.' }));
    }
    catch {
      this.publish({ notice:'Live Files version checks are unavailable; save will still use its opened base version.' });
    }
  }

  private onFilesChange(change:SpreadsheetFileChange):void {
    if (this.disposed || !change.currentVersion || change.currentVersion === this.scheduler?.snapshot.versionId) return;
    this.publish({ notice:'A newer Files version exists. Saving will use the version this editor opened and will report a conflict if it changed.' });
  }

  private publish(patch:Partial<SpreadsheetEditorSnapshot>):void {
    if (this.disposed) return;
    this.stateValue = { ...this.stateValue, ...patch };
    this.onSnapshot(this.stateValue);
  }

  private releaseResources():void {
    this.watch?.dispose();
    this.watch = undefined;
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

  private refreshGrid(activeSheetId:string):void {
    if (!this.document || !this.gridContainer || this.disposed) return;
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
      this.publish({ sheets:this.document.sheets, charts:this.chartViews(), activeSheetId:active?.id ?? '' });
    }
    catch (error) {
      this.grid = undefined;
      this.publish({ error:`The spreadsheet structure changed, but the grid could not be refreshed: ${ this.errorMessage(error) }` });
    }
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
