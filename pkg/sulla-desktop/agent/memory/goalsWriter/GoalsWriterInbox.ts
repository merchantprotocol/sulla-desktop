// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';
import type {
  ClaimedGoalsWriterConversation,
  GoalsWriterInboxCompletion,
  GoalsWriterInboxRepository,
} from './GoalsWriterInboxRepository';

export interface GoalsWriterInboxLogger {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
}

export interface GoalsWriterInboxOptions {
  readonly settleMs: number;
  readonly leaseMs: number;
  readonly reclaimIntervalMs: number;
}

const DEFAULT_OPTIONS: Readonly<GoalsWriterInboxOptions> = Object.freeze({
  settleMs: 5_000,
  leaseMs: 15 * 60_000,
  reclaimIntervalMs: 60_000,
});

/** Coalescing and lease lifecycle for the goals-only inbox table. */
export class GoalsWriterInbox {
  private readonly listeners = new Set<() => void>();
  private readonly ownerId = randomUUID();
  private readonly options: GoalsWriterInboxOptions;
  private started = false;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly repository: GoalsWriterInboxRepository,
    options: Partial<GoalsWriterInboxOptions> = {},
    private readonly logger: GoalsWriterInboxLogger = console,
    private readonly createBatchId: () => string = randomUUID,
  ) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    const reclaimed = await this.repository.reclaimStale(this.ownerId, this.options.leaseMs);
    this.log('start', { reclaimed });
    this.sweepTimer = setInterval(() => {
      void this.reclaim().catch(() => this.log('reclaim_failed', {}));
    }, this.options.reclaimIntervalMs);
    (this.sweepTimer as { unref?: () => void }).unref?.();
    this.wake();
  }

  stop(): void {
    this.started = false;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.sweepTimer = null;
    this.wakeTimer = null;
    this.listeners.clear();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async notify(conversationId: string): Promise<void> {
    const id = String(conversationId || '').trim();
    if (!id || !this.started) return;
    await this.repository.notify(id);
    this.log('notify', { conversationId: id });
    this.wake();
  }

  claimNext(): Promise<ClaimedGoalsWriterConversation | null> {
    return this.repository.claimNext(this.ownerId, this.createBatchId(), this.options.settleMs);
  }

  async complete(batchId: string): Promise<GoalsWriterInboxCompletion> {
    const result = await this.repository.complete(batchId);
    this.log('complete', { batchId, ...result });
    if (result.requeued > 0) this.wakeAfter(this.options.settleMs);
    return result;
  }

  async release(batchId: string, delayMs: number): Promise<boolean> {
    const released = await this.repository.release(batchId, delayMs);
    this.log('release', { batchId, released, delayMs });
    if (released) this.wakeAfter(delayMs);
    return released;
  }

  async park(batchId: string, reason: string): Promise<boolean> {
    const parked = await this.repository.park(batchId);
    this.log('park', { batchId, parked, reason });
    return parked;
  }

  async armNextEligible(): Promise<void> {
    const delay = await this.repository.nextEligibleInMs(this.options.settleMs);
    if (delay !== null) this.wakeAfter(delay);
  }

  private async reclaim(): Promise<void> {
    if (!this.started) return;
    const reclaimed = await this.repository.reclaimStale(this.ownerId, this.options.leaseMs);
    if (reclaimed > 0) {
      this.log('reclaim', { reclaimed });
      this.wake();
    }
  }

  private wakeAfter(delayMs: number): void {
    if (!this.started) return;
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null;
      this.wake();
    }, Math.max(0, Math.floor(delayMs)));
    (this.wakeTimer as { unref?: () => void }).unref?.();
  }

  private wake(): void {
    if (!this.started) return;
    for (const listener of this.listeners) {
      try { listener() } catch { this.log('listener_failed', {}) }
    }
  }

  private log(event: string, values: Record<string, unknown>): void {
    this.logger.info(`[GoalsWriterInbox] ${ JSON.stringify({ event, ...values }) }`);
  }
}
