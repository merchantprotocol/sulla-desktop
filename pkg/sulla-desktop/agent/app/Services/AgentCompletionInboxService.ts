// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { Service } from '@sulla/foundation';
import type { AgentJob, AgentJobResult, AgentJobTask } from '../../tools/agents/jobRegistry';
import { CompletionFormatter } from './CompletionFormatter';
import { CompletionIdleDispatcher, type CompletionDispatch } from './CompletionIdleDispatcher';
import { CompletionKey } from './CompletionKey';
import { CompletionRequeueBackoff } from './CompletionRequeueBackoff';
import { HeartbeatThreadIdentity } from '../../services/HeartbeatThreadIdentity';



export interface AgentTerminalNotice {
  status: 'stopped' | 'failed';
  reason: string;
  stoppedBy?: AgentJob['stoppedBy'] | AgentJobTask['stoppedBy'];
}

export interface PendingCompletion {
  jobId: string;
  taskIndex: number;
  /** Stable parent-input identity shared by accepted-return, settlement and recovery delivery. */
  inputProducerId?: string;
  results: AgentJobResult[];
  /** This result came from the durable return_result acceptance point, not runner settlement. */
  acceptedResult?: boolean;
  /** Child was launched from a reused completed delegated chat and may wake that chat directly. */
  detachedFromParentJob?: boolean;
  failureReason?: string;
  terminal?: AgentTerminalNotice;
  notice?: string;
  noticeKind?: 'stall' | 'decision' | 'decision-fyi';
  stall?: { childThread: string; baseline: string; label?: string; hungTool?: string };
  dedupeKey?: string;
  queuedAtMs?: number;
  /** Header only: a failed manager handed this result up. Never part of the completion identity. */
  orphanedFrom?: OrphanedCompletionOrigin;
}

/** Where an orphaned completion came from; informational, so rerouting keeps the child's identity. */
export interface OrphanedCompletionOrigin {
  managerJobId: string;
  taskIndex: number;
  reason: string;
}

/** The thread a completion is being moved away from. */
export interface CompletionTransferSource {
  threadId?: string;
  /** The exact entry the failed owner claimed (its take() copy), when it still has it. */
  claimed?: PendingCompletion;
}

interface CompletionInbox {
  entries: PendingCompletion[];
  stopped: boolean;
}

interface CompletionClaim {
  channel: string;
  threadId: string;
  claimedAtMs: number;
  generation: number;
  owner: PendingCompletion;
}

/** Synchronous authoritative predicate: true means some execution/handoff/admission owner still owns this thread. */
export type CompletionRecoveryOwnershipGuard = (channel: string, threadId: string) => boolean;

/** Owns the per-thread, per-task completion queue with no fixed delivery delay. */
export class AgentCompletionInboxService extends Service {
  private static readonly ACKNOWLEDGED_KEY_LIMIT = 2048;
  /** Keep the recovery-only lease aligned with the existing recovery sweep cadence. */
  static readonly CLAIM_RECOVERY_MINIMUM_AGE_MS = 120_000;
  private validateStall?: (channel: string, threadId: string, entry: PendingCompletion) => Promise<boolean>;
  private readonly inboxes = new Map<string, CompletionInbox>();
  private readonly claimedKeys = new Map<string, CompletionClaim>();
  private readonly claimTokens = new WeakMap<PendingCompletion, number>();
  private readonly claimRecoveryInProgress = new Set<string>();
  private readonly acknowledgedKeys = new Set<string>();
  private claimGeneration = 0;

  constructor(
    private readonly idleDispatcher: CompletionIdleDispatcher,
    private readonly formatter: CompletionFormatter,
    private readonly backoff: CompletionRequeueBackoff = new CompletionRequeueBackoff(),
    private readonly clock: () => number = Date.now,
    private readonly heartbeatThreadIdentity = new HeartbeatThreadIdentity(),
  ) {
    super();
  }

  registerIdleDispatcher(dispatcher: CompletionDispatch): void {
    this.idleDispatcher.register(dispatcher);
  }

  registerStallValidator(validate: NonNullable<AgentCompletionInboxService['validateStall']>): void {
    this.validateStall = validate;
  }

  async currentEntries(channel: string, threadId: string, entries: PendingCompletion[]): Promise<PendingCompletion[]> {
    const keep = await Promise.all(entries.map(async entry => {
      if (entry.noticeKind !== 'stall') return true;
      if (await this.validateStall?.(channel, threadId, entry)) return true;
      this.releaseClaim(entry);
      return false;
    }));
    return entries.filter((_entry, index) => keep[index]);
  }

  enqueue(channel: string, threadId: string, completion: PendingCompletion): boolean {
    return this.enqueueInternal(channel, threadId, completion, true);
  }

