// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { PricingCatalog } from '../../app/Services/ProviderUsage/PricingCatalog';
import {
  TelemetryScopeRepository,
  type ScopeConversationRow,
  type ScopeGraphQueryResult,
  type ScopeJobTaskRow,
  type ScopeWalletCursorRow,
} from '../../database/models/TelemetryScopeRepository';
import type {
  NormalizedOutcomeInventory,
  PricingCatalogSnapshot,
  TelemetryBoundary,
  TelemetryCoverage,
  TelemetryResult,
  TelemetryTreeNode,
} from './TelemetryTypes';
import { TelemetryWalletGuard } from './TelemetryWalletGuard';

export interface TelemetryScopeLimits {
  readonly depthCap: number;
  readonly threadCap: number;
  readonly rowCap: number;
  readonly statementTimeoutMs: number;
}

export const DEFAULT_TELEMETRY_SCOPE_LIMITS: TelemetryScopeLimits = Object.freeze({
  depthCap:           8,
  threadCap:          500,
  rowCap:             2_000,
  statementTimeoutMs: 5_000,
});

export interface TelemetryScopeResolveInput {
  readonly seedIds: readonly string[];
  readonly through?: string | null;
  readonly throughTranscriptId?: string | null;
  readonly throughChatSeq?: string | null;
  readonly outcomeInventory?: NormalizedOutcomeInventory | null;
  readonly pricingSnapshot?: PricingCatalogSnapshot;
  readonly depthCap?: number;
  readonly threadCap?: number;
  readonly rowCap?: number;
  readonly timeoutMs?: number;
}

/** Injectable provider for capturing the live pricing catalog snapshot. */
export interface PricingSnapshotProvider {
  snapshot(): PricingCatalogSnapshot;
}

/** Union-find structure used per resolution call to collapse thread aliases deterministically. */
class ThreadAliasUnionFind {
  private readonly parent = new Map<string, string>();
  private readonly priority = new Map<string, number>();

  add(id: string, tier: number): void {
    if (!this.parent.has(id)) {
      this.parent.set(id, id);
      this.priority.set(id, tier);
      return;
    }
    const existing = this.priority.get(id) ?? 0;
    if (tier > existing) {
      this.priority.set(id, tier);
    }
  }

  find(id: string): string {
    let root = id;
    while (this.parent.get(root) !== root) {
      root = this.parent.get(root) ?? root;
    }
    let current = id;
    while (current !== root) {
      const next = this.parent.get(current) ?? root;
      this.parent.set(current, root);
      current = next;
    }
    return root;
  }

  union(a: string, b: string): void {
    if (!this.parent.has(a)) this.add(a, 0);
    if (!this.parent.has(b)) this.add(b, 0);
    const rootA = this.find(a);
    const rootB = this.find(b);
    if (rootA === rootB) return;
    if (rootA < rootB) this.parent.set(rootB, rootA);
    else this.parent.set(rootA, rootB);
  }

  /** Builds a deterministic `alias -> canonicalId` map preferring backendThreadId > threadId > id. */
  buildCanonicalMap(): Map<string, string> {
    const groups = new Map<string, string[]>();
    for (const id of this.parent.keys()) {
      const root = this.find(id);
      const list = groups.get(root) ?? [];
      list.push(id);
      groups.set(root, list);
    }

    const canonicalMap = new Map<string, string>();
    for (const members of groups.values()) {
      members.sort((a, b) => {
        const tierDiff = (this.priority.get(b) ?? 0) - (this.priority.get(a) ?? 0);
        if (tierDiff !== 0) return tierDiff;
        return a < b ? -1 : a > b ? 1 : 0;
      });
      const canonical = members[0];
      for (const member of members) {
        canonicalMap.set(member, canonical);
      }
    }
    return canonicalMap;
  }
}

interface MutableCanonicalNode {
  threadId: string;
  jobId: string | null;
  parentThreadId: string | null;
  parentJobId: string | null;
  agentId: string | null;
  label: string | null;
  status: string | null;
  createdAt: string | null;
  finishedAt: string | null;
  depth: number;
}

/**
 * Resolves a live `TelemetryBoundary` from arbitrary seed IDs (`conversation_id`,
 * `thread_id`, `backendThreadId`, `job_id`), deduplicating overlapping parent+child
 * selections and aliases into canonical thread IDs, enforcing SQL + Node
 * crypto-wallet seals, and recording honest coverage and cap telemetry.
 */
