// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface SpreadsheetFileRef {
  fileId:string;
  collectionId:string;
  path:string;
  mime?:string;
}

export interface SpreadsheetFileRead {
  bytes:Uint8Array;
  version:string;
  name:string;
  path?:string;
  collectionId?:string;
  size:number;
  mime:string;
}

export interface SpreadsheetFileSaveRequest {
  fileRef:SpreadsheetFileRef;
  bytes:Uint8Array;
  baseVersionId:string;
  message?:string;
}

export type SpreadsheetSaveConflictResolver = (
  conflict:{ currentVersion:string | null },
  description:string,
) => Promise<SpreadsheetFileSaveResult | undefined>;

export type SpreadsheetFileSaveResult =
  | { version:string }
  | { conflict:{ currentVersion:string | null } };

export interface SpreadsheetFileChange {
  currentVersion:string | null;
  path?:string;
  collectionId?:string;
}

export interface SpreadsheetFileWatchHandle {
  readonly ready:Promise<void>;
  dispose():void;
}

/** Adapter seam for Desktop now and a Files web implementation later. */
export interface SpreadsheetFileIoPort {
  read(fileRef:SpreadsheetFileRef):Promise<SpreadsheetFileRead>;
  save(fileRef:SpreadsheetFileRef, bytes:Uint8Array, baseVersion:string, message?:string):Promise<SpreadsheetFileSaveResult>;
  watch(fileRef:SpreadsheetFileRef, baseVersion:string, onChange:(change:SpreadsheetFileChange)=>void):SpreadsheetFileWatchHandle;
}

class SpreadsheetFileWatchSession implements SpreadsheetFileWatchHandle {
  private currentVersion:string | null;
  private remote:SpreadsheetFileWatchHandle | undefined;
  private disposed = false;

  constructor(
    baseVersion:string | null,
    private currentPath:string,
    private currentCollectionId:string,
    private readonly onChange:(change:SpreadsheetFileChange)=>void,
    private readonly onDispose:() => void,
  ) {
    this.currentVersion = baseVersion;
  }

  get ready():Promise<void> { return this.remote?.ready ?? Promise.resolve() }

  attach(remote:SpreadsheetFileWatchHandle):void {
    this.remote = remote;
    if (this.disposed) remote.dispose();
    void remote.ready.catch(() => this.dispose());
  }

  accept(change:SpreadsheetFileChange):void {
    if (this.disposed) return;
    const locationChanged = (change.path !== undefined && change.path !== this.currentPath)
      || (change.collectionId !== undefined && change.collectionId !== this.currentCollectionId);

    if (change.currentVersion === this.currentVersion && !locationChanged) return;
    this.currentVersion = change.currentVersion;
    if (change.path !== undefined) this.currentPath = change.path;
    if (change.collectionId !== undefined) this.currentCollectionId = change.collectionId;
    this.onChange(change);
  }

  advanceVersion(version:string):void {
    this.currentVersion = version;
  }

  dispose():void {
    if (this.disposed) return;
    this.disposed = true;
    this.remote?.dispose();
    this.onDispose();
  }
}

/** Version-aware public surface for opening and saving spreadsheet bytes without the text CRDT. */
export class SpreadsheetFileGateway {
  private readonly versions = new Map<string, string>();
  private readonly mimes = new Map<string, string>();
  private readonly watches = new Map<string, Set<SpreadsheetFileWatchSession>>();
  private readonly saveQueues = new Map<string, Promise<void>>();

  constructor(private readonly port:SpreadsheetFileIoPort) {}

  async read(fileRef:SpreadsheetFileRef):Promise<SpreadsheetFileRead> {
    const result = await this.port.read(fileRef);
    this.versions.set(this.key(fileRef), result.version);
    this.mimes.set(this.key(fileRef), result.mime);
    this.advanceWatches(fileRef, result.version);
    return result;
  }

