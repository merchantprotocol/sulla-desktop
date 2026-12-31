// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SpreadsheetFileGateway, type SpreadsheetFileRef, type SpreadsheetFileSaveResult, type SpreadsheetSaveConflictResolver } from './SpreadsheetFileGateway';

export type SpreadsheetSaveStatus = 'saved' | 'saving' | 'conflict' | 'error';

export interface SpreadsheetSaveSnapshot {
  status:SpreadsheetSaveStatus;
  label:'Saving…' | 'Saved' | 'Conflict' | 'Not saved';
  versionId:string;
  /** Highest scheduled save generation confirmed by Files, even if a newer save is pending. */
  savedGeneration?:number;
  conflict?:{ currentVersion:string | null };
  error?:unknown;
}

interface PendingSpreadsheetSave {
  bytes:Uint8Array;
  message:string;
  generation:number;
}

/** Debounces grid changes into versioned binary uploads and leaves conflicts for explicit user rebase. */
export class SpreadsheetSaveScheduler {
  private timer:ReturnType<typeof setTimeout> | undefined;
  private pending:PendingSpreadsheetSave | undefined;
  private inFlight:Promise<SpreadsheetFileSaveResult> | undefined;
  private readonly listeners = new Set<(snapshot:SpreadsheetSaveSnapshot) => void>();
  private statusValue:SpreadsheetSaveStatus = 'saved';
  private currentVersionId:string;
  private nextGeneration = 0;
  private savedGenerationValue = 0;
  private conflictValue:{ currentVersion:string | null } | undefined;
  private errorValue:unknown;
  private disposed = false;

  constructor(
    private readonly gateway:SpreadsheetFileGateway,
    private readonly fileRef:SpreadsheetFileRef,
    baseVersionId:string,
    private readonly debounceMs = 650,
    private readonly conflictResolver?:SpreadsheetSaveConflictResolver,
  ) {
    if (typeof baseVersionId !== 'string' || !baseVersionId.trim()) throw new Error('Spreadsheet autosave requires the opened Files version.');
    if (!Number.isFinite(debounceMs) || debounceMs < 0) throw new Error('Spreadsheet autosave delay must be a non-negative number.');
    this.currentVersionId = baseVersionId;
  }

  get snapshot():SpreadsheetSaveSnapshot {
    return {
      status:this.statusValue,
      label:this.statusValue === 'saving' ? 'Saving…' : this.statusValue === 'saved' ? 'Saved' : this.statusValue === 'conflict' ? 'Conflict' : 'Not saved',
      versionId:this.currentVersionId,
      savedGeneration:this.savedGenerationValue,
      ...(this.conflictValue ? { conflict:this.conflictValue } : {}),
      ...(this.errorValue !== undefined ? { error:this.errorValue } : {}),
    };
  }

  subscribe(listener:(snapshot:SpreadsheetSaveSnapshot) => void):() => void {
    if (this.disposed) throw new Error('Spreadsheet autosave scheduler is disposed.');
    this.listeners.add(listener);
    listener(this.snapshot);
    return () => this.listeners.delete(listener);
  }

  /** Keep only the newest byte snapshot in a debounce window, while retaining a useful batch description. */
  schedule(bytes:Uint8Array, description:string):number {
    this.requireActive();
    const message = this.normalizeDescription(description);
    const generation = ++this.nextGeneration;
    const next = { bytes:this.copyBytes(bytes), message, generation };
    this.pending = this.pending ? this.merge(this.pending, next) : next;
    if (!this.conflictValue) {
      this.setStatus('saving');
      this.clearTimer();
      this.timer = setTimeout(() => {
        this.timer = undefined;
        void this.flush().catch(() => undefined);
      }, this.debounceMs);
    }
    return generation;
  }

