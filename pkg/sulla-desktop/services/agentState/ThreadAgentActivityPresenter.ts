// SPDX-License-Identifier: GPL-2.0-or-later
import type { AgentStateRow, AgentStateSnapshot, AgentRowState } from '@pkg/shared/agentState/AgentStateSnapshot';
import { DecisionAttention } from '@pkg/shared/decisionAttention';
import type { DecisionRecord } from '@pkg/shared/decisions';
import { AgentTreeBuilder, type AgentTreeNode } from './AgentTreeBuilder';
import { AgentStateSnapshotRevisionOrder } from './AgentStateSnapshotRevisionOrder';

export type ThreadAgentUrgency = 'normal' | 'needs-you' | 'failed';
export type ThreadAgentScope = 'root' | 'child' | 'empty';

export interface ObservedAgentCheckin { at: string; summary: string }
export interface ObservedAgentActivity { at: number; count: number }
export interface PresentedThreadAgent {
  row: AgentStateRow;
  agentId: string | null;
  initials: string;
  lane: string;
  state: AgentRowState;
  urgency: ThreadAgentUrgency;
  checkins: readonly ObservedAgentCheckin[];
  activity: readonly ObservedAgentActivity[];
}
export interface ThreadAgentActivityNode { agent: PresentedThreadAgent; depth: number; children: ThreadAgentActivityNode[] }
export interface ThreadAgentActivityProjection {
  threadId?: string;
  scope: ThreadAgentScope;
  decisionIds: readonly string[];
  openDecisionIds: readonly string[];
  roots: ThreadAgentActivityNode[];
  agents: readonly PresentedThreadAgent[];
}

export interface AllActiveAgentActivityProjection {
  allActiveCount: number;
  groups: readonly { rootThreadId: string; roots: ThreadAgentActivityNode[] }[];
  agents: readonly PresentedThreadAgent[];
}

interface NeedsYouIndex {
  decisionIds: ReadonlySet<string>;
  decisionThreads: ReadonlySet<string>;
}

/** Projects the shared live-agent snapshot into only the current thread's proven tree. */
export class ThreadAgentActivityPresenter {
  static readonly activityWindowMs = 154_000;
  static readonly maxCheckinsPerAgent = 6;
  /** Row baselines survive scope switches so returning to a chat never re-bins old counts. */
  static readonly maxTrackedRows = 1_000;

  /** Returns only decision-backed rows that need human attention, without constructing a tree or changing presenter state. */
  static actionableRowKeys(snapshot: AgentStateSnapshot, now = Date.now(), decisions: readonly DecisionRecord[] = []): Set<string> {
    const needsYou = this.needsYouIndex(decisions, now);
    if (!needsYou.decisionIds.size) return new Set();
    const uniqueRows = new Map(snapshot.rows.map(row => [row.key, row]));
    const keys = new Set<string>();
    for (const row of uniqueRows.values()) {
      if (row.state === 'failed') continue;
      if (this.rowNeedsYou(row, needsYou)) keys.add(row.key);
    }
    return keys;
  }

  /** The marker the worker chart draws for an agent; the Detailed trace reuses it so both point at the same agent. */
  static initials(agentId: string | null | undefined, fallback: string): string {
    const stableName = agentId?.trim() || fallback;
    return stableName.split(/[\s._/-]+/).filter(Boolean).slice(0, 2).map(part => part[0].toUpperCase()).join('') || 'S';
  }

  private lastSnapshot?: AgentStateSnapshot;
  private activeThreadId?: string;
  private initialized = false;
  private checkins = new Map<string, ObservedAgentCheckin[]>();
  private activity = new Map<string, ObservedAgentActivity[]>();
  private actionCounts = new Map<string, number>();
  private current: ThreadAgentActivityProjection = { scope: 'empty', decisionIds: [], openDecisionIds: [], roots: [], agents: [] };

