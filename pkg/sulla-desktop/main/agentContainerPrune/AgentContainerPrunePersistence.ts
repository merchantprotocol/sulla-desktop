// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { open, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { AgentJobRepository } from '@pkg/agent/app/Repositories/AgentJobRepository';

import {
  DEFAULT_AGENT_CONTAINER_RECOVERY_BACKUP_INITIAL_BACKOFF_MS,
  DEFAULT_AGENT_CONTAINER_RECOVERY_BACKUP_MAX_BACKOFF_MS,
} from './AgentContainerPruneConfig';
import type {
  AgentContainerInventoryItem,
  AgentContainerJobState,
  AgentContainerPruneLastResult,
} from './AgentContainerPruneTypes';
import { StoppedAgentContainerRunAnswerCache } from './StoppedAgentContainerRunAnswerCache';

export interface AgentContainerJobRegistryPort {
  getTaskState(jobId: string, taskIndex: number): Promise<AgentContainerJobState>;
  /**
   * Durable state of the delegated task that owns a thread (a spawned tab lead's
   * `spawn-agent-*` thread). Absent = such containers stay job-state-unknown.
   */
  getTaskStateByThread?(threadId: string): Promise<AgentContainerJobState>;
  /**
   * Whether a top-level chat thread still owns a nonterminal delegated job. Throws when unknown.
   * Absent = chat containers stay state-unknown and are only removed once superseded.
   */
  hasActiveChildJob?(threadId: string): Promise<boolean>;
}

/** Reads durable Postgres state; confirmed missing job rows stay distinct from lookup failures. */
export class DurableAgentContainerJobRegistry implements AgentContainerJobRegistryPort {
  constructor(
    private readonly jobs: Pick<AgentJobRepository, 'job'> & Partial<Pick<AgentJobRepository, 'findByTaskThread' | 'openChildrenForThread'>>,
  ) {}

  /**
   * The same open-child count epic B's runtime-ownership probe and wait/park paths use
   * (AgentJobRepository.openChildrenForThread), so cleanup and liveness never disagree.
   */
  async hasActiveChildJob(threadId: string): Promise<boolean> {
    if (!this.jobs.openChildrenForThread || !threadId) throw new Error('chat thread activity is not readable');

    return (await this.jobs.openChildrenForThread(threadId)) > 0;
  }

  async getTaskStateByThread(threadId: string): Promise<AgentContainerJobState> {
    if (!this.jobs.findByTaskThread || !threadId) return { status: 'unknown' };
    const job = await this.jobs.findByTaskThread(threadId);
    if (!job) return { status: 'missing-job' };
    const task = job.tasks.find(candidate => candidate.threadId === threadId);
    if (!task || typeof job.status !== 'string' || typeof task.status !== 'string') return { status: 'unknown' };

    return { status: 'found', jobStatus: job.status, taskStatus: task.status };
  }

  async getTaskState(jobId: string, taskIndex: number): Promise<AgentContainerJobState> {
    const job = await this.jobs.job(jobId);
    if (!job) return { status: 'missing-job' };

    const task = job.tasks[taskIndex];
    if (!task || typeof job.status !== 'string' || typeof task.status !== 'string') return { status: 'unknown' };

    return { status: 'found', jobStatus: job.status, taskStatus: task.status };
  }
}

/** Atomic JSON file helper shared by persisted prune stores (0o700 dir, 0o600 temp + rename). */
class AtomicJsonFile {
  private writeSequence = 0;

  constructor(private readonly filePath: string) {}

