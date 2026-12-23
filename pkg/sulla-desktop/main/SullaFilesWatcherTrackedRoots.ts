// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { FilesListingPager } from '../agent/files/FilesListingPager';
import { sullaAppGroupDefaultsDomain } from './sullaAppGroup';
import { SullaSettingsModel } from '@pkg/agent/database/models/SullaSettingsModel';
import { spawnFile } from '@pkg/utils/childProcess';
import Logging from '@pkg/utils/logging';
import { UseCasePackageIdentity } from './UseCasePackageActivationRetrier';
import { DEFAULT_IGNORES, ignored, isSensitiveTrackedPath, trackedMime, type SullaFilesRootStatus } from './SullaFilesWatcherSupport';
import type { SullaFilesWatcherRequestService } from './SullaFilesWatcherRequestService';

const console = Logging.background;

export interface SullaFilesTrackedRoot {
  id:string; name:string; path:string; syncMode:'local' | 'server'; paused:boolean; exclusions:string[];
}

export class SullaFilesWatcherTrackedRoots {
  private static readonly MAX_CONSECUTIVE_FILE_FAILURES = 25;
  private static readonly PER_FILE_HTTP_STATUSES = new Set([400, 409, 412, 413, 422, 428]);
  private static readonly MAX_ERROR_BODY_CHARS = 240;
  private static readonly MAX_TRACKED_FILE_BYTES = 2 * 1024 * 1024 * 1024;

  private readonly watchers = new Map<string, fs.FSWatcher>();
  private readonly fingerprints = new Map<string, string>();
  private readonly failedFileStamps = new Map<string, { stamp:string; reason:string }>();
  private readonly scans = new Map<string, Promise<void>>();
  private readonly queuedRescans = new Set<string>();
  private fingerprintsLoaded = false;

  constructor(private readonly context:{
    filesRequests:SullaFilesWatcherRequestService;
    rootStatuses:() => Promise<SullaFilesRootStatus[]>;
    requestFiles:(endpoint:string, init?:RequestInit) => Promise<Response>;
    refreshFinderBadges:() => Promise<void>;
    clearBadge:(rootId:string) => void;
    onUseCasePackageChanged?:(collectionId:string, identity:UseCasePackageIdentity) => Promise<void>;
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
    this.watchers.get(id)?.close();
    this.watchers.delete(id);
    this.clearFailedFiles(id);
    this.context.clearBadge(id);
    const { getSullaFilesRootRegistry } = await import('./sullaFilesRootRegistry');
    await this.configureFinderRoots((await getSullaFilesRootRegistry().stored()).filter(root => root.id !== id).map(root => root.path));
  }

  shutdown():void {
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
    this.failedFileStamps.clear();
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

  private scanBrokeredRoot(id:string, rootPath:string):Promise<void> {
    const running = this.scans.get(id);
    if (running) { this.queuedRescans.add(id); return running }
    const scan = this.scanBrokeredRootNow(id, rootPath).finally(() => {
      if (this.scans.get(id) === scan) this.scans.delete(id);
      if (this.queuedRescans.delete(id)) this.scanBrokeredRoot(id, rootPath).catch(error => console.warn(`[SullaFiles] tracked root ${ id } scan failed:`, error));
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
            recordFileFailure(key, stamp, `${ relative } exceeds the 2 GB tracked-file limit`);
            continue;
          }
          const previous = this.fingerprints.get(key);
          const baseVersionId = previous?.split(':')[3];
          const remote = current.get(relative);
          if (previous?.startsWith(`${ stamp }:`) && Number(remote?.size) === stat.size) {
            consecutiveFailures = 0;
            continue;
          }
          let bytes:Awaited<ReturnType<typeof fs.promises.readFile>>;

          try {
            bytes = await fs.promises.readFile(absolute);
          } catch (error) {
            const code = SullaFilesWatcherTrackedRoots.fsErrorCode(error);

            if (code === 'ENOENT') continue;
            if (code === 'EACCES' || code === 'EPERM') {
              recordFileFailure(key, stamp, `Could not read ${ relative } (${ code })`);
              continue;
            }
            throw error;
          }
          const fingerprint = `${ stamp }:${ crypto.createHash('sha256').update(bytes).digest('hex') }`;
          if (previous?.split(':')[2] === fingerprint.split(':').pop() && Number(remote?.size) === stat.size) {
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
          const response = await this.context.requestFiles(`/v1/files/upload?collectionId=${ encodeURIComponent(root.collectionId) }&path=${ encodeURIComponent(relative) }${ base }`, {
            method:'PUT', headers:{ 'content-type': trackedMime(relative) }, body:bytes,
          });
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
          const saved = await response.json() as { current_version_id:string };
          this.fingerprints.set(key, `${ fingerprint }:${ saved.current_version_id }`);
          fingerprintsDirty = true;
          this.failedFileStamps.delete(key);
          consecutiveFailures = 0;
          current.set(relative, { size: stat.size, ...saved });
          const useCase = UseCasePackageIdentity.fromPath(relative);
          if (useCase) {
            const activation = this.context.onUseCasePackageChanged?.(root.collectionId, useCase);
            void activation?.catch(() => {
              console.warn(`[UseCases] watcher activation failed for ${ useCase.key }; a package retry is scheduled`);
            });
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
