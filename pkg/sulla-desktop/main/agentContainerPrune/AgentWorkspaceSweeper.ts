// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AGENT_WORKSPACE_REMOVE_BATCH_LIMIT } from './GuestConversationWorkspaceRemover';

import type { AgentWorkspaceContainerReferencePort } from './AgentContainerInventory';
import type { AgentContainerPruneLogger } from './AgentContainerPruner';
import type {
  AgentContainerInventoryItem,
  AgentContainerPrunePath,
  AgentWorkspaceDirectoryListing,
  AgentWorkspaceGitState,
  AgentWorkspaceGitStateReading,
  AgentWorkspaceRemovalRequest,
  AgentWorkspaceRetentionDecision,
  AgentWorkspaceSweepReceipt,
  RemovedAgentWorkspace,
} from './AgentContainerPruneTypes';
import type { AgentWorkspaceGitStateReporter } from './AgentWorkspaceGitStateReporter';
import type { AgentWorkspaceDelegatedEvidence, AgentWorkspaceOwnershipResolver } from './AgentWorkspaceOwnershipResolver';
import type { AgentWorkspaceRetentionPolicy } from './AgentWorkspaceRetentionPolicy';
import type { AgentWorkspaceDirectoryPort } from './GuestConversationWorkspaceRemover';

export const AGENT_WORKSPACE_SWEEP_TIME_BUDGET_MS = 60_000;

export interface AgentWorkspaceSweeperDependencies {
  directories: AgentWorkspaceDirectoryPort;
  references: AgentWorkspaceContainerReferencePort;
  owners: Pick<AgentWorkspaceOwnershipResolver, 'resolve'>;
  policy: Pick<AgentWorkspaceRetentionPolicy, 'assess'>;
  reporter: AgentWorkspaceGitStateReporter;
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
 * One sweep of conversation-workspace directories inside a single-flight prune pass. Directories of
 * containers pruned in this pass are swept immediately; the orphan sweep then covers the rest.
 * Dry runs only plan. Failures are recorded on the receipt and never escape to the container pruner.
 */
export class AgentWorkspaceSweepPass {
  private readonly now: () => number;
  private readonly maxRemovals: number;
  private readonly deadline: number;
  private readonly evaluated = new Set<string>();
  private readonly ignoredContainerIds = new Set<string>();
  private readonly delegatedEvidence = new Map<string, AgentWorkspaceDelegatedEvidence>();
  private readonly removed: RemovedAgentWorkspace[] = [];
  private readonly planned: RemovedAgentWorkspace[] = [];
  private readonly skippedCounts: Record<string, number> = {};
  private readonly warnings: string[] = [];
  private listings?: AgentWorkspaceDirectoryListing[];
  private failure?: string;

  constructor(
    private readonly dependencies: AgentWorkspaceSweeperDependencies,
    private readonly options: AgentWorkspaceSweepOptions,
  ) {
    this.now = dependencies.now ?? Date.now;
    this.maxRemovals = Math.min(dependencies.maxRemovalsPerPass ?? AGENT_WORKSPACE_REMOVE_BATCH_LIMIT, AGENT_WORKSPACE_REMOVE_BATCH_LIMIT);
    this.deadline = this.now() + (dependencies.timeBudgetMs ?? AGENT_WORKSPACE_SWEEP_TIME_BUDGET_MS);
  }

  /** The checkout in a delegated container's writable layer dies with `docker rm -v`; log what it held. */
  async reportBeforeContainerRemoval(container: AgentContainerInventoryItem): Promise<void> {
    const jobId = this.delegatedJobId(container);
    if (!jobId || this.options.dryRun) return;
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

  /** Same-step deletion: the pruned container was the last reference; the policy still decides. */
  async sweepPrunedContainer(container: AgentContainerInventoryItem): Promise<void> {
    const jobId = this.delegatedJobId(container);
    const hash = container.persistenceHash ?? null;
    if (!jobId || !hash) return;
    const taskText = container.labels['com.sulla.task-index'];
    this.delegatedEvidence.set(hash, {
      jobId,
      ...(taskText !== undefined && /^\d+$/.test(taskText) ? { taskIndex: Number(taskText) } : {}),
    });
    // A dry run plans as if the planned container removal had happened.
    if (this.options.dryRun) this.ignoredContainerIds.add(container.id);
    await this.sweep(new Set([hash]));
  }

  async sweepOrphans(): Promise<void> {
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

  private async sweep(only?: Set<string>): Promise<void> {
    try {
      const listings = (await this.listDirectories())
        .filter(listing => !this.evaluated.has(listing.hash) && (!only || only.has(listing.hash)));
      if (!listings.length) return;

      const references = (await this.dependencies.references.listWorkspaceReferences())
        .filter(reference => !this.ignoredContainerIds.has(reference.id));
      const gitStates = new Map<string, AgentWorkspaceGitState | null>(listings.map(listing => [listing.hash, listing.gitState]));
      const owners = await this.dependencies.owners.resolve({
        hashes:            listings.map(listing => listing.hash),
        references,
        gitStates,
        delegatedEvidence: this.delegatedEvidence,
      });

      const now = this.now();
      const candidates: PlannedRemoval[] = [];
      for (const listing of listings) {
        this.evaluated.add(listing.hash);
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
    const budgetMs = this.deadline - this.now();
    if (!batch.length) return;
    if (budgetMs <= 0) {
      batch.forEach(() => this.increment('time-budget-exhausted'));
      return;
    }

    // Log first: unpushed or unknown git state is visible before anything is deleted.
    const verdicts = new Map<string, RemovedAgentWorkspace['gitState']>();
    for (const candidate of batch) {
      const report = this.dependencies.reporter.report(`agent workspace ${ candidate.listing.hash }`, candidate.decision.jobId, candidate.listing);
      verdicts.set(candidate.listing.hash, report.verdict);
      if (report.verdict !== 'clean') this.warnings.push(report.message);
    }

    const requests: AgentWorkspaceRemovalRequest[] = batch.map(candidate => ({
      hash:               candidate.listing.hash,
      notModifiedAfterMs: candidate.decision.notModifiedAfterMs,
    }));
    const results = new Map((await this.dependencies.directories.remove(requests, budgetMs)).map(result => [result.hash, result]));
    for (const candidate of batch) {
      const result = results.get(candidate.listing.hash);
      if (!result?.removed) {
        const reason = result?.skippedReason ?? 'not-returned';
        this.increment(`guest-${ reason.split(':')[0] }`);
        this.dependencies.logger.info(`Kept agent workspace ${ candidate.listing.hash } after the final guest check: ${ reason }`);
        continue;
      }
      const record = this.record(candidate, result.bytes, verdicts.get(candidate.listing.hash) ?? 'unknown');
      this.removed.push(record);
      this.dependencies.logger.info(`Removed agent workspace ${ record.hash } job=${ record.jobId ?? 'unknown' } task=${ record.taskIndex ?? 'unknown' } bytes=${ record.bytes } gitState=${ record.gitState }`);
    }
  }

  private async listDirectories(): Promise<AgentWorkspaceDirectoryListing[]> {
    this.listings ??= await this.dependencies.directories.list();

    return this.listings;
  }

  private delegatedJobId(container: AgentContainerInventoryItem): string | undefined {
    const jobId = container.labels['com.sulla.job-id'];
    if (!jobId || jobId.startsWith('chat-')) return undefined;
    if (container.labels['com.sulla.launch-kind'] === 'chat') return undefined;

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
