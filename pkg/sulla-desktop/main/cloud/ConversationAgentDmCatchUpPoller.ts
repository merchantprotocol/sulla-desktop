// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { A2A_DM_LEDGER_SERVER_ID, type AgentDmSummary } from '../../shared/conversationServerA2a';
import type { ConversationServersA2aScheduledTask, ConversationServersA2aScheduler } from './ConversationServersA2aListener';

export interface ConversationAgentDmPollCursors {
  primeBaseline(dms: ReadonlyArray<{ dmId: string; latestSeq: number }>): Promise<void>;
  load(serverId: string, dmId: string): Promise<number | null>;
  /** True for a DM tombstoned after a 404 read; it is never polled again. */
  isGone(dmId: string): Promise<boolean>;
}

export interface ConversationAgentDmCatchUpPollerDependencies {
  reader: { listDms(): Promise<AgentDmSummary[]> };
  cursors: ConversationAgentDmPollCursors;
  /** The DM listener's serialized per-DM catch-up (dispatches, dedupes and advances the cursor). */
  catchUp(dmId: string): Promise<void>;
  scheduler: ConversationServersA2aScheduler;
  /** True while the Cloud LiveEvents socket is open, so `agent-dms` changes already wake the listener. */
  liveConnected(): boolean;
  logger: Pick<Console, 'log' | 'warn'>;
  /** Poll interval while live events are down. Default 5 s, so a DM is read within about 10 s. */
  fallbackIntervalMs?: number;
  /** Safety-net interval while live events are up. Default 30 s. */
  liveIntervalMs?: number;
  /** An unchanged poll result (idle or the same unread DMs) logs at most this often. Default 5 min. */
  idleLogIntervalMs?: number;
  /** First retry delay for a DM whose catch-up failed or made no progress. Default 5 s. */
  backoffBaseMs?: number;
  /** Longest retry delay for such a DM. Default 60 s. */
  backoffMaxMs?: number;
  now?: () => number;
}

interface ConversationAgentDmCatchUpAttempt {
  attempts: number;
  retryAt: number;
  lastMessage: string;
}

/**
 * Per-DM exponential backoff for the catch-up poll. A DM that keeps failing (or stays behind Cloud's
 * sequence with nothing readable) is retried at base, 2x base, ... up to max, instead of on every tick.
 */
export class ConversationAgentDmCatchUpBackoff {
  private readonly attempts = new Map<string, ConversationAgentDmCatchUpAttempt>();

  constructor(private readonly baseMs: number, private readonly maxMs: number) {}

  /** True while the DM is inside its retry window and should not be read on this tick. */
  isWaiting(dmId: string, now: number): boolean {
    const attempt = this.attempts.get(dmId);
    return attempt !== undefined && now < attempt.retryAt;
  }

  /** Records a failed attempt. Returns true when the reason is new, so callers warn once per distinct failure. */
  fail(dmId: string, now: number, message: string): boolean {
    const previous = this.attempts.get(dmId);
    const attempts = (previous?.attempts ?? 0) + 1;
    const delayMs = Math.min(this.maxMs, this.baseMs * 2 ** Math.min(attempts - 1, 30));
    this.attempts.set(dmId, { attempts, retryAt: now + delayMs, lastMessage: message });
    return previous?.lastMessage !== message;
  }

  succeed(dmId: string): void { this.attempts.delete(dmId) }

  /** Drops DMs that no longer need catching up so the map stays bounded by the pending set. */
  retainOnly(dmIds: ReadonlySet<string>): void {
    for (const dmId of this.attempts.keys()) if (!dmIds.has(dmId)) this.attempts.delete(dmId);
  }
}

/**
 * Safety net for inbound agent DMs. Live `agent-dms` invalidations are only a wake-up hint: they never
 * reach a Desktop whose LiveEvents socket is down, and under the container vault this process has no
 * Cloud session token to open it at all. Every tick lists the caller's DMs and catches up each DM whose
 * Cloud sequence is ahead of its local cursor, so a missed event costs one interval, not the message.
 */
export class ConversationAgentDmCatchUpPoller {
  private task: ConversationServersA2aScheduledTask | null = null;
  private running = false;
  /** Bumped by start()/stop(); a tick only reschedules if it still belongs to the current run. */
  private generation = 0;
  private inFlight: Promise<number> | null = null;
  private lastLogAt = Number.NEGATIVE_INFINITY;
  private lastLoggedPending: string | null = null;
  private listFailure: string | null = null;
  private readonly backoff: ConversationAgentDmCatchUpBackoff;
  private readonly fallbackIntervalMs: number;
  private readonly liveIntervalMs: number;
  private readonly idleLogIntervalMs: number;
  private readonly now: () => number;

