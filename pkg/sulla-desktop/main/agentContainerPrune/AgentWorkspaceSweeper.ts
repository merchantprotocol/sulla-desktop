// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AgentWorkspaceRemovalGateRegistry } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceRemovalGate';

import { AGENT_PERSISTENCE_KIND_LABEL } from './AgentContainerInventory';
import { AgentContainerRemover } from './AgentContainerRemover';
import { AGENT_WORKSPACE_REMOVE_BATCH_LIMIT } from './GuestConversationWorkspaceRemover';

import type { AgentWorkspaceContainerReferencePort } from './AgentContainerInventory';
import type { AgentContainerPruneLogger } from './AgentContainerPruner';
import type {
  AgentContainerInventoryItem,
  AgentContainerPrunePath,
  AgentWorkspaceContainerReference,
  AgentWorkspaceDirectoryListing,
  AgentWorkspaceGitState,
  AgentWorkspaceGitStateReading,
  AgentWorkspaceRemovalRequest,
  AgentWorkspaceRetentionDecision,
  AgentWorkspaceSweepReceipt,
  RemovedAgentWorkspace,
} from './AgentContainerPruneTypes';
import type { AgentWorkspaceGitStateReporter } from './AgentWorkspaceGitStateReporter';
import type { AgentWorkspaceDelegatedEvidence, AgentWorkspaceOwnership, AgentWorkspaceOwnershipResolver } from './AgentWorkspaceOwnershipResolver';
import type { AgentWorkspaceRetentionPolicy } from './AgentWorkspaceRetentionPolicy';
import type { AgentWorkspaceDirectoryPort } from './GuestConversationWorkspaceRemover';

export const AGENT_WORKSPACE_SWEEP_TIME_BUDGET_MS = 60_000;

export interface AgentWorkspaceSweeperDependencies {
  directories: AgentWorkspaceDirectoryPort;
  references: AgentWorkspaceContainerReferencePort;
  owners: Pick<AgentWorkspaceOwnershipResolver, 'resolve'>;
  policy: Pick<AgentWorkspaceRetentionPolicy, 'assess'>;
  reporter: AgentWorkspaceGitStateReporter;
  /** The single gated remover (shared with the container pass); defaults to one on the shared gate. */
  remover?: Pick<AgentContainerRemover, 'removeWorkspace'>;
  logger: AgentContainerPruneLogger;
  now?: () => number;
  maxRemovalsPerPass?: number;
  timeBudgetMs?: number;
}

export interface AgentWorkspaceSweepOptions {
  dryRun: boolean;
  path: AgentContainerPrunePath;
}

/** Creates one bounded sweep per prune pass; the pass carries budget, evidence and the receipt. */
export class AgentWorkspaceSweeper {
  constructor(private readonly dependencies: AgentWorkspaceSweeperDependencies) {}

  beginPass(options: AgentWorkspaceSweepOptions): AgentWorkspaceSweepPass {
    return new AgentWorkspaceSweepPass(this.dependencies, options);
  }
}

interface PlannedRemoval {
  listing: AgentWorkspaceDirectoryListing;
  decision: AgentWorkspaceRetentionDecision & { notModifiedAfterMs: number };
}

/**
 * One sweep of conversation-workspace directories inside a single-flight prune pass. Containers
 * pruned in this pass only contribute evidence while the container loop runs; one batched sweep
 * after the loop covers their directories and the orphans together, so a pass lists directories,
 * containers and thread rows once. Right before deleting, owning task rows are re-read and any
 * hash that is no longer finished is dropped. Dry runs only plan. Failures are recorded on the
 * receipt and never escape to the container pruner.
 */