  save(request:SpreadsheetFileSaveRequest):Promise<SpreadsheetFileSaveResult>;
  save(fileRef:SpreadsheetFileRef, bytes:Uint8Array, baseVersion:string, message?:string):Promise<SpreadsheetFileSaveResult>;
  async save(fileRefOrRequest:SpreadsheetFileRef | SpreadsheetFileSaveRequest, bytes?:Uint8Array, baseVersion?:string, message?:string):Promise<SpreadsheetFileSaveResult> {
    const request = 'bytes' in fileRefOrRequest ? fileRefOrRequest as SpreadsheetFileSaveRequest : undefined;
    const fileRef = request?.fileRef ?? fileRefOrRequest as SpreadsheetFileRef;
    const saveBytes = request?.bytes ?? bytes;
    const version = request?.baseVersionId ?? baseVersion;
    const description = request?.message ?? message;
    if (typeof version !== 'string' || !version.trim()) throw new Error('Spreadsheet saves require the version that was opened.');
    if (!(saveBytes instanceof Uint8Array)) throw new Error('Spreadsheet saves require binary bytes.');
    const key = this.key(fileRef);
    const resolvedMime = this.mimes.get(key) ?? fileRef.mime;
    const result = await this.saveInFileQueue(key, resolvedMime ? { ...fileRef, mime:resolvedMime } : fileRef, saveBytes, version, description);
    if ('conflict' in result) return result;
    if (typeof result.version !== 'string' || !result.version) throw new Error('Files did not return the saved spreadsheet version.');
    this.versions.set(key, result.version);
    if (resolvedMime) this.mimes.set(key, resolvedMime);
    this.advanceWatches(fileRef, result.version);
    return result;
  }

  watch(fileRef:SpreadsheetFileRef, onChange:(change:SpreadsheetFileChange)=>void):SpreadsheetFileWatchHandle {
    const key = this.key(fileRef);
    const baseVersion = this.versions.get(key);
    if (!baseVersion) throw new Error('Read the spreadsheet before watching its Files version.');

    let session:SpreadsheetFileWatchSession;
    session = new SpreadsheetFileWatchSession(baseVersion, fileRef.path, fileRef.collectionId, (change:SpreadsheetFileChange) => {
      if (change.currentVersion) this.versions.set(key, change.currentVersion);
      else {
        this.versions.delete(key);
        this.mimes.delete(key);
      }
      onChange(change);
    }, () => this.removeWatch(key, session));
    let current = this.watches.get(key);
    if (!current) {
      current = new Set();
      this.watches.set(key, current);
    }
    current.add(session);
    const mime = this.mimes.get(key) ?? fileRef.mime;
    try {
      session.attach(this.port.watch(mime ? { ...fileRef, mime } : fileRef, baseVersion, change => session.accept(change)));
    } catch (error) {
      session.dispose();
      throw error;
    }
    return session;
  }

  private key(fileRef:SpreadsheetFileRef):string {
    return `${ fileRef.collectionId }:${ fileRef.fileId }`;
  }

  private async saveInFileQueue(
    key:string,
    fileRef:SpreadsheetFileRef,
    bytes:Uint8Array,
    baseVersionId:string,
    message?:string,
  ):Promise<SpreadsheetFileSaveResult> {
    const previous = this.saveQueues.get(key) ?? Promise.resolve();
    let release = ():void => undefined;
    const current = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => current);
    this.saveQueues.set(key, tail);
    await previous;
    try {
      return await this.port.save(fileRef, bytes, baseVersionId, message);
    }
    finally {
      release();
      if (this.saveQueues.get(key) === tail) this.saveQueues.delete(key);
    }
  }

  private advanceWatches(fileRef:SpreadsheetFileRef, version:string):void {
    for (const watch of this.watches.get(this.key(fileRef)) ?? []) watch.advanceVersion(version);
  }

  private removeWatch(key:string, watch:SpreadsheetFileWatchSession):void {
    const sessions = this.watches.get(key);
    sessions?.delete(watch);
    if (sessions?.size === 0) this.watches.delete(key);
  }
}
