// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import path from 'node:path';

import type { HomeLeftoverJobLiveness, HomeLeftoverJobLivenessPort } from './repositories/HomeLeftoverJobLivenessRepository';
import type { VmStorageMaintenanceSettings } from './VmStorageMaintenanceSettings';
import {
  VmRetentionReceipts,
  type VmRetentionReceipt,
  type VmRetentionTask,
  type VmRetentionTaskContext,
  type VmRetentionTaskSchedule,
  type VmStorageRetentionLogger,
} from './VmStorageRetentionTypes';

/** The `fs/promises` subset the janitor uses; it never follows a symlink. */
export interface HostHomeLeftoverFileSystem {
  lstat(target: string): Promise<{ isDirectory(): boolean; isSymbolicLink(): boolean; isFile(): boolean; size: number; mtimeMs: number }>;
  readdir(target: string): Promise<string[]>;
  rm(target: string, options: { recursive: true; force: false }): Promise<void>;
}

export interface HostHomeLeftoverJanitorDependencies {
  homeDir: string;
  fs: HostHomeLeftoverFileSystem;
  jobs: HomeLeftoverJobLivenessPort;
  logger: VmStorageRetentionLogger;
  now?: () => number;
}

/** One candidate directory found under an exact pattern. */
interface HomeLeftoverCandidate {
  /** Path segments below the home directory, e.g. ['Sites', 'sulla', '.mdm-preview.x']. */
  segments: string[];
  jobId?: string;
}

interface HomeLeftoverMeasure {
  bytes: number;
  newestMtimeMs: number;
}

/**
 * Removes Sulla-owned leftovers from the Mac user's home directory on the one
 * existing maintenance timer, in the main process on the host. Only two exact
 * shapes are ever candidates:
 * - `~/Sites/sulla/.mdm-preview.*` build folders;
 * - `~/agent-job-<ms>-<n>-download` folders.
 * A candidate is removed only when nothing inside changed for the configured
 * idle time and, when its name carries an agent job id, the job registry says
 * that job is finished (running, parked, lost or unknown jobs are kept). The
 * directory and every parent below home must be real directories, never
 * symlinks; the tree is walked with lstat and nothing is followed.
 */
export class HostHomeLeftoverJanitorTask implements VmRetentionTask {
  readonly name = 'host-home-leftovers';
  readonly weight = 'light';

  private static readonly MDM_PREVIEW_PARENT = ['Sites', 'sulla'];
  private static readonly MDM_PREVIEW_NAME = /^\.mdm-preview\.[A-Za-z0-9][A-Za-z0-9._-]*$/;
  private static readonly JOB_DOWNLOAD_NAME = /^(agent-job-\d+-\d+)-download$/;
  private static readonly JOB_ID_IN_NAME = /agent-job-\d+-\d+/;

  private readonly now: () => number;

  constructor(private readonly dependencies: HostHomeLeftoverJanitorDependencies) {
    this.now = dependencies.now ?? Date.now;
  }

  schedule(settings: VmStorageMaintenanceSettings): VmRetentionTaskSchedule {
    return { enabled: settings.homeLeftoversEnabled, intervalMs: settings.maintenanceIntervalMs };
  }

  async run(context: VmRetentionTaskContext): Promise<VmRetentionReceipt> {
    if (!context.settings.homeLeftoversEnabled) return VmRetentionReceipts.skipped('home-leftovers-disabled');
    const home = path.resolve(this.dependencies.homeDir);
    if (!path.isAbsolute(home) || home === path.parse(home).root) return VmRetentionReceipts.skipped('home-dir-unsafe');

    const candidates = await this.findCandidates(home);
    if (!candidates.length) return VmRetentionReceipts.completed(0, ['candidates:0'], context.dryRun);

    const liveness = await this.readLiveness(candidates);
    const idleMs = context.settings.homeLeftoversMinIdleMs;
    const counts: Record<string, number> = {};
    let freed = 0;
    let removed = 0;

    for (const candidate of candidates) {
      if (context.signal?.aborted) {
        this.count(counts, 'aborted');
        break;
      }
      const target = path.join(home, ...candidate.segments);
      const keepReason = await this.keepReason(home, candidate, liveness);
      if (keepReason) {
        this.count(counts, keepReason);
        continue;
      }
      const measure = await this.measure(target);
      if (!measure) {
        this.count(counts, 'unreadable');
        continue;
      }
      if (this.now() - measure.newestMtimeMs < idleMs) {
        this.count(counts, 'recently-changed');
        continue;
      }
      if (context.dryRun) {
        this.dependencies.logger.info(`[dry-run] Would remove home leftover ${ target } (${ measure.bytes } bytes)`);
        freed += measure.bytes;
        removed += 1;
        continue;
      }
      await context.mutationGuard?.assertAllowed();
      // Re-check right before the delete so a symlink swapped in meanwhile is refused.
      if (await this.keepReason(home, candidate, liveness)) {
        this.count(counts, 'changed-before-remove');
        continue;
      }
      try {
        await this.dependencies.fs.rm(target, { recursive: true, force: false });
        freed += measure.bytes;
        removed += 1;
        this.dependencies.logger.info(`Removed home leftover ${ target } (${ measure.bytes } bytes)`);
      } catch (error) {
        this.count(counts, 'remove-failed');
        this.dependencies.logger.warn(`Could not remove home leftover ${ target }: ${ String(error) }`);
      }
    }

    const notes = [`${ context.dryRun ? 'would-remove' : 'removed' }:${ removed }`, ...Object.entries(counts).map(([reason, count]) => `kept-${ reason }:${ count }`)];
    return VmRetentionReceipts.completed(freed, notes, context.dryRun);
  }

