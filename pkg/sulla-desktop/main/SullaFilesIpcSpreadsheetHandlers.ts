// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { FilesChangeFeed, type FilesChangeFeedSummary } from './sullaFilesChangeFeed';
import { FilesApiError } from './sullaFilesClient';
import { FilesPreviewFolderIndexCache } from './FilesPreviewFolderIndexCache';
import { SULLA_FILES_UUID, type SullaFilesIpcApi, type SullaFilesIpcRegistrar } from './SullaFilesIpcSupport';
import { isAgentWindowSenderForChannel } from '@pkg/window/agentWindowTrust';

import type { IpcMainInvokeEvent, WebContents } from 'electron';

interface SpreadsheetBytesSaveInput {
  fileId:string;
  collectionId:string;
  path:string;
  mime?:string;
  baseVersionId:string;
  message?:string;
  data:Uint8Array;
}

interface SpreadsheetWatchInput {
  watchId:string;
  fileId:string;
  collectionId:string;
  path:string;
  baseVersionId:string;
}

interface SpreadsheetWatchState {
  watchId:string;
  fileId:string;
  collectionId:string;
  path:string;
  currentVersionId:string | null;
}

interface SpreadsheetCollectionWatch {
  sender:WebContents;
  collectionId:string;
  feed:FilesChangeFeed;
  watches:Map<string, SpreadsheetWatchState>;
}

interface SpreadsheetVersionNotice {
  watchId:string;
  fileId:string;
  currentVersion:string | null;
  path:string;
  collectionId:string;
}

/** Binary spreadsheet saves and independent journal subscriptions for open grid editors. */
export class SullaFilesIpcSpreadsheetHandlers {
  private readonly feeds = new Map<number, Map<string, SpreadsheetCollectionWatch>>();
  private readonly senders = new Set<number>();

  constructor(
    private readonly api:SullaFilesIpcApi,
    private readonly previewFolderCache?:FilesPreviewFolderIndexCache,
  ) {}

  register(ipc:SullaFilesIpcRegistrar):void {
    ipc.handle('sulla-files:spreadsheet-save-bytes', (event, input:SpreadsheetBytesSaveInput) => this.saveBytes(event, input));
    ipc.handle('sulla-files:spreadsheet-watch-start', (event, input:SpreadsheetWatchInput) => this.startWatch(event, input));
    ipc.handle('sulla-files:spreadsheet-watch-stop', (event, input:{ watchId:string }) => this.stopWatch(event, input));
  }

  private async saveBytes(event:IpcMainInvokeEvent, input:SpreadsheetBytesSaveInput):Promise<unknown> {
    this.requireTrustedSender(event, 'sulla-files:spreadsheet-save-bytes');
    this.validateSaveInput(input);
    const query = new URLSearchParams({
      collectionId:input.collectionId,
      path:input.path,
      baseVersionId:input.baseVersionId,
    });
    if (input.message) query.set('message', input.message);
    const response = await this.api.client.request(`/v1/files/upload?${ query }`, {
      method:'PUT',
      headers:{
        'content-type':input.mime || 'application/octet-stream',
        'x-sulla-expected-bytes':String(input.data.byteLength),
      },
      body:Buffer.from(input.data),
    });
    const result = await response.json().catch(() => ({})) as {
      error?:unknown;
      currentVersionId?:unknown;
      current_version_id?:unknown;
    };
    if (response.status === 409) {
      this.previewFolderCache?.invalidateAll();
      const current = result.currentVersionId ?? result.current_version_id;
      return { conflict:{ currentVersion:typeof current === 'string' && current ? current : null } };
    }
    if (!response.ok) throw new Error(typeof result.error === 'string' ? result.error : `Files spreadsheet save failed (${ response.status })`);
    this.previewFolderCache?.invalidateFolder(input.collectionId, FilesPreviewFolderIndexCache.parentFolder(input.path));
    const version = result.current_version_id ?? result.currentVersionId;
    if (typeof version !== 'string' || !version) throw new Error('Files did not return a version for the spreadsheet save.');
    return { version };
  }

  private async startWatch(event:IpcMainInvokeEvent, input:SpreadsheetWatchInput):Promise<{ watchId:string }> {
    this.requireTrustedSender(event, 'sulla-files:spreadsheet-watch-start');
    this.validateWatchInput(input);
    const sender = event.sender;
    let collections = this.feeds.get(sender.id);
    if (!collections) {
      collections = new Map();
      this.feeds.set(sender.id, collections);
    }
    let collection = collections.get(input.collectionId);
    if (!collection) {
      const watches = new Map<string, SpreadsheetWatchState>();
      let session:SpreadsheetCollectionWatch | undefined;
      const feed = new FilesChangeFeed(
        (after, head, signal) => this.readJournal(input.collectionId, after, head, signal),
        (_seq, paths, fileIds) => session ? this.forwardChanges(session, paths, fileIds) : undefined,
      );
      session = { sender, collectionId:input.collectionId, feed, watches };
      collection = session;
      collections.set(input.collectionId, collection);
      if (!this.senders.has(sender.id)) {
        this.senders.add(sender.id);
        sender.once('destroyed', () => this.disposeSender(sender.id));
      }
    }
    if (collection.watches.has(input.watchId)) throw new Error('Spreadsheet watch id is already active.');
    const watch:SpreadsheetWatchState = {
      watchId:input.watchId,
      fileId:input.fileId,
      collectionId:input.collectionId,
      path:input.path,
      currentVersionId:input.baseVersionId,
    };
    collection.watches.set(watch.watchId, watch);
    try {
      collection.feed.start();
      await collection.feed.startAndWait();
      await this.refreshWatch(collection, watch);
    } catch (error) {
      this.stopWatch(event, { watchId:watch.watchId });
      throw error;
    }
    return { watchId:input.watchId };
  }

