// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { BaseThreadState } from '../../nodes/Graph';
import type { ThreadStateLogger } from './ThreadStateRepository';

export const THREAD_STATE_TTL_SECONDS = 3600;
export const CHECKPOINT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_RUNTIME_CHECKPOINT_SWEEP_FILES = 64;
const MAX_RUNTIME_CHECKPOINT_SWEEP_FOLDERS = 8;
const RUNTIME_CHECKPOINT_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

/** Immutable payloads. A pathname is never evidence that a checkpoint is current. */
export class FileThreadCheckpointRepository {
  private lastRuntimeSweepAt = Number.NEGATIVE_INFINITY;
  private sweepTask?: Promise<void>;
  private startupSweepTask?: Promise<void>;
  private runtimeSweepFolder = '';
  private readonly runtimeSweepFiles = new Map<string, string>();

  constructor(
    private readonly directory: () => string,
    private readonly now: () => number = Date.now,
    private readonly logger: ThreadStateLogger = console,
    private readonly monotonicNow: () => number = () => performance.now(),
    private readonly scheduleRuntimeSweep: (sweep: () => Promise<void>) => Promise<void> =
      sweep => new Promise<void>(resolve => setImmediate(resolve)).then(sweep),
  ) {}

  private folder(thread: string): string {
    return path.join(this.directory(), createHash('sha256').update(thread).digest('hex'));
  }

  async write(thread: string, json: string): Promise<string> {
    const id = randomUUID();
    const folder = this.folder(thread);
    const file = path.join(folder, id + '.json');
    const tmp = file + '.tmp';
    await fs.promises.mkdir(folder, { recursive: true, mode: 0o700 });
    try {
      await fs.promises.writeFile(tmp, json, { flag: 'wx', mode: 0o600, flush: true });
      await fs.promises.rename(tmp, file);
      return id;
    } finally {
      await fs.promises.rm(tmp, { force: true });
    }
  }

  async read(thread: string, id: unknown): Promise<BaseThreadState> {
    if (typeof id !== 'string' || !CHECKPOINT_ID.test(id)) throw new Error('Invalid checkpoint pointer');
    const state = JSON.parse(await fs.promises.readFile(path.join(this.folder(thread), id + '.json'), 'utf8'));
    if (state?.metadata?.threadId !== thread || !Array.isArray(state.messages)) throw new Error('Invalid checkpoint payload');
    return state;
  }

