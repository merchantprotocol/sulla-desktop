// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ipcRenderer } from '@pkg/utils/ipcRenderer';

import type { IpcRendererEvent } from 'electron';
import type { SpreadsheetFileChange, SpreadsheetFileIoPort, SpreadsheetFileRead, SpreadsheetFileRef, SpreadsheetFileSaveResult, SpreadsheetFileWatchHandle } from './SpreadsheetFileGateway';

interface FilesMetadata {
  path?:unknown;
  collection_id?:unknown;
  collectionId?:unknown;
  mime?:unknown;
  current_version_id?:unknown;
}

interface SpreadsheetSaveIpcResult {
  version?:unknown;
  conflict?:{ currentVersion?:unknown };
}

interface SpreadsheetChangedIpcEvent {
  watchId:string;
  fileId:string;
  currentVersion:string | null;
  path:string;
  collectionId:string;
}

/** Desktop IPC implementation; content flows through Files' binary preview and streamed-upload APIs. */
export class DesktopSpreadsheetFileIoPort implements SpreadsheetFileIoPort {
  constructor(private readonly ipc:typeof ipcRenderer = ipcRenderer) {}

  async read(fileRef:SpreadsheetFileRef):Promise<SpreadsheetFileRead> {
    const metadata = await this.readMetadata(fileRef.fileId);
    if (typeof metadata.current_version_id !== 'string' || !metadata.current_version_id) {
      throw new Error('This spreadsheet has no readable Files version.');
    }
    const location = this.currentLocation(metadata) ?? { path:fileRef.path, collectionId:fileRef.collectionId };
    fileRef.path = location.path;
    fileRef.collectionId = location.collectionId;
    const filePath = location.path;
    // Unlike preview-read (which deliberately caps document previews), this version-pinned
    // content route streams the complete Files object and has no renderer preview-size cap.
    const preview = await this.ipc.invoke('sulla-files:preview', {
      fileId:fileRef.fileId,
      versionId:metadata.current_version_id,
    }) as { mime?:string; data?:unknown };
    const bytes = this.bytes(preview.data);
    return {
      bytes,
      version:metadata.current_version_id,
      name:filePath.split('/').at(-1) ?? filePath,
      path:filePath,
      collectionId:location.collectionId,
      size:bytes.byteLength,
      mime:typeof metadata.mime === 'string' ? metadata.mime : preview.mime ?? fileRef.mime ?? 'application/octet-stream',
    };
  }

  async save(fileRef:SpreadsheetFileRef, bytes:Uint8Array, baseVersion:string, message?:string):Promise<SpreadsheetFileSaveResult> {
    const metadata = await this.readMetadata(fileRef.fileId);
    const location = this.currentLocation(metadata);

    if (!location) throw new Error('Files could not resolve the spreadsheet\'s current location before saving.');
    fileRef.path = location.path;
    fileRef.collectionId = location.collectionId;
    const result = await this.ipc.invoke('sulla-files:spreadsheet-save-bytes', {
      fileId:fileRef.fileId,
      collectionId:location.collectionId,
      path:location.path,
      mime:fileRef.mime ?? 'application/octet-stream',
      baseVersionId:baseVersion,
      ...(message ? { message } : {}),
      data:bytes,
    }) as SpreadsheetSaveIpcResult;
    if (result.conflict) {
      const version = result.conflict.currentVersion;
      return { conflict:{ currentVersion:typeof version === 'string' && version ? version : null } };
    }
    if (typeof result.version !== 'string' || !result.version) throw new Error('Files did not return the saved spreadsheet version.');
    return { version:result.version };
  }

  watch(fileRef:SpreadsheetFileRef, baseVersion:string, onChange:(change:SpreadsheetFileChange)=>void):SpreadsheetFileWatchHandle {
    const watchId = globalThis.crypto.randomUUID();
    let disposed = false;
    let stopped = false;
    const listener = (_event:IpcRendererEvent, event:SpreadsheetChangedIpcEvent):void => {
      if (!disposed && event.watchId === watchId && event.fileId === fileRef.fileId) {
        fileRef.path = event.path;
        fileRef.collectionId = event.collectionId;
        onChange({ currentVersion:event.currentVersion, path:event.path, collectionId:event.collectionId });
      }
    };
    this.ipc.on('sulla-files:spreadsheet-changed', listener);
    const ready = this.ipc.invoke('sulla-files:spreadsheet-watch-start', {
      watchId,
      fileId:fileRef.fileId,
      collectionId:fileRef.collectionId,
      path:fileRef.path,
      baseVersionId:baseVersion,
    }).then(() => undefined).catch(error => {
      this.ipc.removeListener('sulla-files:spreadsheet-changed', listener);
      throw error;
    });
    void ready.catch(() => undefined);

    return {
      ready,
      dispose:() => {
        if (disposed) return;
        disposed = true;
        this.ipc.removeListener('sulla-files:spreadsheet-changed', listener);
        if (stopped) return;
        stopped = true;
        void ready.then(() => this.ipc.invoke('sulla-files:spreadsheet-watch-stop', { watchId })).catch(() => undefined);
      },
    };
  }

  private bytes(value:unknown):Uint8Array {
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    throw new Error('Files returned a non-binary spreadsheet payload.');
  }

  private readMetadata(fileId:string):Promise<FilesMetadata> {
    return this.ipc.invoke('sulla-files:metadata', { fileId }) as Promise<FilesMetadata>;
  }

  private currentLocation(metadata:FilesMetadata):{ path:string; collectionId:string } | null {
    const path = typeof metadata.path === 'string' ? metadata.path : undefined;
    const collectionId = typeof metadata.collection_id === 'string' ? metadata.collection_id
      : typeof metadata.collectionId === 'string' ? metadata.collectionId : undefined;

    if (!path || !collectionId) return null;
    return { path, collectionId };
  }
}
