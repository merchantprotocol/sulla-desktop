// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';

import { FilesListingPager } from '../agent/files/FilesListingPager';
import { sullaAppGroupDefaultsDomain } from './sullaAppGroup';
import { SullaSettingsModel } from '@pkg/agent/database/models/SullaSettingsModel';
import { spawnFile } from '@pkg/utils/childProcess';
import Logging from '@pkg/utils/logging';
import { DEFAULT_IGNORES, ignored, isSensitiveTrackedPath, trackedMime, type SullaFilesRootStatus } from './SullaFilesWatcherSupport';
import type { SullaFilesWatcherRequestService } from './SullaFilesWatcherRequestService';

const console = Logging.background;

export interface SullaFilesTrackedRoot {
  id:string; name:string; path:string; syncMode:'local' | 'server'; paused:boolean; exclusions:string[];
}

/** A file changed between the scan's stable reads; skip it and try on a later pass. */
export class TrackedFileChangedDuringScanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TrackedFileChangedDuringScanError';
  }
}

export class SullaFilesWatcherTrackedRoots {
  private static readonly MAX_CONSECUTIVE_FILE_FAILURES = 25;
  private static readonly CHANGED_FILE_RESCAN_INITIAL_DELAY_MS = 5_000;
  private static readonly CHANGED_FILE_RESCAN_MAX_DELAY_MS = 5 * 60_000;
  private static readonly PER_FILE_HTTP_STATUSES = new Set([400, 409, 412, 413, 422, 428]);
  private static readonly MAX_ERROR_BODY_CHARS = 240;
  private static readonly MAX_TRACKED_FILE_BYTES = 16 * 1024 * 1024 * 1024;
  private static readonly STREAM_CHUNK_BYTES = 4 * 1024 * 1024;

  private readonly watchers = new Map<string, fs.FSWatcher>();
  private readonly fingerprints = new Map<string, string>();
  private readonly failedFileStamps = new Map<string, { stamp:string; reason:string }>();
  private readonly scans = new Map<string, Promise<void>>();
  private readonly queuedRescans = new Set<string>();
  private readonly changedFileRescanTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly changedFileRescanDelays = new Map<string, number>();
  private readonly changedFileRescanSkippedRoots = new Set<string>();
  private readonly removedRoots = new Set<string>();
  private fingerprintsLoaded = false;
  private stopped = false;

  constructor(private readonly context:{
    filesRequests:SullaFilesWatcherRequestService;
    rootStatuses:() => Promise<SullaFilesRootStatus[]>;
    requestFiles:(endpoint:string, init?:RequestInit) => Promise<Response>;
    refreshFinderBadges:() => Promise<void>;
    clearBadge:(rootId:string) => void;
  }) {}

  async configureFinderRoots(paths:string[]):Promise<void> {
    if (process.platform !== 'darwin') return;
    try {
      const domain = sullaAppGroupDefaultsDomain();
      await spawnFile('/usr/bin/defaults', ['write', domain, 'FilesRoots', '-array', ...paths]);
      if (paths[0]) await spawnFile('/usr/bin/defaults', ['write', domain, 'FilesRoot', paths[0]]);
    } catch (error) { console.warn('[SullaFiles] Finder extension roots configuration failed:', error) }
  }

  watchRoot(id:string, rootPath:string):void {
    this.stopped = false;
    this.removedRoots.delete(id);
    this.clearChangedFileRescan(id, true);
    this.watchers.get(id)?.close();
    try {
      this.watchers.set(id, fs.watch(rootPath, { recursive: process.platform !== 'linux', persistent: false }, () => {
        this.scanBrokeredRoot(id, rootPath).catch(error => console.warn(`[SullaFiles] tracked root ${ id } scan failed:`, error));
      }));
    } catch (error) { console.warn(`[SullaFiles] watcher unavailable for root ${ id }:`, error) }
  }

  async enrollRoot(root:SullaFilesTrackedRoot):Promise<SullaFilesRootStatus> {
    const attached = await this.context.filesRequests.rawLocalRequest('/v1/local/roots', {
      method: 'POST', body: JSON.stringify({ id:root.id, name:root.name, syncMode:root.syncMode, paused:root.paused, exclusions:root.exclusions }),
    });
    if (!attached.ok) throw new Error(`Files rejected the tracked folder (${ attached.status }): ${ await attached.text() }`);
    this.watchRoot(root.id, root.path);
    const { getSullaFilesRootRegistry } = await import('./sullaFilesRootRegistry');
    await this.configureFinderRoots((await getSullaFilesRootRegistry().stored()).map(item => item.path));
    if (!root.paused) this.scanBrokeredRoot(root.id, root.path).catch(error => console.warn(`[SullaFiles] tracked root ${ root.id } scan failed:`, error));
    return (await this.context.rootStatuses()).find(item => item.id === root.id)!;
  }

