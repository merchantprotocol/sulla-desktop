// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';

import { MemoryDomainCatalog } from './MemoryDomainCatalog';
import type { MemoryDomain } from './MemoryDomainCatalog';
import type { InboxWakeListener, MemoryWriterInboxWakeHub } from './MemoryWriterInboxWakeHub';
import type {
  ClaimedInboxThread, InboxAckOutcome, InboxDomainCounts, MemoryWriterInboxRepository,
} from '../../app/Repositories/MemoryWriterInboxRepository';

export interface MemoryWriterInboxOptions {
  /** A row is claimable only after this much quiet since its last notify (persistence settle window). */
  settleMs: number;
  /** A claim older than this is presumed dead and handed back. */
  leaseMs: number;
  /** How often the stale-claim sweep runs. */
  reclaimIntervalMs: number;
  /** Delay before a deferred thread is offered again. */
  deferMs: number;
  /** Claims a row may take before defer stops releasing it (1 = no defers). */
  maxAttempts: number;
  /** Claims a failing thread may take before the writer parks it (acks it unreviewed) so it cannot stall the domain. */
  maxFailedAttempts: number;
}

export const DEFAULT_MEMORY_WRITER_INBOX_OPTIONS: Readonly<MemoryWriterInboxOptions> = Object.freeze({
  settleMs:          5_000,
  leaseMs:           15 * 60_000,
  reclaimIntervalMs: 60_000,
  deferMs:           15_000,
  maxAttempts:       2,
  maxFailedAttempts: 5,
});

export interface MemoryWriterInboxBatch {
  batchId: string;
  domain: MemoryDomain;
  claimedAt: number;
  threads: ClaimedInboxThread[];
  /** Distinct thread ids, oldest notification first. */
  threadIds: string[];
}

export interface InboxBatchRecord { batchId: string; size: number; at: number }

export interface InboxDomainStats extends InboxDomainCounts {
  lastClaim: InboxBatchRecord | null;
  lastAck: (InboxBatchRecord & InboxAckOutcome) | null;
  outstandingBatches: number;
}

export interface MemoryWriterInboxStats {
  ownerId: string;
  started: boolean;
  options: MemoryWriterInboxOptions;
  domains: InboxDomainStats[];
}

export interface InboxLogger {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
}

export interface InboxIntervalPort {
  every(callback: () => void, intervalMs: number): unknown;
  cancel(handle: unknown): void;
}

/** setInterval, unref'd so the sweep never keeps the process alive. */
export class NodeInboxInterval implements InboxIntervalPort {
  every(callback: () => void, intervalMs: number): unknown {
    const handle = setInterval(callback, intervalMs);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  }

  cancel(handle: unknown): void {
    clearInterval(handle as ReturnType<typeof setInterval>);
  }
}

/**
 * Durable aggregator in front of the eight singleton memory writers.
 *
 * - notify(threadId): one upsert covering all domains; repeat notifies coalesce.
 * - claimBatch(domain): atomically takes every eligible row of the domain as
 *   one batch of distinct thread ids.
 * - ack(batchId): completes the batch; rows re-notified during the claim go
 *   back to the queue (never lost).
 * - defer/release: hand threads back without completing them.
 * - start(): reclaims claims left by a previous process, then sweeps claims
 *   older than the lease periodically.
 * - subscribe(domain, listener): in-process wake when the domain has work.
 */
export class MemoryWriterInboxService {
  private readonly options: MemoryWriterInboxOptions;
  private readonly outstanding = new Map<string, { domain: MemoryDomain; size: number; at: number }>();
  private readonly lastClaims = new Map<MemoryDomain, InboxBatchRecord>();
  private readonly lastAcks = new Map<MemoryDomain, InboxBatchRecord & InboxAckOutcome>();
  private startPromise: Promise<void> | null = null;
  private sweepHandle: unknown = null;

  constructor(
    private readonly repository: MemoryWriterInboxRepository,
    private readonly wakeHub: MemoryWriterInboxWakeHub,
    options: Partial<MemoryWriterInboxOptions> = {},
    private readonly logger: InboxLogger = console,
    private readonly interval: InboxIntervalPort = new NodeInboxInterval(),
    private readonly ownerId: string = randomUUID(),
    private readonly createBatchId: () => string = randomUUID,
    private readonly now: () => number = Date.now,
  ) {
    this.options = { ...DEFAULT_MEMORY_WRITER_INBOX_OPTIONS, ...options };
  }

  /** Idempotent. Reclaims dead claims, wakes domains that already have work, arms the sweep. */
  start(): Promise<void> {
    this.startPromise ??= this.runStart().catch((error) => {
      this.startPromise = null;
      throw error;
    });

    return this.startPromise;
  }

  stop(): void {
    if (this.sweepHandle !== null) this.interval.cancel(this.sweepHandle);
    this.sweepHandle = null;
    this.startPromise = null;
    this.wakeHub.dispose();
  }

  subscribe(domain: MemoryDomain, listener: InboxWakeListener): () => void {
    return this.wakeHub.subscribe(MemoryDomainCatalog.require(domain), listener);
  }