export class AgentWorkspaceSweepPass {
  private readonly now: () => number;
  private readonly maxRemovals: number;
  private readonly timeBudgetMs: number;
  private readonly remover: Pick<AgentContainerRemover, 'removeWorkspace'>;
  private readonly ignoredContainerIds = new Set<string>();
  private readonly delegatedEvidence = new Map<string, AgentWorkspaceDelegatedEvidence>();
  private readonly removed: RemovedAgentWorkspace[] = [];
  private readonly planned: RemovedAgentWorkspace[] = [];
  private readonly skippedCounts: Record<string, number> = {};
  private readonly warnings: string[] = [];
  private references?: AgentWorkspaceContainerReference[];
  private deadline?: number;
  private swept = false;
  private failure?: string;

  constructor(
    private readonly dependencies: AgentWorkspaceSweeperDependencies,
    private readonly options: AgentWorkspaceSweepOptions,
  ) {
    this.now = dependencies.now ?? Date.now;
    this.maxRemovals = Math.min(dependencies.maxRemovalsPerPass ?? AGENT_WORKSPACE_REMOVE_BATCH_LIMIT, AGENT_WORKSPACE_REMOVE_BATCH_LIMIT);
    this.timeBudgetMs = dependencies.timeBudgetMs ?? AGENT_WORKSPACE_SWEEP_TIME_BUDGET_MS;
    this.remover = dependencies.remover ?? new AgentContainerRemover({ gate: AgentWorkspaceRemovalGateRegistry.shared(), logger: dependencies.logger });
  }

  /**
   * The checkout in a container's writable layer dies with `docker rm -v`; log what it held.
   * Chat containers are reported too (their workspace directories are still never deleted).
   */
  async reportBeforeContainerRemoval(container: AgentContainerInventoryItem): Promise<void> {
    if (this.options.dryRun) return;
    const jobId = container.labels['com.sulla.job-id'] || undefined;
    const hash = container.persistenceHash ?? null;
    let reading: AgentWorkspaceGitStateReading = { gitState: null, gitStateError: 'container has no conversation workspace hash' };
    if (hash) {
      try {
        reading = (await this.dependencies.directories.readGitStates([hash])).get(hash) ?? { gitState: null, gitStateError: 'receipt not returned' };
      } catch (error) {
        reading = { gitState: null, gitStateError: `receipt read failed: ${ String(error) }` };
      }
    }
    const report = this.dependencies.reporter.report(`agent container ${ container.name }`, jobId, reading);
    if (report.verdict !== 'clean') this.warnings.push(report.message);
  }

  /** Records a pruned container's identity (its labels die with it) for the batched sweep. */
  async sweepPrunedContainer(container: AgentContainerInventoryItem): Promise<void> {
    const jobId = this.delegatedJobId(container);
    const hash = container.persistenceHash ?? null;
    if (!jobId || !hash) return;
    const taskText = container.labels['com.sulla.task-index'];
    const persistenceKind = container.labels[AGENT_PERSISTENCE_KIND_LABEL];
    this.delegatedEvidence.set(hash, {
      jobId,
      ...(taskText !== undefined && /^\d+$/.test(taskText) ? { taskIndex: Number(taskText) } : {}),
      ...(persistenceKind ? { persistenceKind } : {}),
    });
    // A dry run plans as if the planned container removal had happened.
    if (this.options.dryRun) this.ignoredContainerIds.add(container.id);
  }

  /** The one batched sweep of this pass: pruned containers' directories and orphans together. */
  async sweepOrphans(): Promise<void> {
    if (this.swept) return;
    this.swept = true;
    await this.sweep();
  }

  receipt(): AgentWorkspaceSweepReceipt {
    return {
      status:        this.failure ? 'failed' : 'completed',
      dryRun:        this.options.dryRun,
      removed:       [...this.removed],
      planned:       [...this.planned],
      skippedCounts: { ...this.skippedCounts },
      totalBytes:    this.removed.reduce((total, item) => total + item.bytes, 0),
      warnings:      [...this.warnings],
      ...(this.failure ? { message: this.failure } : {}),
    };
  }