export class TelemetryScopeResolver {
  private static readonly ISO_8601_UTC_OR_OFFSET_RE =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/;

  private static readonly NOT_FOUND_ERROR = Object.freeze({
    code:    'NOT_FOUND' as const,
    message: 'No matching session or job was found.',
    field:   null,
  });

  constructor(
    private readonly repository: TelemetryScopeRepository = new TelemetryScopeRepository(),
    private readonly walletGuard: TelemetryWalletGuard = new TelemetryWalletGuard(),
    private readonly pricingProvider: PricingSnapshotProvider = new PricingCatalog(),
    private readonly clock: () => Date = () => new Date(),
    private readonly defaults: TelemetryScopeLimits = DEFAULT_TELEMETRY_SCOPE_LIMITS,
  ) {}

  /**
   * Resolves a watermarked live `TelemetryBoundary`.
   * Returns the exact same generic `NOT_FOUND` structured error for both
   * nonexistent seed IDs and purely wallet-origin seed threads (zero existence leak).
   */
  async resolveLive(input: TelemetryScopeResolveInput): Promise<TelemetryResult<TelemetryBoundary>> {
    const through = this.normalizeThrough(input.through);
    const depthCap = this.clampNonNegativeInt(input.depthCap, this.defaults.depthCap);
    const threadCap = this.clampPositiveInt(input.threadCap, this.defaults.threadCap);
    const rowCap = this.clampPositiveInt(input.rowCap, this.defaults.rowCap);
    const timeoutMs = this.clampPositiveInt(input.timeoutMs, this.defaults.statementTimeoutMs);
    const seedIds = this.cleanIds(input.seedIds);
    const pricingSnapshot = input.pricingSnapshot ?? this.pricingProvider.snapshot();

    const coverage: TelemetryCoverage = {
      complete:        true,
      truncated:       false,
      capsHit:         [],
      scannedRows:     0,
      threadCount:     0,
      threadCap,
      depthCap,
      rowCap,
      timedOutSources: [],
      fallbackThreads: [],
      notes:           [],
    };

    if (seedIds.length === 0) {
      return { ok: false, error: TelemetryScopeResolver.NOT_FOUND_ERROR };
    }

    const walletPattern = this.walletGuard.originPatternSource();

    const graph = await this.safeQuery(
      'scope_graph',
      () => this.repository.findSeedAndDescendantGraph({
        seedIds,
        throughIso: through,
        depthCap,
        rowCap,
        timeoutMs,
      }),
      { edges: [], depthCapHit: false, rowCapHit: false, scannedRows: 0 } as ScopeGraphQueryResult,
      coverage,
    );

    coverage.scannedRows += graph.scannedRows;
    if (graph.depthCapHit) {
      coverage.complete = false;
      coverage.truncated = true;
      coverage.capsHit.push('depth_cap');
      coverage.notes.push(`Descendant traversal reached depthCap (${ depthCap }); deeper sub-agents were omitted.`);
    }
    if (graph.rowCapHit) {
      coverage.complete = false;
      coverage.truncated = true;
      coverage.capsHit.push('row_cap');
      coverage.notes.push(`Descendant traversal reached rowCap (${ rowCap }); additional edges were omitted.`);
    }

    const candidateThreads = new Set<string>();
    const candidateJobs = new Set<string>();
    for (const edge of graph.edges) {
      if (edge.threadId) candidateThreads.add(edge.threadId);
      if (edge.jobId) candidateJobs.add(edge.jobId);
    }

    // Hydrate metadata from conversation_history, agent_jobs/agent_job_tasks, and wallet cursors.
    const [conversations, jobTasks] = await Promise.all([
      this.safeQuery(
        'conversation_history',
        () => this.repository.fetchConversationMetadata([...candidateThreads], walletPattern, timeoutMs, through),
        [] as ScopeConversationRow[],
        coverage,
      ),
      this.safeQuery(
        'agent_job_tasks',
        () => this.repository.fetchJobTaskMetadata([...candidateJobs], [...candidateThreads], through, walletPattern, timeoutMs),
        [] as ScopeJobTaskRow[],
        coverage,
      ),
    ]);

    // Expand candidate thread set with any newly discovered aliases or task threads.
    for (const conv of conversations) {
      candidateThreads.add(conv.id);
      if (conv.threadId) candidateThreads.add(conv.threadId);
      if (conv.backendThreadId) candidateThreads.add(conv.backendThreadId);
    }
    for (const task of jobTasks) {
      candidateJobs.add(task.jobId);
      if (task.threadId) candidateThreads.add(task.threadId);
    }

    const walletCursors = await this.safeQuery(
      'agent_transcript_cursors',
      () => this.repository.fetchWalletCursorStatus([...candidateThreads], through, timeoutMs),
      [] as ScopeWalletCursorRow[],
      coverage,
    );

    // Build deterministic alias -> canonicalThreadId equivalence classes.
    const unionFind = new ThreadAliasUnionFind();
    for (const tid of candidateThreads) {
      unionFind.add(tid, 1);
    }
    for (const conv of conversations) {
      unionFind.add(conv.id, 1);
      if (conv.threadId) {
        unionFind.add(conv.threadId, 2);
        unionFind.union(conv.id, conv.threadId);
      }
      if (conv.backendThreadId) {
        unionFind.add(conv.backendThreadId, 3);
        unionFind.union(conv.id, conv.backendThreadId);
      }
    }
    const canonicalByAlias = unionFind.buildCanonicalMap();

    // Detect crypto-wallet-origin canonical threads and jobs (SQL + Node defense in depth).
    const blockedCanonicalThreads = new Set<string>();
    const blockedJobIds = new Set<string>();

    for (const tid of candidateThreads) {
      if (this.walletGuard.touchesWalletText(tid)) {
        const canonical = canonicalByAlias.get(tid) ?? tid;
        blockedCanonicalThreads.add(canonical);
      }
    }

    for (const conv of conversations) {
      const isWallet = conv.walletOriginSql || this.walletGuard.isWalletOriginThread({
        threadId:           conv.threadId ?? conv.id,
        title:              conv.title,
        summary:            conv.summary,
        lastSummary:        conv.lastSummary,
        lastMessagePreview: conv.lastMessagePreview,
        url:                conv.url,
      });
      if (isWallet) {
        blockedCanonicalThreads.add(canonicalByAlias.get(conv.id) ?? conv.id);
      }
    }

    for (const task of jobTasks) {
      const isWallet = task.walletOriginSql || this.walletGuard.isWalletOriginThread({
        threadId:   task.threadId,
        jobLabel:   task.label,
        jobSummary: task.summary,
        jobError:   task.jobError,
        stopReason: task.stopReason ?? task.jobStopReason,
        waitReason: task.waitReason,
      });
      if (isWallet) {
        blockedJobIds.add(task.jobId);
        if (task.threadId) {
          blockedCanonicalThreads.add(canonicalByAlias.get(task.threadId) ?? task.threadId);
        }
      }
    }

    // Determine whether each canonical thread class has all activity wallet-sealed.
    const canonicalCursorAgg = new Map<string, { skippedWallet: number; hasTranscriptRows: boolean }>();
    for (const cursor of walletCursors) {
      const canonical = canonicalByAlias.get(cursor.threadId) ?? cursor.threadId;
      const agg = canonicalCursorAgg.get(canonical) ?? { skippedWallet: 0, hasTranscriptRows: false };
      agg.skippedWallet += cursor.skippedWallet;
      agg.hasTranscriptRows = agg.hasTranscriptRows || cursor.hasTranscriptRows;
      canonicalCursorAgg.set(canonical, agg);
    }
    for (const [canonical, agg] of canonicalCursorAgg.entries()) {
      if (agg.skippedWallet > 0 && !agg.hasTranscriptRows) {
        blockedCanonicalThreads.add(canonical);
      }
    }

    // Propagate wallet seal to any descendant thread/job spawned by a wallet-origin thread/job.
    let propagated = true;
    while (propagated) {
      propagated = false;
      for (const edge of graph.edges) {
        const parentThreadBlocked = edge.parentThreadId !== null
          && blockedCanonicalThreads.has(canonicalByAlias.get(edge.parentThreadId) ?? edge.parentThreadId);
        const parentJobBlocked = edge.parentJobId !== null && blockedJobIds.has(edge.parentJobId);
        if (!parentThreadBlocked && !parentJobBlocked) continue;

        if (edge.jobId !== null && !blockedJobIds.has(edge.jobId)) {
          blockedJobIds.add(edge.jobId);
          propagated = true;
        }
        if (edge.threadId !== null) {
          const canonicalChild = canonicalByAlias.get(edge.threadId) ?? edge.threadId;
          if (!blockedCanonicalThreads.has(canonicalChild)) {
            blockedCanonicalThreads.add(canonicalChild);
            propagated = true;
          }
        }
      }
      for (const task of jobTasks) {
        const jobBlocked = blockedJobIds.has(task.jobId);
        const parentThreadBlocked = task.parentThreadId !== null
          && blockedCanonicalThreads.has(canonicalByAlias.get(task.parentThreadId) ?? task.parentThreadId);
        const parentJobBlocked = task.parentJobId !== null && blockedJobIds.has(task.parentJobId);
        const taskThreadCanonical = task.threadId ? (canonicalByAlias.get(task.threadId) ?? task.threadId) : null;
        const taskThreadBlocked = taskThreadCanonical !== null && blockedCanonicalThreads.has(taskThreadCanonical);

        if (jobBlocked || parentThreadBlocked || parentJobBlocked || taskThreadBlocked) {
          if (!blockedJobIds.has(task.jobId)) {
            blockedJobIds.add(task.jobId);
            propagated = true;
          }
          if (taskThreadCanonical !== null && !blockedCanonicalThreads.has(taskThreadCanonical)) {
            blockedCanonicalThreads.add(taskThreadCanonical);
            propagated = true;
          }
        }
      }
    }

    // Collect every raw alias belonging to a blocked canonical thread for Node-side guard checks.
    const blockedAliasThreads = new Set<string>();
    for (const [alias, canonical] of canonicalByAlias.entries()) {
      if (blockedCanonicalThreads.has(canonical)) {
        blockedAliasThreads.add(alias);
      }
    }

    // Assemble deduplicated canonical tree nodes (excluding wallet-origin threads and jobs).
    const nodesByCanonical = new Map<string, MutableCanonicalNode>();
    const ensureNode = (canonicalId: string, initialDepth: number): MutableCanonicalNode => {
      let existing = nodesByCanonical.get(canonicalId);
      if (!existing) {
        existing = {
          threadId:       canonicalId,
          jobId:          null,
          parentThreadId: null,
          parentJobId:    null,
          agentId:        null,
          label:          null,
          status:         null,
          createdAt:      null,
          finishedAt:     null,
          depth:          initialDepth,
        };
        nodesByCanonical.set(canonicalId, existing);
      } else if (initialDepth < existing.depth) {
        existing.depth = initialDepth;
      }
      return existing;
    };

    for (const edge of graph.edges) {
      if (!edge.threadId) continue;
      const canonical = canonicalByAlias.get(edge.threadId) ?? edge.threadId;
      if (blockedCanonicalThreads.has(canonical)) continue;
      if (edge.jobId !== null && blockedJobIds.has(edge.jobId)) continue;

      const node = ensureNode(canonical, edge.depth);
      if (edge.jobId && !node.jobId) node.jobId = edge.jobId;
      if (edge.parentThreadId) {
        const canonicalParent = canonicalByAlias.get(edge.parentThreadId) ?? edge.parentThreadId;
        if (!blockedCanonicalThreads.has(canonicalParent) && canonicalParent !== canonical && !node.parentThreadId) {
          node.parentThreadId = canonicalParent;
        }
      }
      if (edge.parentJobId && !blockedJobIds.has(edge.parentJobId) && !node.parentJobId) {
        node.parentJobId = edge.parentJobId;
      }
    }

    for (const conv of conversations) {
      const canonical = canonicalByAlias.get(conv.id) ?? conv.id;
      if (blockedCanonicalThreads.has(canonical)) continue;
      const node = ensureNode(canonical, 0);
      if (!node.agentId && conv.agentId) node.agentId = conv.agentId;
      if (!node.label) node.label = this.walletGuard.scrubSafeLabel(conv.title, null);
      if (!node.status && conv.status) node.status = conv.status;
      if (!node.createdAt && conv.createdAt) node.createdAt = conv.createdAt;
      if (!node.finishedAt && conv.closedAt && this.isAtOrBefore(conv.closedAt, through)) {
        node.finishedAt = conv.closedAt;
      }
    }

    for (const task of jobTasks) {
      if (blockedJobIds.has(task.jobId)) continue;
      if (!task.threadId) continue;
      const canonical = canonicalByAlias.get(task.threadId) ?? task.threadId;
      if (blockedCanonicalThreads.has(canonical)) continue;

      const node = ensureNode(canonical, 0);
      if (!node.jobId) node.jobId = task.jobId;
      if (task.parentThreadId) {
        const canonicalParent = canonicalByAlias.get(task.parentThreadId) ?? task.parentThreadId;
        if (!blockedCanonicalThreads.has(canonicalParent) && canonicalParent !== canonical) {
          node.parentThreadId = canonicalParent;
        }
      }
      if (task.parentJobId && !blockedJobIds.has(task.parentJobId)) {
        node.parentJobId = task.parentJobId;
      }
      if (task.agentId) node.agentId = task.agentId;
      const safeLabel = this.walletGuard.scrubSafeLabel(task.label, null);
      if (safeLabel) node.label = safeLabel;
      const startedAt = task.startedAtMs !== null && task.startedAtMs > 0
        ? new Date(task.startedAtMs).toISOString()
        : null;
      const startedWithinBoundary = startedAt !== null && this.isAtOrBefore(startedAt, through);
      const createdAt = startedWithinBoundary ? startedAt : task.createdAt;
      if (createdAt && (!node.createdAt || createdAt < node.createdAt)) {
        node.createdAt = createdAt;
      }
      const rawFinishedAt = task.finishedAtMs !== null && task.finishedAtMs > 0
        ? new Date(task.finishedAtMs).toISOString()
        : task.finishedAt;
      const finishedAfterCutoff = rawFinishedAt !== null && rawFinishedAt.length > 0
        && !this.isAtOrBefore(rawFinishedAt, through);
      if (rawFinishedAt && !finishedAfterCutoff) {
        node.finishedAt = rawFinishedAt;
      }
      if (finishedAfterCutoff) {
        node.status = startedWithinBoundary ? 'running' : 'queued';
      } else if (task.taskStatus || task.jobStatus) {
        node.status = task.taskStatus ?? task.jobStatus;
      }
    }

    // Recompute structural depths from roots inside the resolved set so overlapping
    // parent+child seed selections yield a consistent parent->child hierarchy (T6).
    this.recomputeStructuralDepths(nodesByCanonical);

    // Sort deterministically before applying threadCap.
    const sortedNodes = [...nodesByCanonical.values()].sort((a, b) => {
      if (a.depth !== b.depth) return a.depth - b.depth;
      const aTime = a.createdAt ?? '\uffff';
      const bTime = b.createdAt ?? '\uffff';
      if (aTime !== bTime) return aTime < bTime ? -1 : 1;
      return a.threadId < b.threadId ? -1 : a.threadId > b.threadId ? 1 : 0;
    });

    let keptNodes = sortedNodes;
    if (sortedNodes.length > threadCap) {
      keptNodes = sortedNodes.slice(0, threadCap);
      coverage.complete = false;
      coverage.truncated = true;
      coverage.capsHit.push('thread_cap');
      coverage.notes.push(
        `Resolved ${ sortedNodes.length } threads, exceeding threadCap (${ threadCap }); kept the first ${ threadCap } deterministically.`,
      );
    }

    const keptCanonicalSet = new Set(keptNodes.map(node => node.threadId));

    // Final Node-side defense-in-depth scrubbing over treeNodes.
    const treeNodes: TelemetryTreeNode[] = this.walletGuard.filterTreeNodes(
      keptNodes.map(node => ({
        threadId:       node.threadId,
        jobId:          node.jobId,
        parentThreadId: node.parentThreadId && keptCanonicalSet.has(node.parentThreadId) ? node.parentThreadId : null,
        parentJobId:    node.parentJobId,
        agentId:        node.agentId,
        label:          node.label,
        status:         node.status,
        createdAt:      node.createdAt,
        finishedAt:     node.finishedAt,
        depth:          node.depth,
      })),
      blockedAliasThreads,
      blockedJobIds,
    );

    const survivingCanonicalSet = new Set(treeNodes.map(node => node.threadId));

    // Build canonicalThreadMap and resolvedThreadIds strictly for surviving non-wallet threads.
    const canonicalThreadMap: Record<string, string> = {};
    const resolvedThreadIdSet = new Set<string>();
    for (const [alias, canonical] of canonicalByAlias.entries()) {
      if (!survivingCanonicalSet.has(canonical)) continue;
      if (blockedAliasThreads.has(alias) || this.walletGuard.touchesWalletText(alias)) continue;
      canonicalThreadMap[alias] = canonical;
      resolvedThreadIdSet.add(alias);
    }
    for (const canonical of survivingCanonicalSet) {
      if (!canonicalThreadMap[canonical]) {
        canonicalThreadMap[canonical] = canonical;
      }
      resolvedThreadIdSet.add(canonical);
    }

    // Build resolvedJobIds strictly for surviving non-wallet jobs.
    const resolvedJobIdSet = new Set<string>();
    for (const node of treeNodes) {
      if (node.jobId && !blockedJobIds.has(node.jobId)) {
        resolvedJobIdSet.add(node.jobId);
      }
    }
    for (const task of jobTasks) {
      if (blockedJobIds.has(task.jobId)) continue;
      if (task.threadId) {
        const canonical = canonicalByAlias.get(task.threadId) ?? task.threadId;
        if (survivingCanonicalSet.has(canonical)) {
          resolvedJobIdSet.add(task.jobId);
        }
      } else if (candidateJobs.has(task.jobId) && !this.walletGuard.touchesWalletText(task.jobId)) {
        // Direct job seed with no task threads yet (non-wallet).
        resolvedJobIdSet.add(task.jobId);
      }
    }

    coverage.threadCount = survivingCanonicalSet.size;

    const resolvedThreadIds = [...resolvedThreadIdSet].sort();
    const resolvedJobIds = [...resolvedJobIdSet].sort();

    // Nonexistent seed IDs and purely wallet-origin seed threads must return
    // the exact same generic NOT_FOUND error (zero existence leak).
    if (resolvedThreadIds.length === 0 && resolvedJobIds.length === 0 && coverage.timedOutSources.length === 0) {
      return { ok: false, error: TelemetryScopeResolver.NOT_FOUND_ERROR };
    }

    const allBlockedIds = new Set<string>([...blockedAliasThreads, ...blockedCanonicalThreads, ...blockedJobIds]);
    const safeSeedIds = seedIds.filter(
      id => !allBlockedIds.has(id) && !this.walletGuard.touchesWalletText(id),
    );

    const boundary: TelemetryBoundary = {
      boundaryKind:        'live',
      scopeName:           null,
      seedIds:             safeSeedIds,
      resolvedThreadIds,
      resolvedJobIds,
      canonicalThreadMap,
      treeNodes,
      through,
      throughTranscriptId: input.throughTranscriptId ?? null,
      ...(input.throughChatSeq !== undefined ? { throughChatSeq: input.throughChatSeq } : {}),
      pricingContext:      {
        ...pricingSnapshot,
        referenceTime: through,
      },
      outcomeInventory:    input.outcomeInventory ?? null,
      coverage,
    };

    this.walletGuard.assertNoWalletLeak(boundary, allBlockedIds, 'telemetry boundary');

    return { ok: true, value: boundary };
  }