  async read(): Promise<unknown> {
    try {
      return JSON.parse(await readFile(this.filePath, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      return undefined;
    }
  }

  async write(value: unknown): Promise<void> {
    const directory = path.dirname(this.filePath);
    const temporaryPath = `${ this.filePath }.${ process.pid }.${ Date.now() }.${ ++this.writeSequence }.tmp`;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      await writeFile(temporaryPath, JSON.stringify(value), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await rename(temporaryPath, this.filePath);
    } finally {
      await unlink(temporaryPath).catch(() => undefined);
    }
  }
}

export interface AgentContainerPruneLastResultStorePort {
  read(): Promise<AgentContainerPruneLastResult | undefined>;
  save(result: AgentContainerPruneLastResult): Promise<void>;
}

/** Atomic JSON read model stored in Electron userData so it survives app restarts. */
export class AgentContainerPruneLastResultStore implements AgentContainerPruneLastResultStorePort {
  private readonly file: AtomicJsonFile;

  constructor(filePath: string) {
    this.file = new AtomicJsonFile(filePath);
  }

  async read(): Promise<AgentContainerPruneLastResult | undefined> {
    const decoded = await this.file.read();
    return AgentContainerPruneLastResultStore.isResult(decoded) ? decoded : undefined;
  }

  async save(result: AgentContainerPruneLastResult): Promise<void> {
    await this.file.write(result);
  }

  private static isResult(value: unknown): value is AgentContainerPruneLastResult {
    if (!value || typeof value !== 'object') return false;
    const candidate = value as Partial<AgentContainerPruneLastResult>;

    return ['timer', 'pressure', 'manual'].includes(String(candidate.trigger)) &&
      ['timer', 'pressure'].includes(String(candidate.path)) &&
      ['completed', 'skipped-concurrent', 'failed'].includes(String(candidate.status)) &&
      typeof candidate.startedAt === 'string' && typeof candidate.finishedAt === 'string' &&
      Array.isArray(candidate.removed) && Array.isArray(candidate.planned) &&
      typeof candidate.skippedCounts === 'object' && candidate.skippedCounts !== null;
  }
}

export interface AgentContainerRecoveryBackupBackoffEntry {
  runKey: string;
  failures: number;
  lastFailedAtMs: number;
  nextRetryAtMs: number;
  reason: string;
}

export interface AgentContainerRecoveryBackupBackoffFailure extends AgentContainerRecoveryBackupBackoffEntry {
  /** True when the same failure reason was already recorded for this exact stopped container run. */
  alreadyLogged: boolean;
}

export interface AgentContainerRecoveryBackupBackoffPort {
  /** Active backoff entry for this stopped container run while `now < nextRetryAtMs`; resets if the run changed. */
  activeFor(container: AgentContainerInventoryItem): Promise<AgentContainerRecoveryBackupBackoffEntry | undefined>;
  /** Records a recovery-backup failure for this run, doubles the window up to max, and persists it. */
  recordFailure(container: AgentContainerInventoryItem, reason: string): Promise<AgentContainerRecoveryBackupBackoffFailure>;
  /** Clears persisted backoff for this container (for example once a backup succeeds). */
  clear(container: AgentContainerInventoryItem): Promise<void>;
}

/**
 * Persisted per-container-run exponential backoff for recovery-backup failures.
 * Keyed by container id with the stopped run key (`id|StartedAt|FinishedAt`), so a restart of the
 * app preserves the window while a restart of the container resets it immediately.
 */
export class AgentContainerRecoveryBackupBackoffStore implements AgentContainerRecoveryBackupBackoffPort {
  private readonly file: AtomicJsonFile;
  private entries?: Map<string, AgentContainerRecoveryBackupBackoffEntry>;
  private pending: Promise<void> = Promise.resolve();

  constructor(
    filePath: string,
    private readonly initialBackoffMs: number = DEFAULT_AGENT_CONTAINER_RECOVERY_BACKUP_INITIAL_BACKOFF_MS,
    private readonly maxBackoffMs: number = DEFAULT_AGENT_CONTAINER_RECOVERY_BACKUP_MAX_BACKOFF_MS,
    private readonly now: () => number = Date.now,
    private readonly maxEntries: number = 512,
  ) {
    this.file = new AtomicJsonFile(filePath);
  }

  activeFor(container: AgentContainerInventoryItem): Promise<AgentContainerRecoveryBackupBackoffEntry | undefined> {
    return this.serialize(async() => {
      const entries = await this.load();
      const entry = entries.get(container.id);
      if (!entry) return undefined;
      if (entry.runKey !== StoppedAgentContainerRunAnswerCache.runKey(container)) {
        entries.delete(container.id);
        await this.persist(entries);
        return undefined;
      }
      if (this.now() >= entry.nextRetryAtMs) return undefined;

      return { ...entry };
    });
  }

  recordFailure(container: AgentContainerInventoryItem, reason: string): Promise<AgentContainerRecoveryBackupBackoffFailure> {
    return this.serialize(async() => {
      const entries = await this.load();
      const runKey = StoppedAgentContainerRunAnswerCache.runKey(container);
      const normalizedReason = reason.slice(0, 300);
      const previous = entries.get(container.id);
      const sameRun = previous !== undefined && previous.runKey === runKey;
      const failures = sameRun ? previous.failures + 1 : 1;
      const alreadyLogged = sameRun && previous.reason === normalizedReason;
      const lastFailedAtMs = this.now();
      const entry: AgentContainerRecoveryBackupBackoffEntry = {
        runKey,
        failures,
        lastFailedAtMs,
        nextRetryAtMs: lastFailedAtMs + this.delayMs(failures),
        reason: normalizedReason,
      };
      entries.set(container.id, entry);
      this.evictOldest(entries);
      await this.persist(entries);

      return { ...entry, alreadyLogged };
    });
  }

  clear(container: AgentContainerInventoryItem): Promise<void> {
    return this.serialize(async() => {
      const entries = await this.load();
      if (!entries.delete(container.id)) return;
      await this.persist(entries);
    });
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = this.pending.then(work, work);
    this.pending = run.then(() => undefined, () => undefined);

    return run;
  }

  private async load(): Promise<Map<string, AgentContainerRecoveryBackupBackoffEntry>> {
    if (this.entries) return this.entries;
    const loaded = new Map<string, AgentContainerRecoveryBackupBackoffEntry>();
    const decoded = await this.file.read();
    if (decoded && typeof decoded === 'object') {
      const rawEntries = (decoded as { entries?: unknown }).entries;
      if (rawEntries && typeof rawEntries === 'object' && !Array.isArray(rawEntries)) {
        for (const [id, candidate] of Object.entries(rawEntries as Record<string, unknown>)) {
          if (id && AgentContainerRecoveryBackupBackoffStore.isEntry(candidate)) {
            loaded.set(id, { ...candidate });
          }
        }
      }
    }
    this.entries = loaded;

    return loaded;
  }

  private async persist(entries: Map<string, AgentContainerRecoveryBackupBackoffEntry>): Promise<void> {
    await this.file.write({ version: 1, entries: Object.fromEntries(entries) });
  }

  private delayMs(failures: number): number {
    const base = Math.max(1, this.initialBackoffMs);
    const max = Math.max(base, this.maxBackoffMs);
    const exponent = Math.min(Math.max(0, failures - 1), 30);

    return Math.min(max, base * (2 ** exponent));
  }

  private evictOldest(entries: Map<string, AgentContainerRecoveryBackupBackoffEntry>): void {
    const limit = Math.max(1, this.maxEntries);
    if (entries.size <= limit) return;
    const oldestFirst = [...entries.entries()].sort((left, right) => left[1].lastFailedAtMs - right[1].lastFailedAtMs);
    for (const [id] of oldestFirst) {
      if (entries.size <= limit) break;
      entries.delete(id);
    }
  }

  private static isEntry(value: unknown): value is AgentContainerRecoveryBackupBackoffEntry {
    if (!value || typeof value !== 'object') return false;
    const candidate = value as Partial<AgentContainerRecoveryBackupBackoffEntry>;

    return typeof candidate.runKey === 'string' && candidate.runKey.length > 0 &&
      Number.isSafeInteger(candidate.failures) && Number(candidate.failures) >= 1 &&
      typeof candidate.lastFailedAtMs === 'number' && Number.isFinite(candidate.lastFailedAtMs) &&
      typeof candidate.nextRetryAtMs === 'number' && Number.isFinite(candidate.nextRetryAtMs) &&
      typeof candidate.reason === 'string';
  }
}

export interface AgentContainerPruneExecutionLockPort {
  tryAcquire(): Promise<boolean>;
  release(): Promise<void>;
}

/** Cross-instance single-flight guard shared by the scheduled pass and desktop-local manual tool. */
export class FileAgentContainerPruneExecutionLock implements AgentContainerPruneExecutionLockPort {
  private handle?: Awaited<ReturnType<typeof open>>;

  constructor(private readonly filePath: string) {}

  async tryAcquire(): Promise<boolean> {
    if (this.handle) return false;
    await mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    try {
      this.handle = await open(this.filePath, 'wx', 0o600);
      await this.handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
      return true;
    } catch (error) {
      await this.release();
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (!(await this.removeDeadOwnerLock())) return false;

      try {
        this.handle = await open(this.filePath, 'wx', 0o600);
        await this.handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
        return true;
      } catch (retryError) {
        await this.release();
        if ((retryError as NodeJS.ErrnoException).code === 'EEXIST') return false;
        throw retryError;
      }
    }
  }

  async release(): Promise<void> {
    const owned = this.handle;
    if (!owned) return;
    this.handle = undefined;
    await owned.close().catch(() => undefined);
    await unlink(this.filePath).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    });
  }

  private async removeDeadOwnerLock(): Promise<boolean> {
    try {
      const lock = JSON.parse(await readFile(this.filePath, 'utf8')) as { pid?: unknown };
      if (!Number.isSafeInteger(lock.pid) || Number(lock.pid) <= 0) {
        const details = await stat(this.filePath);
        if (Date.now() - details.mtimeMs < 5 * 60_000) return false;
      } else {
        try {
          process.kill(Number(lock.pid), 0);
          return false;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return false;
        }
      }
      await unlink(this.filePath);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
      return false;
    }
  }
}