  constructor(private readonly dependencies: ConversationAgentDmCatchUpPollerDependencies) {
    this.fallbackIntervalMs = Math.max(1, dependencies.fallbackIntervalMs ?? 5_000);
    this.liveIntervalMs = Math.max(this.fallbackIntervalMs, dependencies.liveIntervalMs ?? 30_000);
    this.idleLogIntervalMs = Math.max(0, dependencies.idleLogIntervalMs ?? 5 * 60_000);
    const backoffBaseMs = Math.max(1, dependencies.backoffBaseMs ?? 5_000);
    this.backoff = new ConversationAgentDmCatchUpBackoff(backoffBaseMs, Math.max(backoffBaseMs, dependencies.backoffMaxMs ?? 60_000));
    this.now = dependencies.now ?? Date.now;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.generation++;
    this.lastLogAt = Number.NEGATIVE_INFINITY;
    this.lastLoggedPending = null;
    this.scheduleNext(this.generation);
  }

  stop(): void {
    this.running = false;
    this.generation++;
    this.task?.cancel();
    this.task = null;
  }

  isRunning(): boolean { return this.running }

  /** One catch-up pass. Returns how many DMs had messages this device had not read yet. */
  pollOnce(): Promise<number> {
    if (this.inFlight) return this.inFlight;
    const pass = this.poll().finally(() => {
      if (this.inFlight === pass) this.inFlight = null;
    });
    this.inFlight = pass;
    return pass;
  }

  private async poll(): Promise<number> {
    const dms = await this.dependencies.reader.listDms();
    this.listFailure = null;
    await this.dependencies.cursors.primeBaseline(dms);
    const pending: Array<{ dm: AgentDmSummary; cursor: number }> = [];
    for (const dm of dms) {
      if (await this.dependencies.cursors.isGone(dm.dmId)) continue;
      const cursor = (await this.dependencies.cursors.load(A2A_DM_LEDGER_SERVER_ID, dm.dmId)) ?? 0;
      if (dm.latestSeq > cursor) pending.push({ dm, cursor });
    }
    this.backoff.retainOnly(new Set(pending.map(item => item.dm.dmId)));
    this.logPoll(dms.length, pending.map(item => item.dm));
    for (const { dm, cursor } of pending) {
      if (this.backoff.isWaiting(dm.dmId, this.now())) continue;
      await this.catchUp(dm, cursor);
    }
    return pending.length;
  }

  private async catchUp(dm: AgentDmSummary, before: number): Promise<void> {
    let failure: string;
    try {
      await this.dependencies.catchUp(dm.dmId);
      const after = (await this.dependencies.cursors.load(A2A_DM_LEDGER_SERVER_ID, dm.dmId)) ?? 0;
      if (after > before || after >= dm.latestSeq || await this.dependencies.cursors.isGone(dm.dmId)) {
        this.backoff.succeed(dm.dmId);
        return;
      }
      failure = `cursor stayed at ${ after } below Cloud sequence ${ dm.latestSeq }`;
    } catch (error) {
      failure = error instanceof Error ? error.message : 'unknown error';
    }
    // The listener keeps its own retry; back off here too and warn once per distinct failure so a stuck DM is visible.
    if (this.backoff.fail(dm.dmId, this.now(), failure)) {
      this.dependencies.logger.warn(`[AgentDM] Catch-up poll could not read dm=${ dm.dmId }: ${ failure }`);
    }
  }

  /** Logs the first poll, any change in which DMs (or sequences) are unread, and otherwise at most every idleLogIntervalMs. */
  private logPoll(listed: number, pending: AgentDmSummary[]): void {
    const now = this.now();
    const signature = pending.map(dm => `${ dm.dmId }@${ dm.latestSeq }`).sort().join(',');
    if (signature === this.lastLoggedPending && now - this.lastLogAt < this.idleLogIntervalMs) return;
    this.lastLogAt = now;
    this.lastLoggedPending = signature;
    this.dependencies.logger.log(`[AgentDM] Catch-up poll ran: ${ listed } DM(s) listed, ${ pending.length } with unread messages `
      + `(live events ${ this.dependencies.liveConnected() ? 'connected' : 'not connected' })`);
  }

  private scheduleNext(generation: number): void {
    if (!this.running || generation !== this.generation) return;
    const delayMs = this.dependencies.liveConnected() ? this.liveIntervalMs : this.fallbackIntervalMs;
    this.task = this.dependencies.scheduler.schedule(() => { void this.tick(generation) }, delayMs);
  }

  private async tick(generation: number): Promise<void> {
    if (generation !== this.generation) return;
    this.task = null;
    if (!this.running) return;
    try {
      await this.pollOnce();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown error';
      if (this.listFailure !== message) {
        this.listFailure = message;
        this.dependencies.logger.warn(`[AgentDM] Catch-up poll could not list DMs: ${ message }`);
      }
    } finally {
      this.scheduleNext(generation);
    }
  }
}
