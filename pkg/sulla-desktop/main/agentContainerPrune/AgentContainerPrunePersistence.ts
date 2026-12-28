// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { open, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { AgentContainerJobState } from './AgentContainerPruneTypes';
import type { AgentJobRepository } from '@pkg/agent/app/Repositories/AgentJobRepository';
import type { AgentContainerPruneLastResult } from './AgentContainerPruneTypes';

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

export interface AgentContainerPruneLastResultStorePort {
  read(): Promise<AgentContainerPruneLastResult | undefined>;
  save(result: AgentContainerPruneLastResult): Promise<void>;
}

/** Atomic JSON read model stored in Electron userData so it survives app restarts. */
export class AgentContainerPruneLastResultStore implements AgentContainerPruneLastResultStorePort {
  constructor(private readonly filePath: string) {}

  async read(): Promise<AgentContainerPruneLastResult | undefined> {
    try {
      const decoded: unknown = JSON.parse(await readFile(this.filePath, 'utf8'));
      return AgentContainerPruneLastResultStore.isResult(decoded) ? decoded : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      return undefined;
    }
  }

  async save(result: AgentContainerPruneLastResult): Promise<void> {
    const directory = path.dirname(this.filePath);
    const temporaryPath = `${ this.filePath }.${ process.pid }.${ Date.now() }.tmp`;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      await writeFile(temporaryPath, JSON.stringify(result), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await rename(temporaryPath, this.filePath);
    } finally {
      await unlink(temporaryPath).catch(() => undefined);
    }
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
