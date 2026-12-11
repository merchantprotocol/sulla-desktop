// SPDX-License-Identifier: GPL-2.0-or-later
import type { AgentStateRow, AgentStateSnapshot } from '@pkg/shared/agentState/AgentStateSnapshot';
import { AgentTreeBuilder, type AgentTreeNode } from '@pkg/services/agentState/AgentTreeBuilder';

export interface ThreadAgentActivitySnapshotSink {
  publish(snapshot: AgentStateSnapshot, now: number): void;
  /** Advance time-dependent popup details without rebuilding unchanged agent rows. */
  tick?(now: number): void;
  /** Emit the next queued action blip for each agent in this shared scheduler tick. */
  actionBlips?(agentKeys: readonly string[]): void;
}

/** Coalesces working snapshots and drains action blips through one shared timer. */
export class ThreadAgentActivitySnapshotScheduler {
  private static readonly actionBlipIntervalMs = 100;
  private static readonly maxPendingActionBlipsPerAgent = 10;
  private latestSnapshot: AgentStateSnapshot;
  private activeThreadId?: string;
  private initialized = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private timerDueAt: number | null = null;
  private scopedRows: readonly AgentStateRow[] = [];
  private scopedWorking = false;
  private publishedRows: readonly AgentStateRow[] = [];
  private publishedGlobalActiveRows: readonly AgentStateRow[] = [];
  private globalActiveRows: readonly AgentStateRow[] = [];
  private lastPublishedAt: number | null = null;
  private readonly lastActionCounts = new Map<string, number>();
  private readonly pendingActionBlips = new Map<string, number>();

  constructor(
    initialSnapshot: AgentStateSnapshot,
    private readonly sink: ThreadAgentActivitySnapshotSink,
    private readonly now: () => number = Date.now,
    private readonly intervalMs = 1_000,
  ) {
    this.latestSnapshot = initialSnapshot;
  }

  observe(snapshot: AgentStateSnapshot, threadId: string | undefined, actionableRowKeys: ReadonlySet<string> = new Set()): void {
    const threadChanged = !this.initialized || this.activeThreadId !== threadId;
    this.initialized = true;
    this.activeThreadId = threadId;
    this.latestSnapshot = snapshot;
    this.globalActiveRows = this.activeRows(snapshot, actionableRowKeys);
    const rows = this.rowsForThread(snapshot, threadId);
    this.scopedRows = rows;
    this.scopedWorking = rows.some(row => row.state === 'working');
    this.collectActionDeltas(rows, threadChanged);

    const scopedChanged = this.rowsChanged(rows);
    const globalChanged = this.rowsDiffer(this.globalActiveRows, this.publishedGlobalActiveRows);
    const globalIdentityChanged = this.activeIdentityChanged(this.globalActiveRows, this.publishedGlobalActiveRows);
    const publishImmediately = threadChanged || (scopedChanged && !this.scopedWorking) || globalIdentityChanged ||
      (!this.hasWorkingRows() && globalChanged);
    if (publishImmediately) {
      this.publish(rows, true);
      this.syncTimer();
      return;
    }
    if (this.hasWorkingRows()) {
      if (this.timer === null) this.publish(rows, true);
      this.syncTimer();
      return;
    }

    if (threadChanged || scopedChanged || globalChanged) this.publish(rows, true);
    this.syncTimer();
  }

  /**
   * Treats `snapshot` as history: its action counts become the new zero and any
   * queued blips are dropped, so work done while the machine slept never blinks.
   */
  rebaseline(snapshot: AgentStateSnapshot): void {
    this.pendingActionBlips.clear();
    this.lastActionCounts.clear();
    for (const row of this.rowsForThread(snapshot, this.activeThreadId)) {
      if (row.actionCount !== undefined) this.lastActionCounts.set(row.key, row.actionCount);
    }
    this.syncTimer();
  }

  dispose(): void { this.stop() }

  private publish(rows: readonly AgentStateRow[], force = false): void {
    const now = this.now();
    if (force || this.rowsChanged(rows) || this.rowsDiffer(this.globalActiveRows, this.publishedGlobalActiveRows)) {
      this.publishedRows = rows;
      this.publishedGlobalActiveRows = this.globalActiveRows;
      this.lastPublishedAt = now;
      this.sink.publish(this.latestSnapshot, now);
      return;
    }
    this.sink.tick?.(now);
    this.lastPublishedAt = now;
  }

  private onTimer = (): void => {
    this.timer = null;
    this.timerDueAt = null;
    this.drainActionBlips();
    const now = this.now();
    if (this.activeThreadId && (this.lastPublishedAt === null || now - this.lastPublishedAt >= this.intervalMs)) {
      if (this.hasWorkingRows()) this.publish(this.scopedRows);
      else {
        this.sink.tick?.(now);
        this.lastPublishedAt = now;
      }
    }
    this.syncTimer();
  };

  private collectActionDeltas(rows: readonly AgentStateRow[], reset: boolean): void {
    if (reset) {
      this.lastActionCounts.clear();
      this.pendingActionBlips.clear();
    }
    const currentKeys = new Set<string>();
    for (const row of rows) {
      currentKeys.add(row.key);
      const count = row.actionCount;
      if (count === undefined) {
        this.lastActionCounts.delete(row.key);
        this.pendingActionBlips.delete(row.key);
        continue;
      }
      const previous = this.lastActionCounts.get(row.key);
      if (row.state !== 'working') {
        this.pendingActionBlips.delete(row.key);
      } else if (!reset && previous !== undefined && count > previous) {
        const pending = (this.pendingActionBlips.get(row.key) ?? 0) + count - previous;
        this.pendingActionBlips.set(row.key, Math.min(ThreadAgentActivitySnapshotScheduler.maxPendingActionBlipsPerAgent, pending));
      }
      this.lastActionCounts.set(row.key, count);
    }
    for (const key of this.lastActionCounts.keys()) {
      if (!currentKeys.has(key)) {
        this.lastActionCounts.delete(key);
        this.pendingActionBlips.delete(key);
      }
    }
  }