  private stopWatch(event:IpcMainInvokeEvent, input:{ watchId:string }):{ stopped:boolean } {
    this.requireTrustedSender(event, 'sulla-files:spreadsheet-watch-stop');
    if (!input || typeof input.watchId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(input.watchId)) {
      throw new Error('Invalid spreadsheet watch id.');
    }
    const collections = this.feeds.get(event.sender.id);
    if (!collections) return { stopped:false };
    for (const [collectionId, collection] of collections) {
      if (!collection.watches.delete(input.watchId)) continue;
      if (collection.watches.size === 0) {
        collection.feed.stop();
        collections.delete(collectionId);
      }
      if (collections.size === 0) this.feeds.delete(event.sender.id);
      return { stopped:true };
    }
    return { stopped:false };
  }

  private async readJournal(collectionId:string, after:string, head:boolean, signal?:AbortSignal):Promise<FilesChangeFeedSummary> {
    const query = new URLSearchParams({ after, changesOnly:'true' });
    if (head) query.set('head', 'true');
    else query.set('waitMs', '25000');
    return await this.api.json(`/v1/collections/${ encodeURIComponent(collectionId) }/journal?${ query }`, { signal }) as FilesChangeFeedSummary;
  }

  private async forwardChanges(collection:SpreadsheetCollectionWatch, paths:string[], fileIds:string[]):Promise<void> {
    const changedIds = new Set(fileIds);
    const changedPaths = new Set(paths);
    await Promise.all([...collection.watches.values()].map(async watch => {
      if (!changedIds.has(watch.fileId) && !changedPaths.has(watch.path)) return;
      await this.refreshWatch(collection, watch);
    }));
  }

  private async refreshWatch(collection:SpreadsheetCollectionWatch, watch:SpreadsheetWatchState):Promise<void> {
    let metadata:Record<string, unknown>;
    try {
      metadata = await this.api.json(`/v1/files/${ encodeURIComponent(watch.fileId) }`);
    } catch (error) {
      if (error instanceof FilesApiError && (error.status === 403 || error.status === 404)) {
        this.emitChange(collection.sender, watch, null, watch.path, watch.collectionId);
        return;
      }
      throw error;
    }
    const currentVersionId = typeof metadata.current_version_id === 'string' ? metadata.current_version_id : null;
    const currentPath = typeof metadata.path === 'string' ? metadata.path : watch.path;
    const currentCollectionId = typeof metadata.collection_id === 'string' ? metadata.collection_id : watch.collectionId;
    this.emitChange(collection.sender, watch, currentVersionId, currentPath, currentCollectionId);
  }

  private emitChange(sender:WebContents, watch:SpreadsheetWatchState, currentVersion:string | null, path:string, collectionId:string):void {
    if (currentVersion === watch.currentVersionId && path === watch.path && collectionId === watch.collectionId) return;
    watch.currentVersionId = currentVersion;
    watch.path = path;
    watch.collectionId = collectionId;
    if (!sender.isDestroyed()) {
      const event:SpreadsheetVersionNotice = { watchId:watch.watchId, fileId:watch.fileId, currentVersion, path, collectionId };
      sender.send('sulla-files:spreadsheet-changed', event);
    }
  }

  private validateSaveInput(input:SpreadsheetBytesSaveInput):void {
    if (!input || !SULLA_FILES_UUID.test(input.fileId) || !SULLA_FILES_UUID.test(input.collectionId)
      || !SULLA_FILES_UUID.test(input.baseVersionId) || typeof input.path !== 'string' || !input.path.trim()
      || !(input.data instanceof Uint8Array)
      || (input.message !== undefined && (typeof input.message !== 'string' || !input.message.trim() || input.message.length > 160 || /[\u0000-\u001f\u007f]/u.test(input.message)))) {
      throw new Error('Invalid spreadsheet save input.');
    }
  }

  private validateWatchInput(input:SpreadsheetWatchInput):void {
    if (!input || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(input.watchId)
      || !SULLA_FILES_UUID.test(input.fileId) || !SULLA_FILES_UUID.test(input.collectionId)
      || !SULLA_FILES_UUID.test(input.baseVersionId) || typeof input.path !== 'string' || !input.path.trim()) {
      throw new Error('Invalid spreadsheet watch input.');
    }
  }

  private requireTrustedSender(event:IpcMainInvokeEvent, channel:string):void {
    if (!isAgentWindowSenderForChannel(event.sender, channel) || event.senderFrame !== event.sender.mainFrame) {
      throw new Error('Untrusted spreadsheet Files sender.');
    }
  }

  private disposeSender(senderId:number):void {
    for (const collection of this.feeds.get(senderId)?.values() ?? []) collection.feed.stop();
    this.feeds.delete(senderId);
    this.senders.delete(senderId);
  }
}