  private async sweep(): Promise<void> {
    // The time budget covers the workspace phase only, not the container loop before it.
    this.deadline = this.now() + this.timeBudgetMs;
    try {
      const listings = await this.dependencies.directories.list();
      if (!listings.length) return;

      const owners = await this.resolveOwners(listings);
      const now = this.now();
      const candidates: PlannedRemoval[] = [];
      for (const listing of listings) {
        const ownership = owners.get(listing.hash) ?? { owner: { kind: 'unknown' as const }, referencedByContainer: true };
        const decision = this.dependencies.policy.assess({
          hash:                  listing.hash,
          owner:                 ownership.owner,
          referencedByContainer: ownership.referencedByContainer,
          newestMtimeMs:         listing.newestShallowMtimeMs,
          legacyRepoPresent:     listing.legacyRepoPresent,
          unsafe:                listing.unsafe,
        }, now, this.options.path);
        if (!decision.remove || decision.notModifiedAfterMs === undefined) {
          this.increment(decision.reason);
          if (decision.reason === 'legacy-repo-present') {
            this.dependencies.logger.info(`Kept agent workspace ${ listing.hash }: legacy-repo-present (left for the Storage cleanup UI)`);
          }
          continue;
        }
        candidates.push({ listing, decision: { ...decision, notModifiedAfterMs: decision.notModifiedAfterMs } });
      }
      candidates.sort((left, right) => (left.listing.newestShallowMtimeMs ?? 0) - (right.listing.newestShallowMtimeMs ?? 0));

      if (this.options.dryRun) this.plan(candidates);
      else await this.remove(candidates);
    } catch (error) {
      this.failure = `Agent workspace sweep failed: ${ String(error) }`;
      this.increment('sweep-failed');
      this.dependencies.logger.error(this.failure);
    }
  }

  private plan(candidates: PlannedRemoval[]): void {
    for (const candidate of candidates) {
      if (this.planned.length >= this.maxRemovals) {
        this.increment('batch-limit-reached');
        continue;
      }
      const report = this.dependencies.reporter.describe(`agent workspace ${ candidate.listing.hash }`, candidate.decision.jobId, candidate.listing);
      this.planned.push(this.record(candidate, 0, report.verdict));
    }
  }

  private async remove(candidates: PlannedRemoval[]): Promise<void> {
    const remaining = this.maxRemovals - this.removed.length;
    const batch = candidates.slice(0, Math.max(0, remaining));
    for (let index = batch.length; index < candidates.length; index++) this.increment('batch-limit-reached');
    if (!batch.length) return;
    for (const candidate of batch) {
      const hash = candidate.listing.hash;
      if (this.remainingBudgetMs() <= 0) {
        this.increment('time-budget-exhausted');
        continue;
      }

      // Ownership validation, the guest deep-mtime validation and the final rename all run inside
      // the same per-hash critical section as launch/wake. The guest re-checks `stillWanted` (no
      // launch queued on the hash) after its deep scan, immediately before the rename.
      const attempt = await this.remover.removeWorkspace(hash, async stillWanted => {
        const [confirmed] = await this.recheckOwners([candidate]);
        if (!confirmed) return;

        const report = this.dependencies.reporter.report(`agent workspace ${ hash }`, candidate.decision.jobId, candidate.listing);
        if (report.verdict !== 'clean') this.warnings.push(report.message);
        const remainingMs = this.remainingBudgetMs();
        if (remainingMs <= 0) {
          this.increment('time-budget-exhausted');
          return;
        }
        const request: AgentWorkspaceRemovalRequest = {
          hash,
          notModifiedAfterMs: candidate.decision.notModifiedAfterMs,
        };
        const [result] = await this.dependencies.directories.remove([request], remainingMs, stillWanted);
        if (!result?.removed) {
          const reason = result?.skippedReason ?? 'not-returned';
          this.increment(`guest-${ reason.split(':')[0] }`);
          this.dependencies.logger.info(`Kept agent workspace ${ hash } after the final guest check: ${ reason }`);
          return;
        }
        const record = this.record(candidate, result.bytes, report.verdict);
        this.removed.push(record);
        this.dependencies.logger.info(`Removed agent workspace ${ record.hash } job=${ record.jobId ?? 'unknown' } task=${ record.taskIndex ?? 'unknown' } bytes=${ record.bytes } gitState=${ record.gitState }`);
      });

      if (!attempt.ran) {
        this.increment(attempt.reason);
        this.dependencies.logger.info(`Kept agent workspace ${ hash }: ${ attempt.reason }`);
      }
    }
  }