  private async findCandidates(home: string): Promise<HomeLeftoverCandidate[]> {
    const candidates: HomeLeftoverCandidate[] = [];
    for (const name of await this.list(home)) {
      const match = HostHomeLeftoverJanitorTask.JOB_DOWNLOAD_NAME.exec(name);
      if (match) candidates.push({ segments: [name], jobId: match[1] });
    }
    const previewParent = HostHomeLeftoverJanitorTask.MDM_PREVIEW_PARENT;
    for (const name of await this.list(path.join(home, ...previewParent))) {
      if (!HostHomeLeftoverJanitorTask.MDM_PREVIEW_NAME.test(name)) continue;
      const jobId = HostHomeLeftoverJanitorTask.JOB_ID_IN_NAME.exec(name)?.[0];
      candidates.push({ segments: [...previewParent, name], ...(jobId ? { jobId } : {}) });
    }
    return candidates;
  }

  private async list(directory: string): Promise<string[]> {
    try {
      return await this.dependencies.fs.readdir(directory);
    } catch {
      return [];
    }
  }

  private async readLiveness(candidates: HomeLeftoverCandidate[]): Promise<Map<string, HomeLeftoverJobLiveness> | undefined> {
    const jobIds = candidates.flatMap(candidate => candidate.jobId ? [candidate.jobId] : []);
    if (!jobIds.length) return new Map();
    try {
      return await this.dependencies.jobs.liveness(jobIds);
    } catch (error) {
      this.dependencies.logger.warn(`Home leftover janitor could not read the job registry; keeping job folders: ${ String(error) }`);
      return undefined;
    }
  }

  /** Why a candidate must be kept, or undefined when it may be removed. */
  private async keepReason(home: string, candidate: HomeLeftoverCandidate, liveness: Map<string, HomeLeftoverJobLiveness> | undefined): Promise<string | undefined> {
    if (candidate.jobId) {
      const state = liveness?.get(candidate.jobId);
      if (state === 'live') return 'job-live';
      if (state !== 'finished') return 'job-unknown';
    }
    // Home and every segment down to the candidate must be a real directory.
    let current = home;
    for (const segment of ['', ...candidate.segments]) {
      if (segment) current = path.join(current, segment);
      if (path.relative(home, current).startsWith('..')) return 'outside-home';
      try {
        const stat = await this.dependencies.fs.lstat(current);
        if (stat.isSymbolicLink()) return 'symlink';
        if (!stat.isDirectory()) return 'not-directory';
      } catch {
        return 'missing';
      }
    }
    return undefined;
  }

  /** Total bytes and newest mtime of the whole tree, without following symlinks. */
  private async measure(root: string): Promise<HomeLeftoverMeasure | undefined> {
    const measure: HomeLeftoverMeasure = { bytes: 0, newestMtimeMs: 0 };
    const pending = [root];
    try {
      while (pending.length) {
        const current = pending.pop() as string;
        const stat = await this.dependencies.fs.lstat(current);
        measure.newestMtimeMs = Math.max(measure.newestMtimeMs, stat.mtimeMs);
        if (stat.isFile()) measure.bytes += stat.size;
        if (stat.isDirectory() && !stat.isSymbolicLink()) {
          for (const name of await this.dependencies.fs.readdir(current)) pending.push(path.join(current, name));
        }
      }
    } catch {
      return undefined;
    }
    return measure;
  }

  private count(counts: Record<string, number>, reason: string): void {
    counts[reason] = (counts[reason] ?? 0) + 1;
  }
}
