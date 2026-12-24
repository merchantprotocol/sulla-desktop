// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';

import type { RedisClient } from '../database/RedisClient';
import { RedisHeartbeatRunLeaseStore } from '../app/Repositories/HeartbeatRunLeaseRepository';
import type { HeartbeatWakeBatch } from './HeartbeatWakeCoalescer';

export { HEARTBEAT_RUN_LEASE_KEY, HEARTBEAT_PENDING_WORK_KEY, RedisHeartbeatRunLeaseStore } from '../app/Repositories/HeartbeatRunLeaseRepository';
export type { HeartbeatLeaseRedisClientSource } from '../app/Repositories/HeartbeatRunLeaseRepository';

export const HEARTBEAT_RUN_LEASE_TTL_MS = 60_000;
export const HEARTBEAT_RUN_LEASE_RENEW_MS = 20_000;
/**
 * Hard cap on one leased Heartbeat cycle. Past this the owner stops renewing,
 * aborts the cycle and releases the lease so a hung graph run cannot hold the
 * singleton lock for the life of the process.
 */
export const HEARTBEAT_MAX_RUN_DURATION_MS = 45 * 60_000;
/**
 * After the max-run cap aborts a hung cycle, wait this long for the cooperative
 * abort to settle before releasing the lease, so a new cycle cannot overlap the
 * old one on thread 'heartbeat'.
 */
export const HEARTBEAT_HUNG_RUN_ABORT_GRACE_MS = 30_000;

export interface HeartbeatRunLeaseOwner {
  bootId: string;
  hostId: string;
  processId: number;
  token: string;
}

export interface HeartbeatWorkflowRecoveryRequest {
  executionId: string;
  workflowId: string;
  workflowName: string;
}

export interface HeartbeatLeaseWork {
  count: number;
  reasons: string[];
  workflowRecoveries: HeartbeatWorkflowRecoveryRequest[];
}

export interface HeartbeatLeaseClaim {
  acquired: boolean;
  owner: HeartbeatRunLeaseOwner;
}

/** Result of a token-fenced cycle completion; the lease is always released. */
export interface HeartbeatLeaseCompletion {
  /** Durable work still queued. Any follow-up must re-enter the run gate and claim afresh. */
  pending: HeartbeatLeaseWork;
}

/** @deprecated Completion no longer hands the lease to a follow-up owner. */
export type HeartbeatLeaseHandoff = HeartbeatLeaseCompletion;

export interface HeartbeatRunLeaseStore {
  claim(owner: HeartbeatRunLeaseOwner, reason: string, initialWork: HeartbeatLeaseWork, ttlMs: number): Promise<boolean>;
  /** Appends to durable pending work only while a lease exists; false means no active owner. */
  queueWake(reason: string, workflowRecovery: HeartbeatWorkflowRecoveryRequest | undefined, ttlMs: number): Promise<boolean>;
  /** Appends work to the durable (non-expiring) pending record, lease or not. */
  defer(work: HeartbeatLeaseWork): Promise<void>;
  /** Reads the durable pending record without draining it. */
  pending(): Promise<HeartbeatLeaseWork>;
  /** Token-fenced: marks the cycle started and drains durable pending work into it. */
  begin(owner: HeartbeatRunLeaseOwner, ttlMs: number): Promise<HeartbeatLeaseWork | null>;
  renew(owner: HeartbeatRunLeaseOwner, ttlMs: number): Promise<boolean>;
  /** Token-fenced lease delete at cycle end; pending work stays durable. Null when another owner holds it. */
  complete(owner: HeartbeatRunLeaseOwner): Promise<HeartbeatLeaseCompletion | null>;
  /** Token-fenced delete. Returns the durable pending work (not drained), or null when another owner holds it. */
  release(owner: HeartbeatRunLeaseOwner): Promise<HeartbeatLeaseWork | null>;
}

export interface HeartbeatLeaseProcessLiveness {
  isAlive(owner: Pick<HeartbeatRunLeaseOwner, 'hostId' | 'processId'>): boolean;
}

export class NodeHeartbeatLeaseProcessLiveness implements HeartbeatLeaseProcessLiveness {
  isAlive(owner: Pick<HeartbeatRunLeaseOwner, 'hostId' | 'processId'>): boolean {
    if (owner.hostId !== hostname()) return true;
    const processId = owner.processId;
    if (!Number.isSafeInteger(processId) || processId <= 0) return true;
    try {
      process.kill(processId, 0);
      return true;
    } catch (error) {
      // ESRCH is the only proof that the recorded owner process is gone. EPERM
      // and unknown errors conservatively leave the lease to Redis's TTL.
      return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
  }
}

export interface HeartbeatLeaseRenewal {
  stop(): void;
}

/** Receives the two ways a leased cycle can end without its own completion. */
export interface HeartbeatLeaseRenewalListener {
  /** Redis no longer holds this owner's token (or renewal errored). */
  onLeaseLost(error?: unknown): void;
  /** The cycle ran past the max run duration; renewal has already stopped. */
  onRunDurationExceeded(elapsedMs: number): void;
}

/** One cycle's renewal loop: renews every interval until stopped, lost, or capped. */
export class HeartbeatLeaseRenewalLoop implements HeartbeatLeaseRenewal {
  private stopped = false;
  private inFlight = false;
  private readonly startedMs: number;
  private readonly renewTimer: ReturnType<typeof setInterval>;
  private readonly capTimer: ReturnType<typeof setTimeout>;

