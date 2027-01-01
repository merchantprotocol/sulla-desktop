// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SpreadsheetFileChange, SpreadsheetFileGateway, SpreadsheetFileRef, SpreadsheetFileWatchHandle } from './io/SpreadsheetFileGateway';
import type { SpreadsheetSaveSnapshot } from './io/SpreadsheetSaveScheduler';

export interface SpreadsheetRemoteUpdate {
  versionId:string;
  hasLocalEdits:boolean;
  localEditsKept:boolean;
  refreshed:boolean;
}

export interface SpreadsheetLiveRefreshHost {
  currentVersionId():string;
  hasUnsavedEdits():boolean;
  reloadLatest(versionId:string, discardLocalEdits:boolean):Promise<boolean>;
  setRemoteUpdate(update:SpreadsheetRemoteUpdate | null):void;
  setNotice(notice:string):void;
  fileLocationChanged?(path:string, collectionId:string):void;
}

/** Coordinates Files version notices with autosave so a grid never replaces an unsaved workbook. */
export class SpreadsheetLiveRefreshController {
  private watch:SpreadsheetFileWatchHandle | undefined;
  private currentUpdate:SpreadsheetRemoteUpdate | null = null;
  private pendingVersionId:string | undefined;
  private saving = false;
  private refreshing = false;
  private closed = false;
  private generation = 0;

  constructor(
    private readonly gateway:SpreadsheetFileGateway,
    private readonly host:SpreadsheetLiveRefreshHost,
  ) {}

  connect(fileRef:SpreadsheetFileRef):void {
    if (this.closed) {
      this.closed = false;
      this.saving = false;
      this.refreshing = false;
      this.pendingVersionId = undefined;
    }
    if (this.watch) return;
    try {
      this.watch = this.gateway.watch(fileRef, change => this.onFilesChange(change));
      void this.watch.ready.catch(() => this.host.setNotice('Live Files version checks are unavailable; save will still use its opened base version.'));
    }
    catch {
      this.host.setNotice('Live Files version checks are unavailable; save will still use its opened base version.');
    }
  }

  onSaveSnapshot(save:SpreadsheetSaveSnapshot):void {
    if (this.closed) return;
    if (save.status === 'saving') {
      this.saving = true;
      return;
    }
    this.saving = false;
    const pending = this.pendingVersionId;
    this.pendingVersionId = undefined;

    if (save.status === 'saved') {
      if (pending === save.versionId || this.currentUpdate?.versionId === save.versionId) {
        this.setRemoteUpdate(null);
        return;
      }
      // A replayed conflict saves on a new version ID, so it won't match the
      // remote version that originally raised the banner. Clear only after the
      // save is current and no local draft or newer remote update remains.
      if (!pending && this.currentUpdate?.hasLocalEdits && save.versionId === this.host.currentVersionId() && !this.host.hasUnsavedEdits()) {
        this.setRemoteUpdate(null);
        return;
      }
      if (pending) void this.considerVersion(pending);
      return;
    }

    if (save.status === 'conflict') {
      const versionId = save.conflict?.currentVersion ?? pending;
      if (versionId) this.showConflict(versionId);
      return;
    }
    if (pending) this.showConflict(pending);
  }

  keepMine():void {
    const update = this.currentUpdate;
    if (!update?.hasLocalEdits) return;
    this.setRemoteUpdate({ ...update, localEditsKept:false });
    this.host.setNotice('Your edits remain in this tab, but they could not be saved over the newer Files version. Try Keep mine again or use Sulla’s version.');
  }

  /** The host saved the local workbook over the remote version; nothing is left to resolve. */
  keptMineSaved():void {
    this.setRemoteUpdate(null);
  }

  async reloadRemote():Promise<void> {
    const update = this.currentUpdate;
    if (!update) return;
    await this.reload(update.versionId, true);
  }

  dismiss():void {
    if (this.currentUpdate?.hasLocalEdits) return;
    this.setRemoteUpdate(null);
  }

  close():void {
    this.closed = true;
    this.generation += 1;
    this.pendingVersionId = undefined;
    this.saving = false;
    this.refreshing = false;
    this.watch?.dispose();
    this.watch = undefined;
    this.setRemoteUpdate(null);
  }

  private onFilesChange(change:SpreadsheetFileChange):void {
    if (this.closed) return;
    if (change.path && change.collectionId) this.host.fileLocationChanged?.(change.path, change.collectionId);
    if (!change.currentVersion) {
      this.host.setNotice('This spreadsheet is no longer available in Files. Any local edits remain in this tab.');
      return;
    }
    if (change.currentVersion === this.host.currentVersionId()) return;
    if (this.saving || this.refreshing) {
      this.pendingVersionId = change.currentVersion;
      return;
    }
    void this.considerVersion(change.currentVersion);
  }

  private async considerVersion(versionId:string):Promise<void> {
    if (this.closed || !versionId || versionId === this.host.currentVersionId()) return;
    if (this.refreshing) {
      this.pendingVersionId = versionId;
      return;
    }
    if (this.host.hasUnsavedEdits()) {
      this.showConflict(versionId);
      return;
    }
    await this.reload(versionId, false);
  }

  private async reload(versionId:string, discardLocalEdits:boolean):Promise<void> {
    if (this.refreshing) {
      this.pendingVersionId = versionId;
      return;
    }
    this.refreshing = true;
    const generation = this.generation;
    try {
      const refreshed = await this.host.reloadLatest(versionId, discardLocalEdits);
      if (this.closed || generation !== this.generation) return;
      if (refreshed) {
        this.setRemoteUpdate({
          versionId:this.host.currentVersionId() || versionId,
          hasLocalEdits:false,
          localEditsKept:false,
          refreshed:true,
        });
      }
      else this.showConflict(versionId, this.host.hasUnsavedEdits());
    }
    catch (error) {
      if (!this.closed && generation === this.generation) {
        this.showConflict(versionId, this.host.hasUnsavedEdits());
        this.host.setNotice(`The newer Files version could not be loaded: ${ error instanceof Error ? error.message : String(error) }`);
      }
    }
    finally {
      if (generation === this.generation) {
        this.refreshing = false;
        const pending = this.pendingVersionId;
        this.pendingVersionId = undefined;
        if (pending && pending !== this.host.currentVersionId()) void this.considerVersion(pending);
      }
    }
  }

  private showConflict(versionId:string, hasLocalEdits = true):void {
    if (this.currentUpdate?.versionId === versionId && this.currentUpdate.hasLocalEdits) return;
    this.setRemoteUpdate({ versionId, hasLocalEdits, localEditsKept:false, refreshed:false });
  }

  private setRemoteUpdate(update:SpreadsheetRemoteUpdate | null):void {
    this.currentUpdate = update;
    this.host.setRemoteUpdate(update);
  }
}