  /** Queue an informational entry for the next real turn without dispatching or waking it. */
  enqueueQuietly(channel: string, threadId: string, completion: PendingCompletion): boolean {
    return this.enqueueInternal(channel, threadId, completion, false);
  }

  /** Replays a durable winner and reissues its wake hint even if this process already has the queued identity. */
  replay(channel: string, threadId: string, completion: PendingCompletion, notify = true): boolean {
    const inserted = this.enqueueInternal(channel, threadId, completion, false);
    if (notify) this.notifyReady(channel, threadId);
    return inserted;
  }

  /**
   * Recovery-only lease backstop. The guard is deliberately synchronous and
   * must report true while any live run, dispatch handoff, or admission wait
   * owns the thread; false certifies that replay may compete for normal admission.
   * Missing/failed evidence never releases a claim.
   */
  replayExpiredClaim(
    channel: string,
    threadId: string,
    completion: PendingCompletion,
    isThreadExecutionOwned: CompletionRecoveryOwnershipGuard,
    minimumAgeMs = AgentCompletionInboxService.CLAIM_RECOVERY_MINIMUM_AGE_MS,
    notify = false,
  ): boolean {
    threadId = this.canonicalThreadId(channel, threadId);
    const key = this.entryKey(completion);
    const claim = this.claimedKeys.get(key);
    if (
      !claim ||
      claim.channel !== channel ||
      claim.threadId !== threadId ||
      this.clock() - claim.claimedAtMs < minimumAgeMs ||
      this.claimRecoveryInProgress.has(key)
    ) return false;

    this.claimRecoveryInProgress.add(key);
    try {
      let owned: boolean;
      try {
        owned = isThreadExecutionOwned(claim.channel, claim.threadId);
      } catch {
        return false;
      }
      if (owned || this.claimedKeys.get(key) !== claim) return false;

      // Invalidate only the observed generation before passing through normal
      // enqueue/deduplication. A late handler's ack/requeue can no longer
      // remove or replace the newly admitted claim.
      this.claimedKeys.delete(key);
      this.claimTokens.delete(claim.owner);
      const inserted = this.enqueueInternal(channel, threadId, completion, false);
      if (!inserted) return false;
      if (notify) this.notifyReady(channel, threadId);
      return true;
    } finally {
      this.claimRecoveryInProgress.delete(key);
    }
  }

  /**
   * True when this completion identity is already settled or waiting outside
   * the given thread: acknowledged by a consuming turn, scheduled for a backoff
   * retry, or queued in ANOTHER thread's inbox (for example an orphan reroute).
   * Recovery must not add another copy. A copy queued in the target thread is
   * left to ordinary dedupe so recovery can still reissue its wake hint; live
   * claims are left to the recovery lease backstop.
   */
  isSettledOrQueuedElsewhere(completion: PendingCompletion, channel: string, threadId: string): boolean {
    const key = this.entryKey(completion);
    if (this.acknowledgedKeys.has(key) || this.backoff.isWaiting(key)) return true;
    const target = this.keyFor(channel, threadId);
    for (const [inboxKey, inbox] of this.inboxes) {
      if (inboxKey !== target && inbox.entries.some(entry => this.entryKey(entry) === key)) return true;
    }
    return false;
  }

  /**
   * Moves a completion away from a thread whose owner failed, into another
   * thread's inbox, under the SAME identity. The source thread's claim and any
   * queued copy are dropped so exactly one copy exists. A completion a turn
   * already consumed, or one claimed by some other thread, is never moved.
   */
  transfer(source: CompletionTransferSource, channel: string, threadId: string, completion: PendingCompletion): boolean {
    threadId = this.canonicalThreadId(channel, threadId);
    const sourceThreadId = source.threadId ? this.canonicalThreadId(channel, source.threadId) : undefined;
    const key = this.entryKey(completion);
    if (this.acknowledgedKeys.has(key)) return false;
    const claim = this.claimedKeys.get(key);
    if (claim && !this.releaseOwnedClaim(source.claimed ?? completion, key)) {
      if (!sourceThreadId || claim.threadId !== sourceThreadId) return false;
      this.claimedKeys.delete(key);
      this.claimTokens.delete(claim.owner);
    }
    if (sourceThreadId) this.dropQueued(sourceThreadId, key);
    return this.enqueueInternal(channel, threadId, completion, true);
  }

  private dropQueued(sourceThreadId: string, key: string): void {
    for (const [inboxKey, inbox] of this.inboxes) {
      if (!inboxKey.endsWith(`|${ sourceThreadId }`)) continue;
      inbox.entries = inbox.entries.filter(entry => this.entryKey(entry) !== key);
      if (!inbox.entries.length && !inbox.stopped) this.inboxes.delete(inboxKey);
    }
  }