  private async resolveOwners(listings: AgentWorkspaceDirectoryListing[]): Promise<Map<string, AgentWorkspaceOwnership>> {
    return this.dependencies.owners.resolve({
      hashes:            listings.map(listing => listing.hash),
      references:        await this.workspaceReferences(),
      gitStates:         new Map<string, AgentWorkspaceGitState | null>(listings.map(listing => [listing.hash, listing.gitState])),
      delegatedEvidence: this.delegatedEvidence,
    });
  }

  /**
   * A reopen, parked resume or restart recovery can launch for the same thread after the first
   * read. Re-read ownership (fresh thread and job rows) and re-apply the policy; keep only hashes
   * that are still removable. Any failure keeps the whole batch.
   */
  private async recheckOwners(batch: PlannedRemoval[]): Promise<PlannedRemoval[]> {
    let owners: Map<string, AgentWorkspaceOwnership>;
    try {
      owners = await this.resolveOwners(batch.map(candidate => candidate.listing));
    } catch (error) {
      batch.forEach(() => this.increment('recheck-failed'));
      this.dependencies.logger.warn(`Kept ${ batch.length } agent workspaces: ownership recheck before removal failed: ${ String(error) }`);

      return [];
    }
    const now = this.now();

    return batch.filter((candidate) => {
      const ownership = owners.get(candidate.listing.hash) ?? { owner: { kind: 'unknown' as const }, referencedByContainer: true };
      const decision = this.dependencies.policy.assess({
        hash:                  candidate.listing.hash,
        owner:                 ownership.owner,
        referencedByContainer: ownership.referencedByContainer,
        newestMtimeMs:         candidate.listing.newestShallowMtimeMs,
        legacyRepoPresent:     candidate.listing.legacyRepoPresent,
        unsafe:                candidate.listing.unsafe,
      }, now, this.options.path);
      if (decision.remove) return true;
      this.increment(`recheck-${ decision.reason }`);
      this.dependencies.logger.info(`Kept agent workspace ${ candidate.listing.hash }: ${ decision.reason } on the recheck before removal`);

      return false;
    });
  }

  private remainingBudgetMs(): number {
    return (this.deadline ?? this.now() + this.timeBudgetMs) - this.now();
  }

  private async workspaceReferences(): Promise<AgentWorkspaceContainerReference[]> {
    this.references ??= await this.dependencies.references.listWorkspaceReferences();

    return this.references.filter(reference => !this.ignoredContainerIds.has(reference.id));
  }

  private delegatedJobId(container: AgentContainerInventoryItem): string | undefined {
    const jobId = container.labels['com.sulla.job-id'];
    if (!jobId || jobId.startsWith('chat-')) return undefined;
    if (container.labels['com.sulla.launch-kind'] === 'chat') return undefined;
    // Tab agents launch as delegated jobs but own a conversation-keyed workspace.
    if (container.labels[AGENT_PERSISTENCE_KIND_LABEL] === 'conversation') return undefined;

    return jobId;
  }

  private record(candidate: PlannedRemoval, bytes: number, gitState: RemovedAgentWorkspace['gitState']): RemovedAgentWorkspace {
    return {
      hash: candidate.listing.hash,
      ...(candidate.decision.jobId ? { jobId: candidate.decision.jobId } : {}),
      ...(candidate.decision.taskIndex !== undefined ? { taskIndex: candidate.decision.taskIndex } : {}),
      bytes,
      gitState,
    };
  }

  private increment(reason: string): void {
    this.skippedCounts[reason] = (this.skippedCounts[reason] ?? 0) + 1;
  }
}