  private drainActionBlips(): void {
    if (!this.pendingActionBlips.size) return;
    const agentKeys: string[] = [];
    for (const [key, pending] of this.pendingActionBlips) {
      agentKeys.push(key);
      if (pending <= 1) this.pendingActionBlips.delete(key);
      else this.pendingActionBlips.set(key, pending - 1);
    }
    this.sink.actionBlips?.(agentKeys);
  }

  private syncTimer(): void {
    if (!this.activeThreadId) {
      this.stop();
      return;
    }
    const now = this.now();
    const delay = this.pendingActionBlips.size
      ? ThreadAgentActivitySnapshotScheduler.actionBlipIntervalMs
      : Math.max(1, (this.lastPublishedAt ?? now) + this.intervalMs - now);
    const dueAt = now + delay;
    if (this.timer !== null && this.timerDueAt !== null && this.timerDueAt <= dueAt) return;
    this.stop();
    this.timerDueAt = dueAt;
    this.timer = setTimeout(this.onTimer, delay);
  }

  private rowsChanged(rows: readonly AgentStateRow[]): boolean {
    return this.rowsDiffer(rows, this.publishedRows);
  }

  private rowsDiffer(left: readonly AgentStateRow[], right: readonly AgentStateRow[]): boolean {
    if (left.length !== right.length) return true;
    for (let index = 0; index < left.length; index++) if (!this.sameValue(left[index], right[index])) return true;
    return false;
  }

  private activeIdentityChanged(left: readonly AgentStateRow[], right: readonly AgentStateRow[]): boolean {
    if (left.length !== right.length) return true;
    return left.some((row, index) => {
      const previous = right[index];
      return row.key !== previous.key || row.state !== previous.state || row.rootThreadId !== previous.rootThreadId ||
        row.parentThreadId !== previous.parentThreadId || row.parentJobId !== previous.parentJobId ||
        row.parentTaskIndex !== previous.parentTaskIndex || row.threadId !== previous.threadId ||
        row.label !== previous.label || row.canOpen !== previous.canOpen;
    });
  }

  private hasWorkingRows(): boolean {
    return this.scopedWorking || this.globalActiveRows.some(row => row.state === 'working');
  }

  private activeRows(snapshot: AgentStateSnapshot, actionableRowKeys: ReadonlySet<string>): AgentStateRow[] {
    const activeStates = new Set<AgentStateRow['state']>(['queued', 'working', 'parked', 'quiet', 'blocked']);
    const rows = new Map(snapshot.rows.filter(row => activeStates.has(row.state) || actionableRowKeys.has(row.key)).map(row => [row.key, row]));
    return [...rows.values()];
  }

  private sameValue(left: unknown, right: unknown, pairs = new WeakMap<object, WeakSet<object>>()): boolean {
    if (Object.is(left, right)) return true;
    if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;
    if (Array.isArray(left) !== Array.isArray(right)) return false;

    const paired = pairs.get(left) ?? new WeakSet<object>();
    if (paired.has(right)) return true;
    paired.add(right);
    pairs.set(left, paired);

    const leftRecord = left as Record<string, unknown>;
    const rightRecord = right as Record<string, unknown>;
    const leftKeys = Object.keys(leftRecord);
    const rightKeys = Object.keys(rightRecord);
    return leftKeys.length === rightKeys.length && leftKeys.every(key =>
      Object.prototype.hasOwnProperty.call(rightRecord, key) && this.sameValue(leftRecord[key], rightRecord[key], pairs));
  }

  private rowsForThread(snapshot: AgentStateSnapshot, threadId: string | undefined): AgentStateRow[] {
    if (!threadId) return [];
    const builder = new AgentTreeBuilder(snapshot.rows);
    const rootRows = snapshot.rows.filter(row => row.rootThreadId === threadId);
    const parentTree = builder.forParentThread(threadId);
    const parentRows = builder.flatten(parentTree).map(node => node.row);
    if (rootRows.length) return this.rowsFromTrees(builder, builder.forThread(threadId), parentTree);

    const matches = snapshot.rows.filter(row => row.threadId === threadId && row.rootThreadId !== null);
    const rootIds = [...new Set(matches.map(row => row.rootThreadId!))];
    if (rootIds.length === 1 && matches.length) {
      const matchingKeys = new Set(matches.map(row => row.key));
      const rows: AgentStateRow[] = [];
      const collect = (node: AgentTreeNode, inMatchedSubtree = false): void => {
        const include = inMatchedSubtree || matchingKeys.has(node.row.key);
        if (include) rows.push(node.row);
        for (const child of node.children) collect(child, include);
      };
      for (const node of builder.forThread(rootIds[0])) collect(node);
      if (parentRows.length) return this.rowsFromTrees(builder, builder.forRows(rows), parentTree);
      return rows;
    }

    return parentRows;
  }

  private rowsFromTrees(builder: AgentTreeBuilder, ...trees: readonly AgentTreeNode[][]): AgentStateRow[] {
    const rows = new Map<string, AgentStateRow>();
    for (const tree of trees) for (const node of builder.flatten(tree)) rows.set(node.row.key, node.row);
    return builder.flatten(builder.forRows([...rows.values()])).map(node => node.row);
  }

  private stop(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.timerDueAt = null;
  }
}