  private recomputeStructuralDepths(nodesByCanonical: Map<string, MutableCanonicalNode>): void {
    const childrenByParent = new Map<string, string[]>();
    const roots: string[] = [];

    for (const node of nodesByCanonical.values()) {
      if (node.parentThreadId && nodesByCanonical.has(node.parentThreadId) && node.parentThreadId !== node.threadId) {
        const list = childrenByParent.get(node.parentThreadId) ?? [];
        list.push(node.threadId);
        childrenByParent.set(node.parentThreadId, list);
      } else {
        roots.push(node.threadId);
      }
    }

    const visited = new Set<string>();
    const queue: Array<{ readonly id: string; readonly depth: number }> = [];
    for (const rootId of roots) {
      visited.add(rootId);
      queue.push({ id: rootId, depth: 0 });
    }

    let head = 0;
    while (head < queue.length) {
      const current = queue[head++];
      const node = nodesByCanonical.get(current.id);
      if (!node) continue;
      node.depth = current.depth;

      const children = childrenByParent.get(current.id) ?? [];
      for (const childId of children) {
        if (visited.has(childId)) continue;
        visited.add(childId);
        queue.push({ id: childId, depth: current.depth + 1 });
      }
    }
  }

  private async safeQuery<T>(
    sourceName: string,
    queryFn: () => Promise<T>,
    fallback: T,
    coverage: TelemetryCoverage,
  ): Promise<T> {
    try {
      return await queryFn();
    } catch (err) {
      if (this.isTimeoutError(err)) {
        coverage.complete = false;
        coverage.timedOutSources.push(sourceName);
        coverage.notes.push(`Query timed out while reading ${ sourceName }; results may be partial.`);
        return fallback;
      }
      throw err;
    }
  }

