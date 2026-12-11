// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as path from 'node:path';

import type {
  AgentWorkspaceRestoreLogger,
  AgentWorkspaceRestoreOutcome,
  AgentWorkspaceRestoreTarget,
  LostWorkSummary,
  ReceiptRepo,
  RestoreRepoRequest,
  RestoredRepo,
  SavedWorkspaceLookup,
  WorkspaceGitStateReceiptReader,
  WorkspaceRepoCloner,
} from './AgentWorkspaceRestoreTypes';

export interface AgentWorkspaceRestorerDependencies {
  lookup:   SavedWorkspaceLookup;
  receipts: WorkspaceGitStateReceiptReader;
  cloner:   WorkspaceRepoCloner;
  logger:   AgentWorkspaceRestoreLogger;
  now?:     () => number;
  /** Whole-restore budget; C3 requires the agent to continue in under 3 minutes. */
  restoreBudgetMs?: number;
}

interface RestorePlan {
  source:            'record' | 'receipt';
  requests:          RestoreRepoRequest[];
  lostWork?:         LostWorkSummary;
  originalBranches?: Record<string, string>;
}

/**
 * Re-creates a removed agent workspace inside its freshly started container
 * (C3/C4). The saved-workspace record is the source of truth: each repository
 * is re-cloned at its pushed ref and verified at its saved HEAD or WIP
 * commit. Without a record (a manual `docker rm`), the git-state receipt
 * written at the container's last close is used instead: repos are re-cloned
 * at their upstream branch tip and the agent is told what was never pushed.
 * It never installs dependencies; reinstalling them stays the agent's job.
 */
export class AgentWorkspaceRestorer {
  static readonly DEFAULT_RESTORE_BUDGET_MS = 170_000;
  static readonly UNAVAILABLE_NOTICE = 'The previous container-local checkout is unavailable. Continue from your GitHub branch; do not assume the old working tree is available.';

  private readonly now: () => number;
  private readonly restoreBudgetMs: number;

  constructor(private readonly dependencies: AgentWorkspaceRestorerDependencies) {
    this.now = dependencies.now ?? Date.now;
    this.restoreBudgetMs = dependencies.restoreBudgetMs ?? AgentWorkspaceRestorer.DEFAULT_RESTORE_BUDGET_MS;
  }

  async restore(target: AgentWorkspaceRestoreTarget): Promise<AgentWorkspaceRestoreOutcome> {
    const startedAt = this.now();
    const elapsed = () => this.now() - startedAt;
    const label = `${ target.containerName } (${ target.persistenceHash })`;
    try {
      const plan = await this.plan(target);
      if (!plan) {
        this.dependencies.logger.warn(`[WorkspaceRestore] ${ label } workspace is gone and neither a saved-workspace record nor a git-state receipt exists durationMs=${ elapsed() }`);
        return { status: 'no-record', durationMs: elapsed() };
      }
      if (!plan.requests.length) {
        throw new Error(`nothing restorable in the ${ plan.source }${ plan.lostWork?.skipped.length ? `: ${ plan.lostWork.skipped.join('; ') }` : '' }`);
      }
      const restored: RestoredRepo[] = [];
      for (const request of plan.requests) {
        const remaining = this.restoreBudgetMs - elapsed();
        if (remaining <= 0) throw new Error(`restore exceeded its ${ this.restoreBudgetMs }ms budget before ${ request.relativePath }`);
        const absolutePath = this.resolve(target.workspaceRoot, request.relativePath);
        const repoStartedAt = this.now();
        try {
          const repo = await this.dependencies.cloner.clone(target, request, absolutePath, remaining);
          restored.push(repo);
          this.dependencies.logger.info(`[WorkspaceRestore] ${ label } repo=${ repo.relativePath } branch=${ repo.branch } head=${ repo.head.slice(0, 12) } relation=${ repo.remoteRelation } durationMs=${ this.now() - repoStartedAt }`);
        } catch (error) {
          throw new Error(`${ request.relativePath } (${ request.branch }${ request.commit ? ` @ ${ request.commit.slice(0, 12) }` : '' }): ${ this.message(error) }`);
        }
      }
      if (plan.source === 'record') {
        await this.dependencies.lookup.markRestored(target.persistenceHash).catch(error => {
          this.dependencies.logger.warn(`[WorkspaceRestore] ${ label } restored but could not mark the record restored: ${ this.message(error) }`);
        });
      }
      this.dependencies.logger.info(`[WorkspaceRestore] ${ label } restored source=${ plan.source } repos=${ restored.length } durationMs=${ elapsed() } dependencyInstall=none`);
      return {
        status: 'restored', source: plan.source, repos: restored, durationMs: elapsed(),
        ...(plan.lostWork ? { lostWork: plan.lostWork } : {}),
        ...(plan.originalBranches ? { originalBranches: plan.originalBranches } : {}),
      };
    } catch (error) {
      const reason = this.message(error);
      this.dependencies.logger.warn(`[WorkspaceRestore] ${ label } restore failed durationMs=${ elapsed() }: ${ reason }`);
      return { status: 'failed', reason, durationMs: elapsed() };
    }
  }

