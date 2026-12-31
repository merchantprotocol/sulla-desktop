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
  private unsavedSaveFailure = false;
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
      this.scheduler = this.saveSchedulerFactory.create(this.gateway, fileRef, file.version);
      this.saveSubscription = this.scheduler.subscribe(save => this.publish({ save }));
      const firstSheet = this.document.sheets.find(sheet => !sheet.hidden) ?? this.document.sheets[0];

      this.publish({
        loading:false,
        fileName:file.name,
        sheets:this.document.sheets,
        charts:this.chartViews(),
        activeSheetId:firstSheet?.id ?? '',
        error:'',
      });
      this.grid = this.gridFactory.create(
        container,
        this.document,
        file.name,
        edits => this.applyGridEdits(edits),
        message => this.publish({ error:message }),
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

  async saveNow():Promise<boolean> {
    if (!this.scheduler || this.disposed) return true;
    this.publish({ error:'' });

    try {
      const result = await this.scheduler.flush();

      if (result && 'conflict' in result) {
        this.publish({ notice:'This spreadsheet changed in Files. Your edits are held locally; reload the current version before saving again.' });
      }
      else if (result) this.publish({ notice:'Spreadsheet changes saved to Files.' });
      return !this.unsavedSaveFailure && this.scheduler.snapshot.status === 'saved';
    }
    catch (error) {
      this.publish({ error:this.errorMessage(error) });
      return false;
    }
  }

  dispose():void {
    if (this.disposed) return;
    this.disposed = true;
    this.releaseResources();
  }

  async flushAndDispose():Promise<void> {
    try {
      await this.saveNow();
    }
    finally {
      this.dispose();
    }
  }

  private applyGridEdits(edits:readonly SpreadsheetEdit[]):boolean {
    if (!this.document || !this.scheduler || this.disposed) return false;
    const blocked = this.document.apply(edits);

    if (blocked.length) {
      this.publish({ error:blocked.map(issue => issue.reason).join(' ') });
      return false;
    }

    this.publish({ charts:this.chartViews() });

    const saved = this.document.save();

    if (!saved.ok) {
      this.unsavedSaveFailure = true;
      this.publish({ error:saved.blocked.map(issue => issue.reason).join(' ') || 'The spreadsheet cannot be saved safely.' });
      return true;
    }
    if (saved.unchanged) return true;

    try {
      const label = edits.some(edit => edit.op === 'add-chart') ? 'Inserted spreadsheet chart' : 'Edited spreadsheet cells';

      this.scheduler.schedule(saved.bytes, label);
      this.unsavedSaveFailure = false;
      this.publish({ error:'', notice:'' });
      return true;
    }
    catch (error) {
      this.unsavedSaveFailure = true;
      this.publish({ error:this.errorMessage(error) });
      return true;
    }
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
