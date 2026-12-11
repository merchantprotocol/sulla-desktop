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
  SavedWorkspaceBundleRef,
  SavedWorkspaceLookup,
  WorkspaceBundleRestorer,
  WorkspaceGitStateReceiptReader,
  WorkspaceRepoCloner,
} from './AgentWorkspaceRestoreTypes';

export interface AgentWorkspaceRestorerDependencies {
  lookup:   SavedWorkspaceLookup;
  receipts: WorkspaceGitStateReceiptReader;
  cloner:   WorkspaceRepoCloner;
  /** Restores repos the record kept as local bundles; without it a record with bundles fails to restore. */
  bundles?: WorkspaceBundleRestorer;
  logger:   AgentWorkspaceRestoreLogger;
  now?:     () => number;
  /** Whole-restore budget; C3 requires the agent to continue in under 3 minutes. */
  restoreBudgetMs?: number;
}

type RestoreStep =
  | { kind: 'remote'; relativePath: string; request: RestoreRepoRequest }
  | { kind: 'bundle'; relativePath: string; bundle: SavedWorkspaceBundleRef };

interface RestorePlan {
  source:            'record' | 'receipt';
  steps:             RestoreStep[];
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
      if (!plan.steps.length) {
        throw new Error(`nothing restorable in the ${ plan.source }${ plan.lostWork?.skipped.length ? `: ${ plan.lostWork.skipped.join('; ') }` : '' }`);
      }
      const restored: RestoredRepo[] = [];
      for (const step of plan.steps) {
        const remaining = this.restoreBudgetMs - elapsed();
        if (remaining <= 0) throw new Error(`restore exceeded its ${ this.restoreBudgetMs }ms budget before ${ step.relativePath }`);
        const absolutePath = this.resolve(target.workspaceRoot, step.relativePath);
        const repoStartedAt = this.now();
        try {
          const repo = await this.runStep(target, step, absolutePath, remaining);
          restored.push(repo);
          this.dependencies.logger.info(`[WorkspaceRestore] ${ label } repo=${ repo.relativePath } branch=${ repo.branch } head=${ repo.head.slice(0, 12) } relation=${ repo.remoteRelation } source=${ repo.source ?? 'remote' } durationMs=${ this.now() - repoStartedAt }`);
        } catch (error) {
          throw new Error(`${ step.relativePath } (${ this.describe(step) }): ${ this.message(error) }`);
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

  private async runStep(target: AgentWorkspaceRestoreTarget, step: RestoreStep, absolutePath: string, timeoutMs: number): Promise<RestoredRepo> {
    if (step.kind === 'remote') {
      const repo = await this.dependencies.cloner.clone(target, step.request, absolutePath, timeoutMs);
      return { ...repo, source: 'remote' };
    }
    if (!this.dependencies.bundles) throw new Error('the saved bundle cannot be restored here (no bundle restorer is wired)');
    const repo = await this.dependencies.bundles.restore(target, step.bundle, absolutePath, timeoutMs);
    return { ...repo, source: 'bundle' };
  }

  private describe(step: RestoreStep): string {
    if (step.kind === 'remote') return `${ step.request.branch }${ step.request.commit ? ` @ ${ step.request.commit.slice(0, 12) }` : '' }`;
    return `bundle ${ step.bundle.branch } @ ${ (step.bundle.wipCommit ?? step.bundle.head).trim().slice(0, 12) }`;
  }

  /** The prompt notice for an outcome; undefined when the agent needs no notice. */
  noticeFor(outcome: AgentWorkspaceRestoreOutcome): string | undefined {
    switch (outcome.status) {
    case 'restored': {
      const repos = outcome.repos.map(repo => {
        const original = outcome.originalBranches?.[repo.relativePath];
        return `${ repo.relativePath } on ${ repo.branch } at ${ repo.head.slice(0, 12) }${
          original ? ` (your work was saved here from ${ original })` : '' }${
          repo.source === 'bundle' ? ' (from a local bundle: this work was never pushed, so push it when you can)' : '' }${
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
      const bundles = Array.isArray(record.bundles) ? record.bundles : [];
      const originalBranches = Object.fromEntries([...record.repos, ...bundles]
        .filter(repo => repo.originalBranch && repo.originalBranch !== repo.branch)
        .map(repo => [repo.relativePath, repo.originalBranch!]));
      return {
        source: 'record',
        steps:  [
          ...record.repos.map((repo): RestoreStep => ({
            kind: 'remote', relativePath: repo.relativePath,
            request: { relativePath: repo.relativePath, remoteUrl: repo.remoteUrl, branch: repo.branch, commit: (repo.wipCommit ?? repo.head).trim() },
          })),
          ...bundles.map((bundle): RestoreStep => ({ kind: 'bundle', relativePath: bundle.relativePath, bundle })),
        ],
        ...(Object.keys(originalBranches).length ? { originalBranches } : {}),
      };
    }
    const receipt = await this.dependencies.receipts.read(target.persistenceHash);
    if (!receipt || !receipt.length) return null;
    return this.planFromReceipt(target.workspaceRoot, receipt);
  }

  private planFromReceipt(workspaceRoot: string, repos: ReceiptRepo[]): RestorePlan {
    const lostWork: LostWorkSummary = { dirtyFiles: 0, unpushedCommits: 0, skipped: [] };
    const steps: RestoreStep[] = [];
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
      const relativePath = relative || '.';
      steps.push({ kind: 'remote', relativePath, request: { relativePath, remoteUrl: repo.remoteUrl, branch: upstreamBranch } });
    }
    return { source: 'receipt', steps, lostWork };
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

/** Why a launch is treated as the wake of an existing workspace. */
export type AgentWorkspaceResumeEvidence = 'caller' | 'record' | 'receipt' | 'none';

/**
 * Durable proof that a persistence hash belongs to an existing task: a
 * saved-workspace record (written before removal) or, failing that, the
 * git-state receipt the launcher writes at every container close. Both
 * survive app restarts, unlike any in-process flag. Never throws.
 */
export class AgentWorkspaceResumeEvidenceFinder {
  constructor(
    private readonly lookup: Pick<SavedWorkspaceLookup, 'find'>,
    private readonly receipts: WorkspaceGitStateReceiptReader,
    private readonly logger: AgentWorkspaceRestoreLogger,
  ) {}

  async find(persistenceHash: string): Promise<Exclude<AgentWorkspaceResumeEvidence, 'caller'>> {
    try {
      if (await this.lookup.find(persistenceHash)) return 'record';
      if (await this.receipts.read(persistenceHash)) return 'receipt';
    } catch (error) {
      this.logger.warn(`[WorkspaceRestore] resume evidence for ${ persistenceHash } unreadable; treating the launch as new: ${ String((error as Error)?.message ?? error).slice(0, 200) }`);
    }
    return 'none';
  }
}

/** The removal-gate steps of a wake (AgentWorkspaceRestoreWakeFlow implements them). */
export interface AgentWorkspaceWakeGateFlow {
  holdRemovalGate(persistenceHash: string): Promise<{ readonly contended: boolean; release(): Promise<void> }>;
  findRetained<T>(find: () => Promise<T>, removalWasInFlight: boolean): Promise<T>;
}

export interface AgentWorkspaceWakeInventory<T> {
  /** What the launch should do with the container: reuse it, or start fresh. */
  retained?:      T;
  /** True when a fresh container must get the saved workspace re-cloned into it. */
  restoreNeeded:  boolean;
}

/**
 * One launch's wake decision (C3 across restarts). A caller that says "this
 * is a wake" keeps today's path: hold the removal gate, inventory the
 * retained container, restore when it is gone. A caller that says "new"
 * (an in-process hint, lost on restart) is checked against durable evidence
 * for its persistence hash; with evidence and NO retained container, the same
 * gate and restore apply. A retained container the caller did not ask for is
 * never reused, so such launches otherwise behave exactly as before. Launches
 * with no evidence (brand-new tasks) never touch the gate or the inventory.
 */
export class AgentWorkspaceWakeSession {
  private hold?: { readonly contended: boolean; release(): Promise<void> };
  private evidenceKind: AgentWorkspaceResumeEvidence = 'none';

  constructor(
    private readonly flow: AgentWorkspaceWakeGateFlow,
    private readonly evidence: Pick<AgentWorkspaceResumeEvidenceFinder, 'find'>,
    private readonly logger: AgentWorkspaceRestoreLogger,
  ) {}

  get resumeEvidence(): AgentWorkspaceResumeEvidence { return this.evidenceKind }

  /** True when this launch is a wake (by the caller's word or by durable evidence). */
  get resuming(): boolean { return this.evidenceKind !== 'none' }

  /** True when the caller itself asked for recovery (today's semantics: reuse and notices). */
  get callerRequested(): boolean { return this.evidenceKind === 'caller' }

  async decide(callerRequested: boolean, persistenceHash: string | undefined): Promise<AgentWorkspaceResumeEvidence> {
    if (callerRequested) this.evidenceKind = 'caller';
    else if (persistenceHash) this.evidenceKind = await this.evidence.find(persistenceHash);
    else this.evidenceKind = 'none';
    if (!callerRequested && this.evidenceKind !== 'none') {
      this.logger.info(`[WorkspaceRestore] ${ persistenceHash } has a saved ${ this.evidenceKind }; treating this launch as a wake`);
    }
    return this.evidenceKind;
  }

  /**
   * Holds the removal gate (when there is a hash) and inventories the retained
   * container. Caller-requested wakes propagate inventory errors exactly as
   * before; evidence-only wakes treat any error or a retained container as
   * "start fresh like before, no restore".
   */
  async inventory<T>(persistenceHash: string | undefined, find: () => Promise<T | undefined>): Promise<AgentWorkspaceWakeInventory<T>> {
    if (!this.resuming) return { restoreNeeded: false };
    if (persistenceHash) this.hold = await this.flow.holdRemovalGate(persistenceHash);
    const contended = Boolean(this.hold?.contended);
    if (this.callerRequested) {
      const retained = await this.flow.findRetained(find, contended);
      return retained ? { retained, restoreNeeded: false } : { restoreNeeded: Boolean(persistenceHash) };
    }
    let retained: T | undefined;
    try {
      retained = await this.flow.findRetained(find, contended);
    } catch (error) {
      this.logger.warn(`[WorkspaceRestore] ${ persistenceHash } inventory failed on an evidence-only wake; starting fresh without restore: ${ String((error as Error)?.message ?? error).slice(0, 200) }`);
      await this.release();
      return { restoreNeeded: false };
    }
    if (retained) {
      // Not asked for: keep today's fresh-container launch and let go of the gate now.
      await this.release();
      return { restoreNeeded: false };
    }
    return { restoreNeeded: true };
  }

  async release(): Promise<void> {
    const hold = this.hold;
    this.hold = undefined;
    await hold?.release();
  }
}