  /** The prompt notice for an outcome; undefined when the agent needs no notice. */
  noticeFor(outcome: AgentWorkspaceRestoreOutcome): string | undefined {
    switch (outcome.status) {
    case 'restored': {
      const repos = outcome.repos.map(repo => {
        const original = outcome.originalBranches?.[repo.relativePath];
        return `${ repo.relativePath } on ${ repo.branch } at ${ repo.head.slice(0, 12) }${
          original ? ` (your work was saved here from ${ original })` : '' }${
          repo.remoteRelation === 'advanced' ? ' (the remote branch had newer commits; checked out its tip)'
            : repo.remoteRelation === 'diverged' ? ' (the remote branch was rewritten; your saved commit is checked out and differs from origin)' : '' }`;
      }).join('; ');
      const lost = outcome.lostWork;
      const lostText = lost && (lost.dirtyFiles > 0 || lost.unpushedCommits > 0 || lost.skipped.length)
        ? ` Work that was never pushed is lost: ${ lost.unpushedCommits } unpushed commit(s) and ${ lost.dirtyFiles } uncommitted file(s)${
          lost.skipped.length ? `; not restored: ${ lost.skipped.join('; ') }` : '' }. Check the branch and redo anything missing.`
        : '';
      return `Your container was removed while you waited, and your workspace was re-cloned automatically from GitHub: ${ repos }. ` +
        `${ outcome.source === 'record' ? 'Any WIP commit is kept as a normal commit. ' : '' }` +
        `Installed dependencies and build output were not restored; reinstall them if you need them.${ lostText }`;
    }
    case 'no-record':
      return AgentWorkspaceRestorer.UNAVAILABLE_NOTICE;
    case 'failed':
      return `Automatic workspace restore failed: ${ outcome.reason }. ${ AgentWorkspaceRestorer.UNAVAILABLE_NOTICE }`;
    }
  }

  private async plan(target: AgentWorkspaceRestoreTarget): Promise<RestorePlan | null> {
    const record = await this.dependencies.lookup.find(target.persistenceHash);
    if (record) {
      if (record.persistenceHash !== target.persistenceHash) {
        throw new Error(`saved record belongs to ${ record.persistenceHash }, not ${ target.persistenceHash }`);
      }
      const originalBranches = Object.fromEntries(record.repos
        .filter(repo => repo.originalBranch && repo.originalBranch !== repo.branch)
        .map(repo => [repo.relativePath, repo.originalBranch!]));
      return {
        source:   'record',
        requests: record.repos.map(repo => ({
          relativePath: repo.relativePath, remoteUrl: repo.remoteUrl, branch: repo.branch, commit: (repo.wipCommit ?? repo.head).trim(),
        })),
        ...(Object.keys(originalBranches).length ? { originalBranches } : {}),
      };
    }
    const receipt = await this.dependencies.receipts.read(target.persistenceHash);
    if (!receipt || !receipt.length) return null;
    return this.planFromReceipt(target.workspaceRoot, receipt);
  }

  private planFromReceipt(workspaceRoot: string, repos: ReceiptRepo[]): RestorePlan {
    const lostWork: LostWorkSummary = { dirtyFiles: 0, unpushedCommits: 0, skipped: [] };
    const requests: RestoreRepoRequest[] = [];
    for (const repo of repos) {
      lostWork.dirtyFiles += Math.max(0, repo.dirtyFiles);
      lostWork.unpushedCommits += Math.max(0, repo.unpushedCommits);
      const relative = path.posix.relative(workspaceRoot, repo.path);
      if (!repo.path.startsWith('/') || relative === '..' || relative.startsWith('../') || path.posix.isAbsolute(relative)) {
        lostWork.skipped.push(`${ repo.path } (outside the workspace)`);
        continue;
      }
      const upstreamBranch = repo.upstream?.includes('/') ? repo.upstream.slice(repo.upstream.indexOf('/') + 1) : '';
      if (!upstreamBranch || !repo.remoteUrl) {
        lostWork.skipped.push(`${ relative || '.' } (branch ${ repo.branch ?? 'detached' } was never pushed)`);
        continue;
      }
      requests.push({ relativePath: relative || '.', remoteUrl: repo.remoteUrl, branch: upstreamBranch });
    }
    return { source: 'receipt', requests, lostWork };
  }

  private resolve(workspaceRoot: string, relativePath: string): string {
    const relative = relativePath.trim();
    const normalized = path.posix.normalize(relative === '' ? '.' : relative);
    if (path.posix.isAbsolute(normalized) || normalized === '..' || normalized.startsWith('../')) {
      throw new Error(`saved repository path ${ JSON.stringify(relativePath) } escapes the workspace`);
    }
    return normalized === '.' ? workspaceRoot : path.posix.join(workspaceRoot, normalized);
  }

  private message(error: unknown): string {
    return (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim().slice(0, 600);
  }
}