  private enqueueInternal(channel: string, threadId: string, completion: PendingCompletion, dispatch: boolean): boolean {
    threadId = this.canonicalThreadId(channel, threadId);
    const key = this.keyFor(channel, threadId);
    const inbox = this.inboxes.get(key) ?? { entries: [], stopped: false };
    const queuedCompletion = {
      ...completion,
      inputProducerId: completion.inputProducerId ?? CompletionKey.inputProducerId(completion),
      ...(completion.queuedAtMs === undefined ? { queuedAtMs: this.clock() } : {}),
    };
    const entryKey = this.entryKey(completion);
    const duplicate = this.claimedKeys.has(entryKey) || this.acknowledgedKeys.has(entryKey) || this.backoff.isWaiting(entryKey) ||
      inbox.entries.some(entry => this.entryKey(entry) === entryKey);
    if (!duplicate) {
      inbox.entries.push(queuedCompletion);
      // Accepted returns carry their durable returnedAt as queuedAtMs. Sorting
      // by that timestamp repairs post-persistence scheduling inversions while
      // remaining stable for equal timestamps and ordinary FIFO inbox entries.
      inbox.entries.sort((left, right) => (left.queuedAtMs ?? 0) - (right.queuedAtMs ?? 0));
    }
    this.inboxes.set(key, inbox);
    if (dispatch && !inbox.stopped && !duplicate) this.idleDispatcher.dispatch(channel, threadId);
    return !duplicate;
  }

  notifyReady(channel: string, threadId: string): void {
    threadId = this.canonicalThreadId(channel, threadId);
    const inbox = this.inboxes.get(this.keyFor(channel, threadId));
    if (!inbox?.stopped && inbox?.entries.length) this.idleDispatcher.dispatch(channel, threadId);
  }

  setStopped(channel: string, threadId: string, stopped: boolean): void {
    const inbox = this.inboxes.get(this.keyFor(channel, threadId));
    if (inbox) inbox.stopped = stopped;
  }

  take(channel: string, threadId: string): PendingCompletion[] {
    threadId = this.canonicalThreadId(channel, threadId);
    const key = this.keyFor(channel, threadId);
    const inbox = this.inboxes.get(key);
    if (!inbox?.entries.length) return [];
    // Every delivery gets its own identity. Quiet requeue can retain its object,
    // but a later take must not let an old handler resolve the new claim token.
    const entries = inbox.entries.splice(0).map(entry => ({ ...entry }));
    for (const entry of entries) {
      const generation = ++this.claimGeneration;
      this.claimedKeys.set(this.entryKey(entry), {
        channel,
        threadId,
        claimedAtMs: this.clock(),
        generation,
        owner: entry,
      });
      this.claimTokens.set(entry, generation);
    }
    inbox.stopped = false;
    this.inboxes.delete(key);
    return entries;
  }

  /** True while completions for this thread are still queued (not yet taken). */
  hasQueued(channel: string, threadId: string): boolean {
    return (this.inboxes.get(this.keyFor(channel, threadId))?.entries.length ?? 0) > 0;
  }

  /** True while any completion for this thread is queued (on a non-stopped inbox) or currently claimed on any channel. */
  hasPendingForThread(threadId: string): boolean {
    if (!threadId) return false;
    const suffix = `|${ threadId }`;
    for (const [inboxKey, inbox] of this.inboxes) {
      if (!inbox.stopped && inbox.entries.length > 0 && inboxKey.endsWith(suffix)) return true;
    }
    for (const claim of this.claimedKeys.values()) {
      if (claim.threadId === threadId) return true;
    }
    return false;
  }

  /** Read a stable snapshot without claiming or removing queued entries. */
  peek(channel: string, threadId: string, limit: number): PendingCompletion[] {
    const entries = this.inboxes.get(this.keyFor(channel, threadId))?.entries ?? [];
    return entries.slice(0, Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : entries.length);
  }

  /** Remove only the requested queued identities after their durable ack succeeds. */
  acknowledgePending(channel: string, threadId: string, ids: string[]): void {
    const key = this.keyFor(channel, threadId), inbox = this.inboxes.get(key), requested = new Set(ids);
    if (!inbox || !requested.size) return;
    inbox.entries = inbox.entries.filter(entry => {
      const key = this.entryKey(entry);
      if (!requested.has(key)) return true;
      this.rememberAcknowledged(key);
      return false;
    });
    if (!inbox.entries.length && !inbox.stopped) this.inboxes.delete(key);
  }

  acknowledge(entry: PendingCompletion): void {
    const key = this.entryKey(entry);
    if (!this.releaseOwnedClaim(entry, key)) return;
    this.rememberAcknowledged(key);
  }