  constructor(
    private readonly store: HeartbeatRunLeaseStore,
    private readonly owner: HeartbeatRunLeaseOwner,
    private readonly listener: HeartbeatLeaseRenewalListener,
    private readonly ttlMs: number,
    renewEveryMs: number,
    maxRunMs: number,
    private readonly now: () => number = Date.now,
  ) {
    this.startedMs = this.now();
    this.renewTimer = setInterval(() => this.renew(), renewEveryMs);
    this.capTimer = setTimeout(() => this.expire(), maxRunMs);
    (this.renewTimer as any).unref?.();
    (this.capTimer as any).unref?.();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.renewTimer);
    clearTimeout(this.capTimer);
  }

  private renew(): void {
    if (this.stopped || this.inFlight) return;
    this.inFlight = true;
    void this.store.renew(this.owner, this.ttlMs)
      .then(renewed => { if (!renewed) this.lose(new Error('Heartbeat run lease ownership was lost.')); })
      .catch(error => this.lose(error))
      .finally(() => { this.inFlight = false; });
  }

  private lose(error: unknown): void {
    if (this.stopped) return;
    this.stop();
    this.listener.onLeaseLost(error);
  }

  private expire(): void {
    if (this.stopped) return;
    this.stop();
    this.listener.onRunDurationExceeded(this.now() - this.startedMs);
  }
}

/** Owns per-process identity and lease renewal policy; all expiry is Redis-side. */
export class HeartbeatRunLease {
  private static readonly processBootId = randomUUID();
  private readonly hostId = hostname();

  static withRedis(redis: RedisClient): HeartbeatRunLease {
    return new HeartbeatRunLease(new RedisHeartbeatRunLeaseStore(redis, new NodeHeartbeatLeaseProcessLiveness()));
  }

  constructor(
    private readonly store: HeartbeatRunLeaseStore,
    private readonly processId = process.pid,
    private readonly ttlMs = HEARTBEAT_RUN_LEASE_TTL_MS,
    private readonly renewEveryMs = HEARTBEAT_RUN_LEASE_RENEW_MS,
    readonly maxRunMs = HEARTBEAT_MAX_RUN_DURATION_MS,
    readonly hungRunAbortGraceMs = HEARTBEAT_HUNG_RUN_ABORT_GRACE_MS,
  ) {}

  async claim(reason: string, initialWork: HeartbeatWakeBatch): Promise<HeartbeatLeaseClaim> {
    const owner: HeartbeatRunLeaseOwner = {
      bootId: HeartbeatRunLease.processBootId,
      hostId: this.hostId,
      processId: this.processId,
      token: randomUUID(),
    };
    const work: HeartbeatLeaseWork = {
      count: initialWork.count,
      reasons: [...initialWork.reasons],
      workflowRecoveries: initialWork.workflowRecoveries.map(item => ({ ...item })),
    };
    const acquired = await this.store.claim(owner, reason, work, this.ttlMs);
    return { acquired, owner };
  }

  queueWake(reason: string, workflowRecovery?: HeartbeatWorkflowRecoveryRequest): Promise<boolean> {
    return this.store.queueWake(reason, workflowRecovery, this.ttlMs);
  }

  defer(work: HeartbeatWakeBatch): Promise<void> {
    return this.store.defer({
      count: work.count,
      reasons: [...work.reasons],
      workflowRecoveries: work.workflowRecoveries.map(item => ({ ...item })),
    });
  }

  pending(): Promise<HeartbeatLeaseWork> {
    return this.store.pending();
  }

  begin(owner: HeartbeatRunLeaseOwner): Promise<HeartbeatLeaseWork | null> {
    return this.store.begin(owner, this.ttlMs);
  }

  release(owner: HeartbeatRunLeaseOwner): Promise<HeartbeatLeaseWork | null> {
    return this.store.release(owner);
  }

  complete(owner: HeartbeatRunLeaseOwner): Promise<HeartbeatLeaseCompletion | null> {
    return this.store.complete(owner);
  }

  renewPeriodically(owner: HeartbeatRunLeaseOwner, listener: HeartbeatLeaseRenewalListener): HeartbeatLeaseRenewal {
    return new HeartbeatLeaseRenewalLoop(this.store, owner, listener, this.ttlMs, this.renewEveryMs, this.maxRunMs);
  }
}