  project(snapshot: AgentStateSnapshot, threadId: string | undefined, now = Date.now(), decisions: readonly DecisionRecord[] = []): ThreadAgentActivityProjection {
    const threadChanged = !this.initialized || this.activeThreadId !== threadId;
    if (threadChanged) {
      this.initialized = true;
      this.activeThreadId = threadId;
      // Check-ins are chat content and never cross a thread switch. Count
      // baselines and timed activity samples are keyed by row and stay bounded,
      // so switching away and back does not re-trigger first-observation bins.
      this.checkins.clear();
      this.current = { threadId, scope: 'empty', decisionIds: [], openDecisionIds: [], roots: [], agents: [] };
    }
    if (!snapshot) return this.current;
    const revisionOrder = this.lastSnapshot ? AgentStateSnapshotRevisionOrder.compare(snapshot, this.lastSnapshot) : 1;
    if (this.lastSnapshot && (revisionOrder < 0 || (revisionOrder === 0 && snapshot !== this.lastSnapshot))) return this.current;
    this.lastSnapshot = snapshot;

    const builder = new AgentTreeBuilder(snapshot.rows);
    const scoped = this.scopeTree(builder, snapshot.rows, threadId);
    const flat = builder.flatten(scoped.roots);
    for (const node of flat) this.observe(node.row, now);
    this.prune(now, new Set(flat.map(node => node.row.key)));

    const decisionIds = [...new Set(flat.flatMap(node => node.row.decisionIds ?? []))];
    const scopedThreads = new Set(flat.map(node => node.row.threadId).filter((id): id is string => !!id));
    const ownerThreadIds = scoped.ownerThreadIds ?? (scoped.ownerThreadId ? [scoped.ownerThreadId] : []);
    const openDecisions = decisions.filter(decision => DecisionAttention.active(decision, now) &&
      (scopedThreads.has(decision.conversationId) || (decisionIds.includes(decision.id) && ownerThreadIds.includes(decision.conversationId))));
    const openDecisionIds = openDecisions.map(decision => decision.id);
    const humanActionableDecisions = openDecisions.filter(decision => DecisionAttention.humanActionable(decision, now) && !DecisionAttention.heldByAgent(decision, now));
    const needsYou = ThreadAgentActivityPresenter.indexNeedsYou(humanActionableDecisions, ownerThreadIds);
    const needsYouRows = new Set(flat.filter(node => ThreadAgentActivityPresenter.rowNeedsYou(node.row, needsYou)).map(node => node.row.key));
    const agents = flat.map(node => this.present(node.row, needsYouRows.has(node.row.key)));
    const byKey = new Map(agents.map(agent => [agent.row.key, agent]));
    const roots = scoped.roots.map(node => this.presentTree(node, byKey));
    this.current = {
      threadId,
      scope: scoped.scope,
      decisionIds,
      openDecisionIds,
      roots,
      agents,
    };
    return this.current;
  }

  /** Projects the globally active, key-deduplicated rows into a chat-grouped forest. */
  projectAllActive(snapshot: AgentStateSnapshot, now = Date.now(), decisions: readonly DecisionRecord[] = []): AllActiveAgentActivityProjection {
    const uniqueRows = new Map<string, AgentStateRow>();
    for (const row of snapshot.rows) uniqueRows.set(row.key, row);
    const actionable = decisions.filter(decision => DecisionAttention.active(decision, now) && DecisionAttention.humanActionable(decision, now) && !DecisionAttention.heldByAgent(decision, now));
    const needsYou = ThreadAgentActivityPresenter.indexNeedsYou(actionable);
    const candidates = [...uniqueRows.values()].map(row => ({ row, needsYou: ThreadAgentActivityPresenter.rowNeedsYou(row, needsYou) }));
    const activeRows = candidates.filter(({ row, needsYou }) => this.isNonTerminal(row.state) || (needsYou && row.state !== 'failed'));
    const activeJobIds = new Set(activeRows.filter(({ row }) => this.isNonTerminal(row.state)).map(({ row }) => row.jobId));
    const treeRows = new Map(activeRows.map(({ row }) => [row.key, row]));
    for (const row of uniqueRows.values()) if (activeJobIds.has(row.jobId)) treeRows.set(row.key, row);
    const candidateByKey = new Map(candidates.map(candidate => [candidate.row.key, candidate]));
    for (const row of treeRows.values()) this.observe(row, now);
    const presented = [...treeRows.values()].map(row => this.present(row, candidateByKey.get(row.key)?.needsYou ?? false));
    const presentedByKey = new Map(presented.map(agent => [agent.row.key, agent]));
    const active = activeRows.map(({ row }) => presentedByKey.get(row.key)!);
    const builder = new AgentTreeBuilder([...treeRows.values()]);
    const groups = [...new Set(presented.map(agent => agent.row.rootThreadId ?? agent.row.parentThreadId ?? 'other'))]
      .sort((left, right) => left.localeCompare(right))
      .flatMap(rootThreadId => {
        const roots = builder.forGroup(rootThreadId).map(node => this.presentTree(node, presentedByKey));
        return roots.length ? [{ rootThreadId, roots }] : [];
      });
    const scopedKeys = new Set(treeRows.keys());
    this.prune(now, scopedKeys);
    return { allActiveCount: active.length, groups, agents: active };
  }