  async forgetRoot(id:string):Promise<void> {
    this.removedRoots.add(id);
    this.clearChangedFileRescan(id, true);
    this.changedFileRescanSkippedRoots.delete(id);
    this.queuedRescans.delete(id);
    this.watchers.get(id)?.close();
    this.watchers.delete(id);
    this.clearFailedFiles(id);
    this.context.clearBadge(id);
    const { getSullaFilesRootRegistry } = await import('./sullaFilesRootRegistry');
    await this.configureFinderRoots((await getSullaFilesRootRegistry().stored()).filter(root => root.id !== id).map(root => root.path));
  }

  shutdown():void {
    this.stopped = true;
    for (const id of new Set([...this.watchers.keys(), ...this.scans.keys()])) this.removedRoots.add(id);
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
    this.failedFileStamps.clear();
    for (const timer of this.changedFileRescanTimers.values()) clearTimeout(timer);
    this.changedFileRescanTimers.clear();
    this.changedFileRescanDelays.clear();
    this.changedFileRescanSkippedRoots.clear();
    this.queuedRescans.clear();
  }

  private clearChangedFileRescan(id:string, resetDelay = false):void {
    const timer = this.changedFileRescanTimers.get(id);
    if (timer) clearTimeout(timer);
    this.changedFileRescanTimers.delete(id);
    if (resetDelay) this.changedFileRescanDelays.delete(id);
  }

  private scheduleChangedFileRescan(id:string, rootPath:string):void {
    if (this.stopped || this.removedRoots.has(id)) return;
    this.clearChangedFileRescan(id);
    const previous = this.changedFileRescanDelays.get(id) ?? 0;
    const delay = Math.min(previous ? previous * 2 : SullaFilesWatcherTrackedRoots.CHANGED_FILE_RESCAN_INITIAL_DELAY_MS,
      SullaFilesWatcherTrackedRoots.CHANGED_FILE_RESCAN_MAX_DELAY_MS);
    this.changedFileRescanDelays.set(id, delay);
    const timer = setTimeout(() => {
      if (this.changedFileRescanTimers.get(id) !== timer) return;
      this.changedFileRescanTimers.delete(id);
      if (this.stopped || this.removedRoots.has(id)) return;
      this.scanBrokeredRoot(id, rootPath).catch(error => console.warn(`[SullaFiles] tracked root ${ id } delayed scan failed:`, error));
    }, delay);
    timer.unref?.();
    this.changedFileRescanTimers.set(id, timer);
  }

  private clearFailedFiles(id:string):void {
    const prefix = `${ id }:`;

    for (const key of this.failedFileStamps.keys()) {
      if (key.startsWith(prefix)) this.failedFileStamps.delete(key);
    }
  }

  private static fsErrorCode(error:unknown):string | undefined {
    return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined;
  }

  private async inspectTrackedFile(absolute:string, selected:fs.Stats):Promise<{ file:fs.promises.FileHandle; info:fs.Stats; size:number; hash:string }> {
    const file = await fs.promises.open(absolute, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const [info, pathname] = await Promise.all([file.stat(), fs.promises.lstat(absolute)]);
      if (!info.isFile() || pathname.isSymbolicLink() || !pathname.isFile() || info.dev !== pathname.dev || info.ino !== pathname.ino ||
          info.dev !== selected.dev || info.ino !== selected.ino || info.size !== selected.size || info.mtimeMs !== selected.mtimeMs) {
        throw new TrackedFileChangedDuringScanError('Tracked file changed before it could be streamed');
      }
      if (!Number.isSafeInteger(info.size) || info.size > SullaFilesWatcherTrackedRoots.MAX_TRACKED_FILE_BYTES) {
        throw new Error('Tracked file exceeds the configured 16 GiB stream limit');
      }
      const digest = crypto.createHash('sha256');
      let total = 0;
      const stream = fs.createReadStream(absolute, { fd:file.fd, autoClose:false, start:0, highWaterMark:SullaFilesWatcherTrackedRoots.STREAM_CHUNK_BYTES });
      try {
        for await (const part of stream) {
          total += part.byteLength;
          if (total > SullaFilesWatcherTrackedRoots.MAX_TRACKED_FILE_BYTES) {
            throw new TrackedFileChangedDuringScanError('Tracked file grew while it was being hashed');
          }
          digest.update(part);
        }
      } finally { stream.destroy() }
      const [after, finalPath] = await Promise.all([file.stat(), fs.promises.lstat(absolute)]);
      if (total !== info.size || after.dev !== info.dev || after.ino !== info.ino || after.size !== info.size || after.mtimeMs !== info.mtimeMs ||
          finalPath.isSymbolicLink() || finalPath.dev !== info.dev || finalPath.ino !== info.ino) {
        throw new TrackedFileChangedDuringScanError('Tracked file changed while it was being hashed');
      }
      return { file, info, size:total, hash:digest.digest('hex') };
    } catch (error) {
      await file.close().catch(() => undefined);
      throw error;
    }
  }