  /** Record that a thread finished a turn. One statement for all eight domains. */
  async notify(threadId: string): Promise<void> {
    const id = String(threadId || '').trim();
    if (!id) return;
    await this.start();
    await this.repository.notify(id, MemoryDomainCatalog.ALL);
    this.log('notify', { threadId: id, domains: MemoryDomainCatalog.ALL.length });
    for (const domain of MemoryDomainCatalog.ALL) this.wakeHub.wakeLater(domain, 'settled', this.settleWakeDelayMs());
  }

  /** Claim every eligible row of the domain as one batch, or null when nothing is ready. */
  async claimBatch(domain: MemoryDomain): Promise<MemoryWriterInboxBatch | null> {
    const lane = MemoryDomainCatalog.require(domain);
    await this.start();
    const batchId = this.createBatchId();
    const threads = await this.repository.claimBatch(lane, batchId, this.ownerId, this.options.settleMs);
    if (!threads.length) {
      await this.armNextEligible(lane);

      return null;
    }

    const claimedAt = this.now();
    this.outstanding.set(batchId, { domain: lane, size: threads.length, at: claimedAt });
    this.lastClaims.set(lane, { batchId, size: threads.length, at: claimedAt });
    const oldest = threads.reduce((min, thread) => Math.min(min, thread.firstNotifiedAt.getTime()), Number.POSITIVE_INFINITY);
    this.log('claim', {
      domain:      lane,
      batchId,
      size:        threads.length,
      oldestAgeMs: Number.isFinite(oldest) ? Math.max(0, claimedAt - oldest) : null,
      threadIds:   threads.slice(0, 20).map(thread => thread.threadId),
    });

    return { batchId, domain: lane, claimedAt, threads, threadIds: threads.map(thread => thread.threadId) };
  }

  /** Complete a batch. Threads re-notified while claimed are requeued and the writer is woken. */
  async ack(batchId: string): Promise<InboxAckOutcome> {
    const outcome = await this.repository.ack(batchId);
    const batch = this.outstanding.get(batchId);
    this.outstanding.delete(batchId);
    if (batch) this.lastAcks.set(batch.domain, { batchId, size: batch.size, at: this.now(), ...outcome });
    this.log('ack', { domain: batch?.domain ?? null, batchId, ...outcome, heldMs: batch ? this.now() - batch.at : null });
    if (batch && outcome.requeued > 0) this.wakeHub.wakeLater(batch.domain, 'requeued', this.settleWakeDelayMs());
    if (batch) await this.armNextEligible(batch.domain);

    return outcome;
  }

  /**
   * Whether a claimed thread may be deferred: true while it still has an
   * attempt left. A writer that reads no new messages past its bookmark for
   * a thread may defer it once, covering a turn whose messages were not yet
   * persisted when the settle window elapsed.
   */
  canDefer(thread: ClaimedInboxThread): boolean {
    return thread.attempts < this.options.maxAttempts;
  }

  /** Hand threads back unprocessed for one retry after deferMs. Returns the ids actually released. */
  async defer(batchId: string, threadIds: readonly string[]): Promise<string[]> {
    const released = await this.repository.defer(batchId, threadIds, this.options.deferMs, this.options.maxAttempts);
    const batch = this.outstanding.get(batchId);
    this.log('defer', { domain: batch?.domain ?? null, batchId, requested: threadIds.length, deferred: released.length, deferMs: this.options.deferMs });
    if (batch && released.length) this.wakeHub.wakeLater(batch.domain, 'deferred', this.options.deferMs + MemoryWriterInboxService.WAKE_SLACK_MS);

    return released;
  }

  /** Give a whole batch back without completing it (writer failed). */
  async release(batchId: string): Promise<number> {
    const released = await this.repository.release(batchId);
    const batch = this.outstanding.get(batchId);
    this.outstanding.delete(batchId);
    this.log('release', { domain: batch?.domain ?? null, batchId, released });
    if (batch && released) this.wakeHub.wakeLater(batch.domain, 'requeued', this.settleWakeDelayMs());

    return released;
  }

  /**
   * Whether a thread whose review failed may be handed back for another try.
   * False once it has used maxFailedAttempts claims: the writer then parks it
   * so one poison thread can never stall the whole domain. No-material
   * postpones give their claim back (repository.postpone), so only real
   * failures (and the current claim) count here.
   */
  canRetryFailure(thread: ClaimedInboxThread): boolean {
    return thread.attempts < this.options.maxFailedAttempts;
  }

  /**
   * Hand specific threads of a batch back without completing them (their
   * review failed or never ran). Attempts are kept. The rest of the batch
   * stays claimed for ack.
   */
  async releaseThreads(batchId: string, threadIds: readonly string[]): Promise<number> {
    if (!threadIds.length) return 0;
    const released = await this.repository.releaseThreads(batchId, threadIds);
    const batch = this.outstanding.get(batchId);
    this.log('release_threads', { domain: batch?.domain ?? null, batchId, requested: threadIds.length, released });
    if (batch && released) this.wakeHub.wakeLater(batch.domain, 'requeued', this.settleWakeDelayMs());

    return released;
  }