  private scopeTree(builder: AgentTreeBuilder, rows: readonly AgentStateRow[], threadId: string | undefined): {
    scope: ThreadAgentScope; ownerThreadId?: string; ownerThreadIds?: readonly string[]; roots: AgentTreeNode[];
  } {
    if (threadId === undefined) return { scope: 'empty', roots: [] };

    const rootRows = rows.filter(row => row.rootThreadId === threadId);
    const parentRoots = builder.forParentThread(threadId);
    const parentRows = builder.flatten(parentRoots).map(node => node.row);
    if (rootRows.length) return { scope: 'root', ownerThreadId: threadId,
      roots: this.combineTrees(builder, builder.forThread(threadId), parentRoots) };

    const matches = rows.filter(row => row.threadId === threadId && row.rootThreadId !== null);
    const rootIds = [...new Set(matches.map(row => row.rootThreadId!))];
    // An exact child-thread match proves descendants only when it identifies one root.
    if (rootIds.length === 1 && matches.length > 0) {
      const allRoots = builder.forThread(rootIds[0]);
      const matchKeys = new Set(matches.map(row => row.key));
      const matched = this.matchedSubtrees(allRoots, matchKeys);
      return { scope: 'child', ownerThreadId: rootIds[0],
        ...(parentRows.length ? { ownerThreadIds: [rootIds[0], threadId] } : {}),
        roots: this.combineTrees(builder, matched, parentRoots) };
    }
    // Direct launches are an independent proof of ownership, even when no original
    // task row survived or legacy child-thread matches are ambiguous.
    if (parentRows.length) return { scope: 'root', ownerThreadId: threadId, roots: parentRoots };
    return { scope: 'empty', roots: [] };
  }

  private combineTrees(builder: AgentTreeBuilder, ...forests: readonly AgentTreeNode[][]): AgentTreeNode[] {
    const rows = new Map<string, AgentStateRow>();
    for (const forest of forests) for (const node of builder.flatten(forest)) rows.set(node.row.key, node.row);
    return builder.forRows([...rows.values()]);
  }

  private isNonTerminal(state: AgentRowState): boolean {
    return state === 'queued' || state === 'working' || state === 'parked' || state === 'quiet' || state === 'blocked';
  }

  private matchedSubtrees(nodes: readonly AgentTreeNode[], matches: ReadonlySet<string>): AgentTreeNode[] {
    const result: AgentTreeNode[] = [];
    const collect = (node: AgentTreeNode): void => {
      if (matches.has(node.row.key)) { result.push(node); return }
      node.children.forEach(collect);
    };
    nodes.forEach(collect);
    return result;
  }

  private observe(row: AgentStateRow, now: number): void {
    const at = row.lastCheckinAt;
    if (at && row.lastCheckinSummary?.trim() && this.isValidNonFuture(at, now)) {
      const history = this.checkins.get(row.key) ?? [];
      if (!history.some(item => item.at === at && item.summary === row.lastCheckinSummary)) {
        history.push({ at, summary: row.lastCheckinSummary.trim() });
        this.checkins.set(row.key, history.slice(-ThreadAgentActivityPresenter.maxCheckinsPerAgent));
      }
    }
    const count = Number.isFinite(row.actionCount) ? row.actionCount ?? 0 : 0;
    const previous = this.actionCounts.get(row.key);
    // A first snapshot is a cumulative count. Bin it at the row's real
    // last-action time inside the chart window; otherwise it is a silent
    // baseline (0) and only later deltas are binned.
    this.actionCounts.delete(row.key);
    this.actionCounts.set(row.key, count);
    const firstObservedAt = previous === undefined ? this.firstObservedActionAt(row, now) : null;
    const delta = previous === undefined
      ? firstObservedAt === null ? 0 : count
      : count >= previous ? count - previous : 0;
    if (delta > 0) {
      const history = this.activity.get(row.key) ?? [];
      history.push({ at: firstObservedAt ?? now, count: delta });
      this.activity.set(row.key, history);
    }
  }

