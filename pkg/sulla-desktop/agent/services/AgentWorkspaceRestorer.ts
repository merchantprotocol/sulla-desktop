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
  WorkspaceRepoRestoreResult,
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
  | { kind: 'remote'; relativePath: string; originalAbsolutePath?: string; savedSha: string; request: RestoreRepoRequest }
  | { kind: 'bundle'; relativePath: string; originalAbsolutePath?: string; savedSha: string; bundle: SavedWorkspaceBundleRef };

interface RestorePlan {
  source:            'record' | 'receipt';
  steps:             RestoreStep[];
  lostWork?:         LostWorkSummary;
  originalBranches?: Record<string, string>;
  extraPushedBranches?: string[];
  savedStashEntries?: string[];
}

interface PushedBranchNotice {
  ref: string;
  display: string;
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
      const repoResults: WorkspaceRepoRestoreResult[] = [];
      for (const step of plan.steps) {
        const remaining = this.restoreBudgetMs - elapsed();
        const repoStartedAt = this.now();
        try {
          if (remaining <= 0) throw new Error(`restore exceeded its ${ this.restoreBudgetMs }ms budget before ${ step.relativePath }`);
          const absolutePath = this.resolve(target.workspaceRoot, step);
          const repo = await this.runStep(target, step, absolutePath, remaining);
          restored.push(repo);
          repoResults.push({
            relativePath: step.relativePath,
            branch:       this.branchFor(step),
            sha:          step.savedSha,
            status:       'restored',
            restoredHead: repo.head,
            remoteRelation: repo.remoteRelation,
            source:       repo.source,
          });
          this.dependencies.logger.info(`[WorkspaceRestore] ${ label } repo=${ repo.relativePath } branch=${ repo.branch } head=${ repo.head.slice(0, 12) } relation=${ repo.remoteRelation } source=${ repo.source ?? 'remote' } durationMs=${ this.now() - repoStartedAt }`);
        } catch (error) {
          const reason = this.message(error);
          repoResults.push({ relativePath: step.relativePath, branch: this.branchFor(step), sha: step.savedSha, status: 'failed', reason });
          this.dependencies.logger.warn(`[WorkspaceRestore] ${ label } repo=${ step.relativePath } (${ this.describe(step) }) failed: ${ reason }`);
        }
      }
      const failures = repoResults.filter(repo => repo.status === 'failed');
      if (!restored.length) {
        const reason = failures.length
          ? failures.map(repo => `${ repo.relativePath } (${ repo.branch } @ ${ repo.sha.slice(0, 12) }): ${ repo.reason }`).join('; ')
          : `nothing restorable in the ${ plan.source }`;
        this.dependencies.logger.warn(`[WorkspaceRestore] ${ label } restore failed durationMs=${ elapsed() }: ${ reason }`);
        return {
          status: 'failed', reason, durationMs: elapsed(), repoResults,
          ...(plan.extraPushedBranches?.length ? { extraPushedBranches: plan.extraPushedBranches } : {}),
          ...(plan.savedStashEntries?.length ? { savedStashEntries: plan.savedStashEntries } : {}),
        };
      }
      if (plan.source === 'record' && !failures.length) {
        await this.dependencies.lookup.markRestored(target.persistenceHash).catch(error => {
          this.dependencies.logger.warn(`[WorkspaceRestore] ${ label } restored but could not mark the record restored: ${ this.message(error) }`);
        });
      }
      this.dependencies.logger.info(`[WorkspaceRestore] ${ label } restored source=${ plan.source } repos=${ restored.length } failedRepos=${ failures.length } durationMs=${ elapsed() } dependencyInstall=none`);
      return {
        status: 'restored', source: plan.source, repos: restored, repoResults, durationMs: elapsed(),
        ...(plan.lostWork ? { lostWork: plan.lostWork } : {}),
        ...(plan.originalBranches ? { originalBranches: plan.originalBranches } : {}),
        ...(plan.extraPushedBranches?.length ? { extraPushedBranches: plan.extraPushedBranches } : {}),
        ...(plan.savedStashEntries?.length ? { savedStashEntries: plan.savedStashEntries } : {}),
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
      const repos = outcome.repoResults.map(repo => this.repoNotice(repo, outcome.originalBranches)).join('; ');
      const lost = outcome.lostWork;
      const lostText = lost && (lost.dirtyFiles > 0 || lost.unpushedCommits > 0 || lost.skipped.length)
        ? ` Work that was never pushed is lost: ${ lost.unpushedCommits } unpushed commit(s) and ${ lost.dirtyFiles } uncommitted file(s)${
          lost.skipped.length ? `; not restored: ${ lost.skipped.join('; ') }` : '' }. Check the branch and redo anything missing.`
        : '';
      return `Your container was removed while you waited, and your workspace was re-cloned automatically from GitHub: ${ repos }. ` +
        `${ outcome.source === 'record' ? 'Any WIP commit is kept as a normal commit. ' : '' }` +
        `Installed dependencies and build output were not restored; reinstall them if you need them.${ lostText }${ this.extraBranchesNotice(outcome.extraPushedBranches, outcome.savedStashEntries) }`;
    }
    case 'no-record':
      return AgentWorkspaceRestorer.UNAVAILABLE_NOTICE;
    case 'failed':
      return `Automatic workspace restore failed: ${ outcome.reason }${ outcome.repoResults?.length ? `. Repositories: ${ outcome.repoResults.map(repo => this.repoNotice(repo)).join('; ') }` : '' }.${ this.extraBranchesNotice(outcome.extraPushedBranches, outcome.savedStashEntries) } ${ AgentWorkspaceRestorer.UNAVAILABLE_NOTICE }`;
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
      const branchNotices = this.pushedBranchNotices(record);
      const extraPushedBranches = [...new Set(branchNotices.filter(item => !this.isSavedStashRef(item.ref)).map(item => item.display))];
      const savedStashEntries = [...new Set(branchNotices.filter(item => this.isSavedStashRef(item.ref)).map(item => item.ref))];
      return {
        source: 'record',
        steps:  [
          ...record.repos.map((repo): RestoreStep => ({
            kind: 'remote', relativePath: repo.relativePath, originalAbsolutePath: this.originalAbsolutePath(repo),
            savedSha: (repo.wipCommit ?? repo.head).trim(),
            request: { relativePath: repo.relativePath, remoteUrl: repo.remoteUrl, branch: repo.branch, commit: (repo.wipCommit ?? repo.head).trim() },
          })),
          ...bundles.map((bundle): RestoreStep => ({
            kind: 'bundle', relativePath: bundle.relativePath, originalAbsolutePath: this.originalAbsolutePath(bundle),
            savedSha: (bundle.wipCommit ?? bundle.head).trim(), bundle,
          })),
        ],
        ...(Object.keys(originalBranches).length ? { originalBranches } : {}),
        ...(extraPushedBranches.length ? { extraPushedBranches } : {}),
        ...(savedStashEntries.length ? { savedStashEntries } : {}),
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
      steps.push({ kind: 'remote', relativePath, savedSha: repo.head ?? '', request: { relativePath, remoteUrl: repo.remoteUrl, branch: upstreamBranch } });
    }
    return { source: 'receipt', steps, lostWork };
  }

  private resolve(workspaceRoot: string, step: RestoreStep): string {
    const relative = step.relativePath.trim();
    const normalized = path.posix.normalize(relative === '' ? '.' : relative);
    if (path.posix.isAbsolute(normalized) || normalized === '..' || normalized.startsWith('../')) {
      const original = step.originalAbsolutePath?.trim();
      if (!original || !path.posix.isAbsolute(original)) {
        throw new Error(`saved repository path ${ JSON.stringify(step.relativePath) } escapes the workspace and has no safe absolute path`);
      }
      const absolute = path.posix.resolve(original);
      if (!['/home/sulla', '/tmp'].some(root => absolute.startsWith(`${ root }/`))) {
        throw new Error(`saved repository path ${ JSON.stringify(step.relativePath) } escapes the workspace; original path is outside /home/sulla and /tmp`);
      }
      return absolute;
    }
    return normalized === '.' ? workspaceRoot : path.posix.join(workspaceRoot, normalized);
  }

  private branchFor(step: RestoreStep): string {
    return step.kind === 'remote' ? step.request.branch : step.bundle.branch;
  }

  /** Read the optional save-record field defensively while the writer schema is evolving. */
  private originalAbsolutePath(value: unknown): string | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const record = value as Record<string, unknown>;
    const candidate = record.absolutePath ?? record.originalPath;
    return typeof candidate === 'string' ? candidate : undefined;
  }

  /** Read future pushed-branch metadata without assuming a particular writer representation. */
  private pushedBranchNotices(value: unknown): PushedBranchNotice[] {
    if (!value || typeof value !== 'object') return [];
    const record = value as Record<string, unknown>;
    const raw = record.extraBranches ?? record.pushedBranches ?? record.additionalBranches;
    const formatted: PushedBranchNotice[] = [];
    const append = (item: unknown, key?: string): void => {
      if (typeof item === 'string') {
        const value = item.trim();
        const ref = key?.trim() || value;
        if (ref) formatted.push({ ref, display: key ? `${ ref } @ ${ value.slice(0, 12) }` : ref });
        return;
      }
      if (!item || typeof item !== 'object' || Array.isArray(item)) return;
      const details = item as Record<string, unknown>;
      const branchValue = [details.branch, details.name, details.ref].find(candidate => typeof candidate === 'string');
      const ref = (typeof branchValue === 'string' ? branchValue : key)?.trim();
      if (!ref) return;
      const shaValue = [details.sha, details.head, details.commit].find(candidate => typeof candidate === 'string');
      const sha = typeof shaValue === 'string' ? shaValue.trim() : '';
      formatted.push({ ref, display: `${ ref }${ sha ? ` @ ${ sha.slice(0, 12) }` : '' }` });
    };
    if (typeof raw === 'string') append(raw);
    else if (Array.isArray(raw)) raw.forEach(item => append(item));
    else if (raw && typeof raw === 'object') {
      const details = raw as Record<string, unknown>;
      if ([details.branch, details.name, details.ref].some(candidate => typeof candidate === 'string')) append(raw);
      else Object.entries(details).forEach(([branch, item]) => append(item, branch));
    }
    const repositories = [
      ...(Array.isArray(record.repos) ? record.repos : []),
      ...(Array.isArray(record.bundles) ? record.bundles : []),
    ];
    for (const repository of repositories) {
      if (!repository || typeof repository !== 'object' || Array.isArray(repository)) continue;
      const repo = repository as Record<string, unknown>;
      if (!Array.isArray(repo.additionalBranches)) continue;
      const repoPath = typeof repo.relativePath === 'string' && repo.relativePath.trim() ? `${ repo.relativePath.trim() }: ` : '';
      for (const branch of repo.additionalBranches) {
        if (typeof branch === 'string' && branch.trim()) {
          const ref = branch.trim();
          formatted.push({ ref, display: `${ repoPath }${ ref }` });
        }
      }
    }
    return [...new Map(formatted.map(item => [item.display, item])).values()];
  }

  private isSavedStashRef(ref: string): boolean {
    return /(?:^|\/)stash(?:\/\d+)?$/.test(ref);
  }

  private repoNotice(repo: WorkspaceRepoRestoreResult, originalBranches?: Record<string, string>): string {
    const base = `${ repo.relativePath } -> ${ repo.branch }${ repo.sha ? ` @ ${ repo.sha.slice(0, 12) }` : '' }`;
    if (repo.status === 'failed') return `${ base } (restore failed: ${ repo.reason ?? 'unknown error' })`;
    const original = originalBranches?.[repo.relativePath];
    const relation = repo.remoteRelation === 'advanced' ? ' (the remote branch had newer commits; checked out its tip)'
      : repo.remoteRelation === 'diverged' ? ' (the remote branch was rewritten or deleted; the saved commit is checked out)' : '';
    const source = repo.source === 'bundle' ? ' (from a local bundle: this work was never pushed, so push it when you can)' : '';
    const checkedOut = repo.restoredHead && repo.restoredHead !== repo.sha ? `; checked out ${ repo.restoredHead.slice(0, 12) }` : '';
    return `${ base } (restored${ checkedOut })${ original ? ` (your work was saved here from ${ original })` : '' }${ source }${ relation }`;
  }

  private extraBranchesNotice(branches?: string[], savedStashEntries?: string[]): string {
    const extras = branches?.length ? ` Extra pushed branches: ${ branches.join(', ')}.` : '';
    const stashes = savedStashEntries?.length
      ? ` Saved stash entries: ${ savedStashEntries.map(branch => `${ branch } (apply with: git fetch origin ${ branch } && git stash apply FETCH_HEAD)`).join('; ')}.`
      : '';

    return `${ extras }${ stashes }`;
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