  private async assertTrackedFileStable(absolute:string, file:fs.promises.FileHandle, expected:fs.Stats):Promise<void> {
    let after:fs.Stats;
    let pathname:fs.Stats;
    try {
      [after, pathname] = await Promise.all([file.stat(), fs.promises.lstat(absolute)]);
    } catch (error) {
      if (SullaFilesWatcherTrackedRoots.fsErrorCode(error) === 'ENOENT') {
        throw new TrackedFileChangedDuringScanError('Tracked file disappeared while it was being uploaded');
      }
      throw error;
    }
    if (pathname.isSymbolicLink() || !pathname.isFile() || after.dev !== expected.dev || after.ino !== expected.ino ||
        after.size !== expected.size || after.mtimeMs !== expected.mtimeMs || pathname.dev !== expected.dev || pathname.ino !== expected.ino) {
      throw new TrackedFileChangedDuringScanError('Tracked file changed while it was being uploaded');
    }
  }

  private scanBrokeredRoot(id:string, rootPath:string):Promise<void> {
    if (this.stopped || this.removedRoots.has(id)) return Promise.resolve();
    this.clearChangedFileRescan(id);
    const running = this.scans.get(id);
    if (running) { this.queuedRescans.add(id); return running }
    const scan = this.scanBrokeredRootNow(id, rootPath).finally(() => {
      if (this.scans.get(id) === scan) this.scans.delete(id);
      const changedFileWasSkipped = this.changedFileRescanSkippedRoots.delete(id);
      if (this.stopped || this.removedRoots.has(id)) {
        this.queuedRescans.delete(id);
        return;
      }
      if (this.queuedRescans.delete(id)) {
        this.scanBrokeredRoot(id, rootPath).catch(error => console.warn(`[SullaFiles] tracked root ${ id } scan failed:`, error));
      } else if (changedFileWasSkipped) {
        this.scheduleChangedFileRescan(id, rootPath);
      } else {
        this.changedFileRescanDelays.delete(id);
      }
    });
    this.scans.set(id, scan);
    return scan;
  }