  /** Flushes immediately; the grid's Cmd-S handler should call this method. */
  async flush():Promise<SpreadsheetFileSaveResult | undefined> {
    this.requireActive();
    this.clearTimer();
    if (this.conflictValue) return { conflict:this.conflictValue };

    if (this.inFlight) {
      const current = await this.inFlight;
      if (this.conflictValue) return { conflict:this.conflictValue };
      return this.pending ? this.flush() : current;
    }

    const pending = this.pending;
    if (!pending) return undefined;
    this.pending = undefined;
    const operation = this.save(pending);
    this.inFlight = operation;
    let result:SpreadsheetFileSaveResult;
    try {
      result = await operation;
    } finally {
      if (this.inFlight === operation) this.inFlight = undefined;
    }
    if ('conflict' in result && this.conflictResolver) return this.conflictResolver(result.conflict, pending.message);
    return result;
  }

  /** Replace the conflicted bytes only after the caller has reconciled them with this Files version. */
  async rebase(baseVersionId:string, bytes:Uint8Array, description:string):Promise<SpreadsheetFileSaveResult | undefined> {
    this.requireActive();
    if (!this.conflictValue) throw new Error('Spreadsheet autosave has no conflict to rebase.');
    if (this.inFlight) throw new Error('Wait for the spreadsheet save to finish before rebasing.');
    if (typeof baseVersionId !== 'string' || !baseVersionId.trim()) throw new Error('Spreadsheet rebase requires the current Files version.');
    const next = {
      bytes:this.copyBytes(bytes),
      message:this.normalizeDescription(description),
      generation:this.pending?.generation ?? this.nextGeneration,
    };
    this.currentVersionId = baseVersionId;
    this.conflictValue = undefined;
    this.pending = next;
    this.setStatus('saving');
    return this.flush();
  }

  dispose():void {
    if (this.disposed) return;
    this.clearTimer();
    this.disposed = true;
    this.listeners.clear();
  }

  private async save(pending:PendingSpreadsheetSave):Promise<SpreadsheetFileSaveResult> {
    try {
      const result = await this.gateway.save({
        fileRef:this.fileRef,
        bytes:pending.bytes,
        baseVersionId:this.currentVersionId,
        message:pending.message,
      });
      if ('conflict' in result) {
        this.conflictValue = result.conflict;
        this.pending = this.merge(pending, this.pending);
        this.clearTimer();
        this.setStatus('conflict');
        return result;
      }
      this.currentVersionId = result.version;
      this.savedGenerationValue = Math.max(this.savedGenerationValue, pending.generation);
      this.setStatus(this.pending ? 'saving' : 'saved');
      return result;
    } catch (error) {
      this.pending = this.merge(pending, this.pending);
      this.setStatus('error', error);
      throw error;
    }
  }

  private merge(older:PendingSpreadsheetSave, newer:PendingSpreadsheetSave | undefined):PendingSpreadsheetSave {
    if (!newer) return older;
    const message = older.message === newer.message || older.message.split('; ').includes(newer.message)
      ? older.message
      : `${ older.message }; ${ newer.message }`;
    return {
      bytes:newer.bytes,
      message:message.length <= 200 ? message : 'Multiple spreadsheet edits',
      generation:newer.generation,
    };
  }

  private normalizeDescription(description:string):string {
    if (typeof description !== 'string' || /[\u0000-\u001f\u007f]/u.test(description)) {
      throw new Error('Spreadsheet saves require a short, single-line change description.');
    }
    const message = description.trim();
    if (!message || message.length > 160) throw new Error('Spreadsheet saves require a short, single-line change description.');
    return message;
  }

  private copyBytes(bytes:Uint8Array):Uint8Array {
    if (!(bytes instanceof Uint8Array)) throw new Error('Spreadsheet autosave requires binary bytes.');
    return new Uint8Array(bytes);
  }

  private setStatus(status:SpreadsheetSaveStatus, error?:unknown):void {
    this.statusValue = status;
    this.errorValue = status === 'error' ? error : undefined;
    if (status !== 'conflict') this.conflictValue = undefined;
    const snapshot = this.snapshot;
    for (const listener of this.listeners) listener(snapshot);
  }

  private clearTimer():void {
    if (this.timer === undefined) return;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private requireActive():void {
    if (this.disposed) throw new Error('Spreadsheet autosave scheduler is disposed.');
  }
}
