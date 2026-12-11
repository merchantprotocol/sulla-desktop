// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as path from 'node:path';

import type {
  DependencyReclaimContainerExecPort,
  DependencyReclaimGuestCommandPort,
  DependencyReclaimLogger,
  DependencyReclaimOptions,
  DependencyReclaimResult,
  DependencyReclaimTarget,
  DependencyReclaimer,
} from './AgentDependencyReclaimTypes';
import { DependencyReclaimShellScript } from './DependencyReclaimShellScript';

export type {
  DependencyReclaimer,
  DependencyReclaimResult,
  DependencyReclaimTarget,
  DependencyReclaimOptions,
} from './AgentDependencyReclaimTypes';

/**
 * Deletes git-ignored dependency and build output (node_modules, .venv, dist, ...) from one agent
 * container's workspace, keeping the checkout and any uncommitted or unpushed work. A running
 * container is handled by ONE in-container script that runs the busy guard and the deletes
 * together, so an install cannot start between the check and the delete. A stopped container is
 * handled through its overlay writable layer on the VM (no processes can be busy there).
 * It never throws: failures come back as `skippedReason: 'error'`.
 */
export class AgentDependencyReclaimer implements DependencyReclaimer {
  static readonly DEFAULT_TIMEOUT_MS = 120_000;
  static readonly WORKSPACE_DIR_NAME = 'workspace';

  constructor(
    private readonly containerExec: DependencyReclaimContainerExecPort,
    private readonly guestCommand: DependencyReclaimGuestCommandPort,
    private readonly logger: DependencyReclaimLogger,
    /** VM roots a directory target must never be inside (the conversations dir holds provider homes). */
    private readonly forbiddenRoots: string[] = [],
    private readonly script = new DependencyReclaimShellScript(),
    private readonly timeoutMs = AgentDependencyReclaimer.DEFAULT_TIMEOUT_MS,
    /** Where the in-container busy guard reads process command lines. */
    private readonly procRoot = '/proc',
  ) {}

  async reclaim(target: DependencyReclaimTarget, options: DependencyReclaimOptions = {}): Promise<DependencyReclaimResult> {
    const label = this.labelOf(target);
    const root = target.kind === 'container' ? target.workspaceRoot : target.directory;
    const refusal = this.refusal(target, root);
    if (refusal) {
      this.logger.warn(`[AgentDependencyReclaim] ${ label } skipped: ${ refusal }`);
      return { bytesFreed: 0, removedPaths: [], skippedReason: 'unavailable', error: refusal };
    }
    const cutoffSec = options.idleCutoffMs === undefined ? 0 : Math.max(1, Math.floor(options.idleCutoffMs / 1000));
    const budgetMs = this.budgetOf(options);
    // `timeout` inside gets a little less than our own deadline so the script reports before we give up.
    const argv = this.script.argv(root, cutoffSec, target.kind === 'container', this.scriptSecondsFor(budgetMs), this.procRoot);
    let stdout: string;
    try {
      stdout = await this.withDeadline(target.kind === 'container'
        ? this.containerExec.exec(target.containerName, argv, budgetMs)
        : this.guestCommand.run(argv, budgetMs), budgetMs);
    } catch (error) {
      const message = ((error as Error)?.message ?? String(error)).slice(0, 300);
      this.logger.warn(`[AgentDependencyReclaim] ${ label } failed: ${ message }`);
      return { bytesFreed: 0, removedPaths: [], skippedReason: 'error', error: message };
    }
    return this.resultOf(label, this.script.parse(stdout));
  }

  private resultOf(label: string, report: ReturnType<DependencyReclaimShellScript['parse']>): DependencyReclaimResult {
    const bytesFreed = report.removed.reduce((sum, item) => sum + item.bytes, 0);
    const result: DependencyReclaimResult = {
      bytesFreed,
      removedPaths: report.removed.map(item => item.path),
      ...(report.skipped.length ? { skippedPaths: report.skipped } : {}),
      ...(report.newestActivitySec ? { newestActivityMs: report.newestActivitySec * 1000 } : {}),
    };
    if (report.busyProcesses.length) {
      result.skippedReason = 'busy';
      result.busyProcesses = report.busyProcesses;
      this.logger.info(`[AgentDependencyReclaim] ${ label } skipped: install/test/build running (${ report.busyProcesses.slice(0, 3).join('; ') })`);
    } else if (report.errors.length) {
      result.skippedReason = 'error';
      result.error = report.errors.join('; ');
      this.logger.warn(`[AgentDependencyReclaim] ${ label } skipped: ${ result.error }`);
    } else if (report.unavailable) {
      result.skippedReason = 'unavailable';
      this.logger.info(`[AgentDependencyReclaim] ${ label } skipped: no workspace`);
    } else if (report.recentActivity) {
      result.skippedReason = 'recent-activity';
      this.logger.info(`[AgentDependencyReclaim] ${ label } skipped: deps written at ${ new Date(report.newestActivitySec * 1000).toISOString() }`);
    } else {
      this.logger.info(`[AgentDependencyReclaim] ${ label } freed=${ bytesFreed } bytes removed=${ result.removedPaths.length } kept=${ report.skipped.length }`);
    }
    return result;
  }

  private refusal(target: DependencyReclaimTarget, root: string): string | undefined {
    if (!root.startsWith('/') || path.posix.normalize(root) !== root || root === '/') return `workspace root ${ root } is not a normalized absolute path`;
    if (path.posix.basename(root) !== AgentDependencyReclaimer.WORKSPACE_DIR_NAME) return `workspace root ${ root } is not a workspace directory`;
    if (target.kind === 'container' && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(target.containerName)) return `invalid container name ${ target.containerName }`;
    if (target.kind === 'directory') {
      for (const forbidden of this.forbiddenRoots) {
        const base = path.posix.resolve(forbidden);
        if (root === base || root.startsWith(`${ base }/`)) return `${ root } is inside protected ${ base }`;
      }
    }
    return undefined;
  }

  /** The caller's budget when it is shorter than our own timeout. */
  private budgetOf(options: DependencyReclaimOptions): number {
    const requested = options.budgetMs;
    if (requested === undefined || !Number.isFinite(requested)) return this.timeoutMs;
    return Math.max(1_000, Math.min(this.timeoutMs, Math.floor(requested)));
  }

  /** Seconds for the script's own `timeout`: 2 s under the budget (1 s floor) so it ends first. */
  private scriptSecondsFor(budgetMs: number): number {
    return Math.max(1, Math.floor(budgetMs / 1000) - 2);
  }

  private labelOf(target: DependencyReclaimTarget): string {
    return target.label ?? (target.kind === 'container' ? target.containerName : target.directory);
  }

  private withDeadline<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`dependency reclaim timed out after ${ timeoutMs } ms`)), timeoutMs);
      (timer as { unref?: () => void }).unref?.();
    });
    work.catch(() => {});
    return Promise.race([work, deadline]).finally(() => { if (timer) clearTimeout(timer) });
  }
}