  private async scanBrokeredRootNow(id:string, rootPath:string):Promise<void> {
    const roots = await this.context.rootStatuses();
    const root = roots.find(item => item.id === id);
    if (!root || root.paused) return;
    const state = async(state:'scanning' | 'idle' | 'error', pendingFiles = 0, lastError?:string) => {
      const response = await this.context.filesRequests.rawLocalRequest(`/v1/local/roots/${ encodeURIComponent(id) }/scan-state`, {
        method:'POST', body:JSON.stringify({ state, pendingFiles, lastError }),
      });
      if (!response.ok) throw new Error(`Files scan state failed (${ response.status })`);
    };
    let fingerprintsDirty = false;
    const persistFingerprints = async():Promise<void> => {
      if (!fingerprintsDirty) return;
      await SullaSettingsModel.set('sullaFilesRootFingerprints', Object.fromEntries(this.fingerprints), 'json');
      fingerprintsDirty = false;
    };
    const failures:string[] = [];
    const seenKeys = new Set<string>();
    let consecutiveFailures = 0;
    const recordFileFailure = (key:string, stamp:string, reason:string):void => {
      failures.push(reason);
      this.failedFileStamps.set(key, { stamp, reason });
      consecutiveFailures += 1;
      console.warn(`[SullaFiles] tracked root ${ id } file failed: ${ reason }`);
      if (consecutiveFailures >= SullaFilesWatcherTrackedRoots.MAX_CONSECUTIVE_FILE_FAILURES) {
        throw new Error(`Tracked folder scan aborted after ${ consecutiveFailures } consecutive file failures (last: ${ reason })`);
      }
    };
    try {
      await state('scanning');
      let count = 0;
      if (!this.fingerprintsLoaded) {
        const saved = await SullaSettingsModel.get('sullaFilesRootFingerprints', {});
        if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
          for (const [key, value] of Object.entries(saved)) if (typeof value === 'string') this.fingerprints.set(key, value);
        }
        this.fingerprintsLoaded = true;
      }
      const current = new Map<string, { size:number; current_version_id?:string }>();
      const query = new URLSearchParams({ collectionId: root.collectionId, path: '', trash: 'false' });
      for await (const rows of FilesListingPager.pages<{path:string;size:number;current_version_id?:string}>(url => this.context.requestFiles(url), '/v1/files', query)) {
        if (current.size + rows.length > 100_000) throw new Error('Tracked collection exceeds the 100,000-file reconciliation safety limit');
        for (const file of rows) current.set(file.path, file);
      }
      const walk = async(directory:string):Promise<void> => {
        let entries:fs.Dirent[];

        try {
          entries = await fs.promises.readdir(directory, { withFileTypes:true });
        } catch (error) {
          const code = SullaFilesWatcherTrackedRoots.fsErrorCode(error);

          if (directory !== rootPath && code === 'ENOENT') return;
          if (directory !== rootPath && (code === 'EACCES' || code === 'EPERM')) {
            const relativeDir = path.relative(rootPath, directory).split(path.sep).join('/');
            const key = `${ id }:${ relativeDir }`;

            seenKeys.add(key);
            recordFileFailure(key, 'unreadable-dir', `Could not read directory ${ relativeDir } (${ code })`);
            return;
          }
          throw error;
        }
        for (const entry of entries) {
          if (directory === rootPath && entry.name === '.in-progress') continue;
          const absolute = path.join(directory, entry.name);
          const relative = path.relative(rootPath, absolute).split(path.sep).join('/');
          if (ignored(relative, DEFAULT_IGNORES) || ignored(relative, root.exclusions) || isSensitiveTrackedPath(relative)) continue;
          if (entry.isSymbolicLink()) continue;
          if (entry.isDirectory()) { await walk(absolute); continue }
          if (!entry.isFile()) continue;
          if (++count > 100_000) throw new Error('Tracked folder exceeds the 100,000-file safety limit');
          if (count % 25 === 0) await state('scanning', count);
          const key = `${ id }:${ relative }`;
          let stat:fs.Stats;

          try {
            stat = await fs.promises.stat(absolute);
          } catch (error) {
            const code = SullaFilesWatcherTrackedRoots.fsErrorCode(error);

            if (code === 'ENOENT') continue;
            if (code === 'EACCES' || code === 'EPERM') {
              seenKeys.add(key);
              recordFileFailure(key, 'unreadable', `Could not stat ${ relative } (${ code })`);
              continue;
            }
            throw error;
          }
          seenKeys.add(key);
          const stamp = `${ stat.size }:${ stat.mtimeMs }`;
          const cachedFailure = this.failedFileStamps.get(key);

          if (cachedFailure?.stamp === stamp) {
            failures.push(cachedFailure.reason);
            continue;
          }
          if (cachedFailure && cachedFailure.stamp !== stamp) this.failedFileStamps.delete(key);
          if (stat.size > SullaFilesWatcherTrackedRoots.MAX_TRACKED_FILE_BYTES) {
            recordFileFailure(key, stamp, `${ relative } exceeds the configured 16 GiB stream limit`);
            continue;
          }
          const previous = this.fingerprints.get(key);
          const baseVersionId = previous?.split(':')[3];
          const remote = current.get(relative);
          if (previous?.startsWith(`${ stamp }:`) && Number(remote?.size) === stat.size) {
            consecutiveFailures = 0;
            continue;
          }
          let opened:{ file:fs.promises.FileHandle; info:fs.Stats; size:number; hash:string };
          try {
            opened = await this.inspectTrackedFile(absolute, stat);
          } catch (error) {
            const code = SullaFilesWatcherTrackedRoots.fsErrorCode(error);

            if (error instanceof TrackedFileChangedDuringScanError || code === 'ENOENT') {
              failures.push(`${ relative } changed during inspection and was skipped for a later scan`);
              this.changedFileRescanSkippedRoots.add(id);
              consecutiveFailures = 0;
              continue;
            }
            if (code === 'EACCES' || code === 'EPERM') {
              recordFileFailure(key, stamp, `Could not read ${ relative } (${ code })`);
              continue;
            }
            throw error;
          }
          try {
            const fingerprint = `${ stamp }:${ opened.hash }`;
            if (previous?.split(':')[2] === opened.hash && Number(remote?.size) === stat.size) {
              this.fingerprints.set(key, baseVersionId ? `${ fingerprint }:${ baseVersionId }` : fingerprint);
              fingerprintsDirty = true;
              consecutiveFailures = 0;
              continue;
            }
            if (remote && (!baseVersionId || remote.current_version_id !== baseVersionId)) {
              recordFileFailure(key, stamp, `Could not index ${ relative }: Files has no matching previously synced version; save a copy or reconcile the two versions`);
              continue;
            }
            const base = remote && baseVersionId ? `&baseVersionId=${ encodeURIComponent(baseVersionId) }` : '';
            const localStream = opened.size ? fs.createReadStream(absolute, { fd:opened.file.fd, autoClose:false, start:0, end:opened.size - 1, highWaterMark:SullaFilesWatcherTrackedRoots.STREAM_CHUNK_BYTES }) : Readable.from([]);
            try {
              const body = Readable.toWeb(localStream);
              const init = { method:'PUT', headers:{
                'content-type':trackedMime(relative), 'content-length':String(opened.size), 'x-sulla-content-hash':opened.hash,
              }, body, duplex:'half' } as RequestInit & { duplex:'half' };
              const response = await this.context.requestFiles(`/v1/files/upload?collectionId=${ encodeURIComponent(root.collectionId) }&path=${ encodeURIComponent(relative) }${ base }`, init);
              if (!response.ok) {
                const rawBody = await response.text().catch(() => '');
                const snippet = rawBody.replace(/\s+/g, ' ').trim().slice(0, SullaFilesWatcherTrackedRoots.MAX_ERROR_BODY_CHARS);
                const message = `Could not index ${ relative } (${ response.status })${ snippet ? `: ${ snippet }` : '' }`;

                if (SullaFilesWatcherTrackedRoots.PER_FILE_HTTP_STATUSES.has(response.status)) {
                  recordFileFailure(key, stamp, message);
                  continue;
                }
                throw new Error(message);
              }
              const saved = await response.json() as { current_version_id:string; source_hash?:string };
              // The server has committed these bytes. Keep its version id even
              // if the local path changed before the post-upload check; the next
              // scan must use this accepted version as its compare-and-swap base.
              this.fingerprints.set(key, `${ fingerprint }:${ saved.current_version_id }`);
              fingerprintsDirty = true;
              this.failedFileStamps.delete(key);
              current.set(relative, { size: opened.size, ...saved });
              if (saved.source_hash && saved.source_hash !== opened.hash) throw new Error(`Files returned a different content hash while indexing ${ relative }`);
              try {
                await this.assertTrackedFileStable(absolute, opened.file, opened.info);
              } catch (error) {
                if (!(error instanceof TrackedFileChangedDuringScanError)) throw error;
                failures.push(`${ relative } changed after Files accepted the upload; it was recorded and queued for a later scan`);
                this.changedFileRescanSkippedRoots.add(id);
                consecutiveFailures = 0;
                continue;
              }
              consecutiveFailures = 0;
            } finally { localStream.destroy() }
          } finally {
            await opened.file.close();
          }
        }
      };
      await walk(rootPath);
      const prefix = `${ id }:`;

      for (const key of this.failedFileStamps.keys()) {
        if (key.startsWith(prefix) && !seenKeys.has(key)) this.failedFileStamps.delete(key);
      }
      await persistFingerprints();
      if (failures.length > 0) {
        const summary = failures.length === 1
          ? failures[0]
          : `${ failures.length } files failed to index (first: ${ failures[0] })`;

        await state('error', 0, summary);
      } else {
        await state('idle', 0);
      }
      await this.context.refreshFinderBadges();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await state('error', 0, message).catch(() => undefined);
      throw error;
    } finally {
      await persistFingerprints().catch(persistError => console.warn(`[SullaFiles] failed to persist tracked root ${ id } fingerprints:`, persistError));
    }
  }
}