  /**
   * Hand threads back unreviewed while the writer itself is failing (an
   * outage, not the threads' fault), eligible again after delayMs. Their
   * attempts and no-material postpone counts are not used up, so an outage
   * never parks a thread unreviewed.
   */
  async returnUncounted(batchId: string, threadIds: readonly string[], delayMs: number): Promise<number> {
    if (!threadIds.length) return 0;
    const released = await this.repository.returnUncounted(batchId, threadIds, delayMs);
    const batch = this.outstanding.get(batchId);
    this.log('return_uncounted', { domain: batch?.domain ?? null, batchId, requested: threadIds.length, returned: released, delayMs });
    if (batch && released) this.wakeHub.wakeLater(batch.domain, 'deferred', delayMs + MemoryWriterInboxService.WAKE_SLACK_MS);

    return released;
  }

  /**
   * Hand threads that had no readable material back without completing them,
   * eligible again after delayMs (the writer's growing backoff). Unlike
   * defer, this never runs out: such a thread is never acked unreviewed.
   */
  async postpone(batchId: string, threadIds: readonly string[], delayMs: number): Promise<number> {
    if (!threadIds.length) return 0;
    const released = await this.repository.postpone(batchId, threadIds, delayMs);
    const batch = this.outstanding.get(batchId);
    this.log('postpone', { domain: batch?.domain ?? null, batchId, requested: threadIds.length, postponed: released, delayMs });
    if (batch && released) this.wakeHub.wakeLater(batch.domain, 'deferred', delayMs + MemoryWriterInboxService.WAKE_SLACK_MS);

    return released;
  }

  /** Sweep claims older than the lease (and any left by another process). */
  async reclaimStale(): Promise<number> {
    const rows = await this.repository.reclaimStale(this.ownerId, this.options.leaseMs);
    if (!rows.length) return 0;
    const domains = new Set(rows.map(row => row.domain));
    this.log('reclaim', { reclaimed: rows.length, domains: [...domains] });
    for (const domain of domains) this.wakeHub.wake(domain, 'reclaimed');

    return rows.length;
  }

  /** Queue lag per domain: pending, eligible, claimed, oldest pending age, next eligible, last claim/ack. */
  async stats(): Promise<MemoryWriterInboxStats> {
    const counts = new Map((await this.repository.counts(this.options.settleMs)).map(row => [row.domain, row]));
    const domains = MemoryDomainCatalog.ALL.map(domain => ({
      ...(counts.get(domain) ?? { domain, pending: 0, eligible: 0, claimed: 0, oldestPendingAgeMs: null, nextEligibleInMs: null }),
      lastClaim:          this.lastClaims.get(domain) ?? null,
      lastAck:            this.lastAcks.get(domain) ?? null,
      outstandingBatches: [...this.outstanding.values()].filter(batch => batch.domain === domain).length,
    }));

    return { ownerId: this.ownerId, started: this.startPromise !== null, options: { ...this.options }, domains };
  }

  private static readonly WAKE_SLACK_MS = 250;

  /**
   * The wake hub keeps one timer per domain (the earliest wins), so a short
   * wake can replace a postponed thread's longer one. After every claim and
   * ack, re-arm for the domain's next not-yet-eligible row from the database.
   * Best effort: a failed lookup is logged and never fails the batch.
   */
  private async armNextEligible(domain: MemoryDomain): Promise<void> {
    try {
      const nextInMs = await this.repository.nextEligibleInMs(domain, this.options.settleMs);
      if (nextInMs !== null) this.wakeHub.wakeLater(domain, 'deferred', nextInMs + MemoryWriterInboxService.WAKE_SLACK_MS);
    } catch (error) {
      this.logger.warn('[MemoryWriterInbox] next-eligible lookup failed', { domain, error: error instanceof Error ? error.message : String(error) });
    }
  }

  private settleWakeDelayMs(): number {
    return this.options.settleMs + MemoryWriterInboxService.WAKE_SLACK_MS;
  }

  private async runStart(): Promise<void> {
    await this.reclaimStale();
    for (const row of await this.repository.counts(this.options.settleMs)) {
      if (row.eligible > 0) this.wakeHub.wake(row.domain, 'startup');
      else if (row.nextEligibleInMs !== null) this.wakeHub.wakeLater(row.domain, 'settled', row.nextEligibleInMs + MemoryWriterInboxService.WAKE_SLACK_MS);
    }
    if (this.sweepHandle === null) {
      this.sweepHandle = this.interval.every(() => {
        this.reclaimStale().catch(error => this.logger.warn('[MemoryWriterInbox] stale reclaim failed', { error: error instanceof Error ? error.message : String(error) }));
      }, this.options.reclaimIntervalMs);
    }
  }

  private log(event: string, fields: Record<string, unknown>): void {
    this.logger.info(`[MemoryWriterInbox] ${ JSON.stringify({ event, ownerId: this.ownerId, ...fields }) }`);
  }
}