  private rememberAcknowledged(key: string): void {
    this.acknowledgedKeys.delete(key);
    this.acknowledgedKeys.add(key);
    while (this.acknowledgedKeys.size > AgentCompletionInboxService.ACKNOWLEDGED_KEY_LIMIT) {
      const oldest = this.acknowledgedKeys.values().next().value as string | undefined;
      if (oldest === undefined) break;
      this.acknowledgedKeys.delete(oldest);
    }
  }

  requeue(channel: string, threadId: string, entry: PendingCompletion): boolean {
    const key = this.entryKey(entry);
    if (!this.releaseOwnedClaim(entry, key, { channel, threadId })) return false;
    this.acknowledgedKeys.delete(key);
    return this.enqueue(channel, threadId, entry);
  }

  /**
   * Hands a claimed completion back after its delivery FAILED. It returns to
   * the inbox (and wakes the idle dispatcher) only after an exponential,
   * capped delay, so a persistent failure cannot become a hot retry loop.
   * Returns the delay in ms, or -1 when a retry is pending or this delivery
   * no longer owns the claim.
   */
  requeueAfterFailure(channel: string, threadId: string, entry: PendingCompletion): number {
    const key = this.entryKey(entry);
    if (!this.releaseOwnedClaim(entry, key, { channel, threadId })) return -1;
    this.acknowledgedKeys.delete(key);
    return this.backoff.schedule(key, () => this.enqueue(channel, threadId, entry));
  }

  /**
   * Hands a claimed completion back to a thread whose turn is still running,
   * without waking the dispatcher: that run's own end drains the inbox.
   */
  requeueQuietly(channel: string, threadId: string, entry: PendingCompletion): void {
    const key = this.entryKey(entry);
    if (!this.releaseOwnedClaim(entry, key, { channel, threadId })) return;
    this.acknowledgedKeys.delete(key);
    if (this.backoff.isWaiting(key)) return;
    const inboxKey = this.keyFor(channel, threadId);
    const inbox = this.inboxes.get(inboxKey) ?? { entries: [], stopped: false };
    if (!inbox.entries.some(existing => this.entryKey(existing) === key)) {
      inbox.entries.push(entry);
      inbox.entries.sort((left, right) => (left.queuedAtMs ?? 0) - (right.queuedAtMs ?? 0));
    }
    this.inboxes.set(inboxKey, inbox);
  }

  /** Drops this process's claim without redelivering; the durable record still holds it for recovery. */
  releaseClaim(entry: PendingCompletion): void {
    this.releaseOwnedClaim(entry, this.entryKey(entry));
  }

  format(entries: PendingCompletion[]): string {
    return this.formatter.format(entries);
  }

  stop(): void {
    for (const inbox of this.inboxes.values()) inbox.stopped = true;
  }

  clear(): void {
    this.inboxes.clear();
    this.claimedKeys.clear();
    this.claimRecoveryInProgress.clear();
    this.acknowledgedKeys.clear();
    this.backoff.clear();
    this.idleDispatcher.clear();
  }

  dispose(): void {
    this.stop();
    this.inboxes.clear();
    this.claimedKeys.clear();
    this.claimRecoveryInProgress.clear();
    this.acknowledgedKeys.clear();
    this.backoff.clear();
    this.idleDispatcher.clear();
  }

  pendingCount(): number {
    return Array.from(this.inboxes.values()).reduce((count, inbox) => count + inbox.entries.length, 0);
  }

  private entryKey(entry: PendingCompletion): string {
    return CompletionKey.of(entry);
  }

  private releaseOwnedClaim(
    entry: PendingCompletion,
    key: string,
    route?: Pick<CompletionClaim, 'channel' | 'threadId'>,
  ): boolean {
    const canonicalRoute = route
      ? { channel: route.channel, threadId: this.canonicalThreadId(route.channel, route.threadId) }
      : undefined;
    const generation = this.claimTokens.get(entry);
    const claim = this.claimedKeys.get(key);
    if (
      generation === undefined ||
      !claim ||
      claim.generation !== generation ||
      claim.owner !== entry ||
      (canonicalRoute && (claim.channel !== canonicalRoute.channel || claim.threadId !== canonicalRoute.threadId))
    ) return false;
    this.claimedKeys.delete(key);
    this.claimTokens.delete(entry);
    return true;
  }

  private keyFor(channel: string, threadId: string): string {
    return `${ channel }|${ this.canonicalThreadId(channel, threadId) }`;
  }

  private canonicalThreadId(channel: string, threadId: string): string {
    return this.heartbeatThreadIdentity.canonicalizeChannelThreadId(channel, threadId);
  }
}