  // Called only after SETEX succeeds, in the same per-thread queue as saves and loads.
  async published(thread: string, id?: string, replacedId?: string, ttlSeconds = THREAD_STATE_TTL_SECONDS): Promise<void> {
    const folder = this.folder(thread);
    try {
      if (id) {
        const time = new Date(this.now());
        await fs.promises.utimes(path.join(folder, id + '.json'), time, time);
      }
    } catch (err) {
      if (!['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) {
        this.logger.error('[ThreadStateStore] Published checkpoint housekeeping failed');
      }
    }

    if (replacedId && replacedId !== id) await this.remove(thread, replacedId);
    this.opportunisticSweep(ttlSeconds);
  }

  async remove(thread: string, id?: string): Promise<void> {
    if (!id || !CHECKPOINT_ID.test(id)) return;
    try {
      await fs.promises.unlink(path.join(this.folder(thread), id + '.json'));
    } catch (err) {
      if (!['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) {
        this.logger.error('[ThreadStateStore] Published checkpoint housekeeping failed');
      }
    }
  }

  async sweep(ttlSeconds: number): Promise<void> {
    if (this.startupSweepTask) return this.startupSweepTask;
    const pendingSweep = this.sweepTask;
    const task = (async() => {
      if (pendingSweep) await pendingSweep;
      await this.runStartupSweep(ttlSeconds);
    })();
    this.startupSweepTask = task;
    this.sweepTask = task;
    try { await task } finally {
      if (this.startupSweepTask === task) this.startupSweepTask = undefined;
      if (this.sweepTask === task) this.sweepTask = undefined;
    }
  }

  private async runStartupSweep(ttlSeconds: number): Promise<void> {
    const cutoff = this.now() - 2 * ttlSeconds * 1000;
    try {
      await this.sweepDirectory(this.directory(), cutoff, true);
    } catch (err) { this.logSweepFailure(err) }
  }

  private opportunisticSweep(ttlSeconds: number): void {
    const now = this.monotonicNow();
    if (this.sweepTask || now - this.lastRuntimeSweepAt < RUNTIME_CHECKPOINT_SWEEP_INTERVAL_MS) return;

    let task: Promise<void>;
    try {
      task = this.scheduleRuntimeSweep(() => this.runRuntimeSweep(ttlSeconds));
    } catch (err) {
      try { this.logSweepFailure(err) } catch { /* Housekeeping must not affect publication. */ }
      return;
    }
    this.lastRuntimeSweepAt = now;
    this.sweepTask = task;
    void task.then(
      () => this.finishRuntimeSweep(task),
      err => this.finishRuntimeSweep(task, err),
    ).catch(() => this.finishRuntimeSweep(task));
  }

  private finishRuntimeSweep(task: Promise<void>, err?: unknown): void {
    if (err !== undefined) {
      try { this.logSweepFailure(err) } catch { /* Housekeeping must not affect publication. */ }
    }
    if (this.sweepTask === task) this.sweepTask = undefined;
  }

  /**
   * A bounded, opportunistic pass revisits only a few thread folders/files per
   * published checkpoint. The 2x-TTL age gate keeps any Redis-live head (whose
   * mtime is refreshed after SETEX) out of the deletion window.
   */
  private async runRuntimeSweep(ttlSeconds: number): Promise<void> {
    const cutoff = this.now() - 2 * ttlSeconds * 1000;
    const root = this.directory();
    try {
      const folders = (await fs.promises.readdir(root, { withFileTypes: true }))
        .filter(entry => entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name))
        .map(entry => entry.name)
        .sort();
      if (folders.length === 0) {
        this.runtimeSweepFolder = '';
        this.runtimeSweepFiles.clear();
        return;
      }

      const currentFolders = new Set(folders);
      for (const folder of this.runtimeSweepFiles.keys()) {
        if (!currentFolders.has(folder)) this.runtimeSweepFiles.delete(folder);
      }

      const nextFolder = folders.findIndex(name => name > this.runtimeSweepFolder);
      let folderIndex = nextFolder < 0 ? 0 : nextFolder;
      let visitedFolders = 0;
      let visitedFiles = 0;

      while (visitedFolders < folders.length && visitedFolders < MAX_RUNTIME_CHECKPOINT_SWEEP_FOLDERS && visitedFiles < MAX_RUNTIME_CHECKPOINT_SWEEP_FILES) {
        const folderName = folders[folderIndex];
        const entries = (await fs.promises.readdir(path.join(root, folderName), { withFileTypes: true }))
          .filter(entry => entry.isFile() && this.isPayloadOrTemporaryFile(entry.name))
          .map(entry => entry.name)
          .sort();
        const lastFile = this.runtimeSweepFiles.get(folderName);
        const nextFile = lastFile ? entries.findIndex(name => name > lastFile) : 0;
        let fileIndex = nextFile < 0 ? entries.length : nextFile;

        for (; fileIndex < entries.length && visitedFiles < MAX_RUNTIME_CHECKPOINT_SWEEP_FILES; fileIndex++, visitedFiles++) {
          const name = entries[fileIndex];
          this.runtimeSweepFiles.set(folderName, name);
          const file = path.join(root, folderName, name);
          try {
            if ((await fs.promises.lstat(file)).mtimeMs < cutoff) await fs.promises.unlink(file);
          } catch (err) { this.logSweepFailure(err) }
        }

        if (fileIndex < entries.length) {
          this.runtimeSweepFolder = folderName;
          return;
        }
        this.runtimeSweepFiles.delete(folderName);
        folderIndex = (folderIndex + 1) % folders.length;
        visitedFolders++;
        this.runtimeSweepFolder = folderName;
      }

      if (visitedFolders >= folders.length) {
        this.runtimeSweepFolder = '';
        this.runtimeSweepFiles.clear();
      }
    } catch (err) { this.logSweepFailure(err) }
  }

  private isPayloadOrTemporaryFile(name: string): boolean {
    const id = name.endsWith('.json.tmp') ? name.slice(0, -9) : name.endsWith('.json') ? name.slice(0, -5) : '';
    return Boolean(id && CHECKPOINT_ID.test(id));
  }

  private async sweepDirectory(dir: string, cutoff: number, root: boolean): Promise<void> {
    for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      try {
        if (root && entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name)) {
          await this.sweepDirectory(file, cutoff, false);
        } else if (entry.isFile()) {
          const owned = root
            ? /^[a-f0-9]{64}\.json(?:\.[a-f0-9-]{36}\.tmp)?$/.test(entry.name)
            : this.isPayloadOrTemporaryFile(entry.name);
          if (owned && (await fs.promises.lstat(file)).mtimeMs < cutoff) await fs.promises.unlink(file);
        }
      } catch (err) { this.logSweepFailure(err) }
    }
  }

  private logSweepFailure(err: unknown): void {
    if (!['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) {
      this.logger.error('[ThreadStateStore] Could not sweep checkpoint storage');
    }
  }
}