  private isTimeoutError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const record = err as { code?: unknown; message?: unknown };
    if (record.code === '57014') return true;
    return typeof record.message === 'string' && /statement timeout|canceling statement due to statement timeout/i.test(record.message);
  }

  private isAtOrBefore(candidateIso: string, watermarkIso: string): boolean {
    const candidateMicros = this.parseIsoEpochMicros(candidateIso);
    const watermarkMicros = this.parseIsoEpochMicros(watermarkIso);
    if (candidateMicros !== null && watermarkMicros !== null) {
      return candidateMicros <= watermarkMicros;
    }
    const candidateMs = Date.parse(candidateIso);
    const watermarkMs = Date.parse(watermarkIso);
    if (!Number.isFinite(candidateMs) || !Number.isFinite(watermarkMs)) return false;
    return candidateMs <= watermarkMs;
  }

  private normalizeThrough(raw: string | null | undefined): string {
    if (typeof raw === 'string' && raw.trim().length > 0) {
      const trimmed = raw.trim();
      const match = TelemetryScopeResolver.ISO_8601_UTC_OR_OFFSET_RE.exec(trimmed);
      if (match) {
        const year = Number(match[1]);
        const month = Number(match[2]);
        const day = Number(match[3]);
        const hour = Number(match[4]);
        const minute = Number(match[5]);
        const second = Number(match[6]);
        const rawFrac = match[7] ?? '';
        const tz = match[8];

        let offsetMs = 0;
        if (tz !== 'Z') {
          const sign = tz[0] === '+' ? 1 : -1;
          const tzHour = Number(tz.slice(1, 3));
          const tzMinute = Number(tz.slice(4, 6));
          offsetMs = sign * ((tzHour * 60) + tzMinute) * 60_000;
        }
        const utcWholeSecondMs = Date.UTC(year, month - 1, day, hour, minute, second) - offsetMs;
        if (Number.isFinite(utcWholeSecondMs)) {
          const date = new Date(utcWholeSecondMs);
          if (!Number.isNaN(date.getTime())) {
            const prefix = date.toISOString().slice(0, 19);
            const fractional = rawFrac.length > 3
              ? rawFrac.slice(0, 6).padEnd(6, '0')
              : rawFrac.padEnd(3, '0');
            return `${ prefix }.${ fractional }Z`;
          }
        }
      }
      const parsed = Date.parse(trimmed);
      if (Number.isFinite(parsed)) {
        return new Date(parsed).toISOString();
      }
    }
    return this.clock().toISOString();
  }

  private parseIsoEpochMicros(raw: string): bigint | null {
    const match = TelemetryScopeResolver.ISO_8601_UTC_OR_OFFSET_RE.exec(raw.trim());
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    const rawFrac = match[7] ?? '';
    const tz = match[8];

    let offsetMs = 0;
    if (tz !== 'Z') {
      const sign = tz[0] === '+' ? 1 : -1;
      const tzHour = Number(tz.slice(1, 3));
      const tzMinute = Number(tz.slice(4, 6));
      offsetMs = sign * ((tzHour * 60) + tzMinute) * 60_000;
    }
    const utcWholeSecondMs = Date.UTC(year, month - 1, day, hour, minute, second) - offsetMs;
    if (!Number.isFinite(utcWholeSecondMs)) return null;
    const micros = Number(rawFrac.slice(0, 6).padEnd(6, '0'));
    if (!Number.isFinite(micros)) return null;
    return (BigInt(utcWholeSecondMs) * BigInt(1000)) + BigInt(micros);
  }

  private cleanIds(ids: readonly string[]): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      if (typeof id !== 'string') continue;
      const trimmed = id.trim();
      if (trimmed.length === 0 || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
    return out;
  }

  private clampPositiveInt(value: number | undefined, fallback: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.max(1, Math.floor(value));
  }

  private clampNonNegativeInt(value: number | undefined, fallback: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.max(0, Math.floor(value));
  }
}