  private firstObservedActionAt(row: AgentStateRow, now: number): number | null {
    const timestamp = row.lastAction?.at;
    if (typeof timestamp !== 'string') return null;
    const at = Date.parse(timestamp);
    if (!Number.isFinite(at) || at > now || now - at > ThreadAgentActivityPresenter.activityWindowMs) return null;
    return at;
  }

  private prune(now: number, scopedKeys: ReadonlySet<string>): void {
    for (const [key, entries] of this.checkins) {
      const retained = scopedKeys.has(key) ? entries.slice(-ThreadAgentActivityPresenter.maxCheckinsPerAgent) : [];
      if (retained.length) this.checkins.set(key, retained); else this.checkins.delete(key);
    }
    // Activity is only presented for scoped rows; out-of-scope rows keep their
    // in-window samples so a scope switch back shows the same bars, not new ones.
    for (const [key, entries] of this.activity) {
      const retained = entries.filter(sample => now >= sample.at && now - sample.at <= ThreadAgentActivityPresenter.activityWindowMs);
      if (retained.length) this.activity.set(key, retained); else this.activity.delete(key);
    }
    for (const key of this.actionCounts.keys()) {
      if (this.actionCounts.size <= ThreadAgentActivityPresenter.maxTrackedRows) break;
      if (scopedKeys.has(key)) continue;
      this.actionCounts.delete(key);
      this.activity.delete(key);
    }
  }

  private present(row: AgentStateRow, hasOpenDecision: boolean): PresentedThreadAgent {
    const initials = ThreadAgentActivityPresenter.initials(row.agentId, row.key);
    // Agent blockers are for their parent to resolve; only an active decision is a user-attention badge.
    const urgency: ThreadAgentUrgency = row.state === 'failed' ? 'failed' : hasOpenDecision ? 'needs-you' : 'normal';
    return {
      row,
      agentId: row.agentId,
      initials,
      lane: row.agentId ?? 'agent',
      state: row.state,
      urgency,
      checkins: [...(this.checkins.get(row.key) ?? [])],
      activity: [...(this.activity.get(row.key) ?? [])],
    };
  }

  private presentTree(node: AgentTreeNode, byKey: ReadonlyMap<string, PresentedThreadAgent>): ThreadAgentActivityNode {
    return { agent: byKey.get(node.row.key)!, depth: node.depth, children: node.children.map(child => this.presentTree(child, byKey)) };
  }

  private isValidNonFuture(value: string, now: number): boolean {
    const timestamp = Date.parse(value);
    return Number.isFinite(timestamp) && timestamp <= now;
  }

  private static needsYouIndex(decisions: readonly DecisionRecord[], now: number): NeedsYouIndex {
    return this.indexNeedsYou(decisions.filter(decision => DecisionAttention.active(decision, now) &&
      DecisionAttention.humanActionable(decision, now)));
  }

  private static indexNeedsYou(decisions: readonly DecisionRecord[], ownerThreadIds?: readonly string[]): NeedsYouIndex {
    return {
      decisionIds: new Set(decisions.filter(decision => !ownerThreadIds || ownerThreadIds.includes(decision.conversationId)).map(decision => decision.id)),
      decisionThreads: new Set(decisions.map(decision => decision.conversationId)),
    };
  }

  private static rowNeedsYou(row: AgentStateRow, index: NeedsYouIndex): boolean {
    return index.decisionThreads.has(row.threadId ?? '') || (row.decisionIds ?? []).some(id => index.decisionIds.has(id));
  }
}
