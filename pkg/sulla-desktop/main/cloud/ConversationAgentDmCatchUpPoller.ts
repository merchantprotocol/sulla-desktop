// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { A2A_DM_LEDGER_SERVER_ID, type AgentDmSummary } from '../../shared/conversationServerA2a';
import type { ConversationServersA2aScheduledTask, ConversationServersA2aScheduler } from './ConversationServersA2aListener';

export interface ConversationAgentDmPollCursors {
  primeBaseline(dms: ReadonlyArray<{ dmId: string; latestSeq: number }>): Promise<void>;
  load(serverId: string, dmId: string): Promise<number | null>;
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
  /** An idle poll logs at most this often. Default 5 min. */
  idleLogIntervalMs?: number;
  now?: () => number;
}

/**
 * Safety net for inbound agent DMs. Live `agent-dms` invalidations are only a wake-up hint: they never
 * reach a Desktop whose LiveEvents socket is down, and under the container vault this process has no
 * Cloud session token to open it at all. Every tick lists the caller's DMs and catches up each DM whose
 * Cloud sequence is ahead of its local cursor, so a missed event costs one interval, not the message.
 */
export class ConversationAgentDmCatchUpPoller {
  private static readonly LIST_FAILURE_KEY = '';
  private task: ConversationServersA2aScheduledTask | null = null;
  private running = false;
  private inFlight: Promise<number> | null = null;
  private lastIdleLogAt = Number.NEGATIVE_INFINITY;
  private polls = 0;
  private readonly failures = new Map<string, string>();
  private readonly fallbackIntervalMs: number;
  private readonly liveIntervalMs: number;
  private readonly idleLogIntervalMs: number;
  private readonly now: () => number;

  constructor(private readonly dependencies: ConversationAgentDmCatchUpPollerDependencies) {
    this.fallbackIntervalMs = Math.max(1, dependencies.fallbackIntervalMs ?? 5_000);
    this.liveIntervalMs = Math.max(this.fallbackIntervalMs, dependencies.liveIntervalMs ?? 30_000);
    this.idleLogIntervalMs = Math.max(0, dependencies.idleLogIntervalMs ?? 5 * 60_000);
    this.now = dependencies.now ?? Date.now;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.lastIdleLogAt = Number.NEGATIVE_INFINITY;
    this.scheduleNext();
  }

  stop(): void {
    this.running = false;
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
    this.failures.delete(ConversationAgentDmCatchUpPoller.LIST_FAILURE_KEY);
    await this.dependencies.cursors.primeBaseline(dms);
    const pending: AgentDmSummary[] = [];
    for (const dm of dms) {
      const cursor = await this.dependencies.cursors.load(A2A_DM_LEDGER_SERVER_ID, dm.dmId);
      if (dm.latestSeq > (cursor ?? 0)) pending.push(dm);
    }
    this.polls++;
    this.logPoll(dms.length, pending.length);
    for (const dm of pending) await this.catchUp(dm.dmId);
    return pending.length;
  }

  private async catchUp(dmId: string): Promise<void> {
    try {
      await this.dependencies.catchUp(dmId);
      this.failures.delete(dmId);
    } catch (error) {
      // The listener keeps its own backoff retry; warn once per distinct failure so a stuck DM is visible.
      const message = error instanceof Error ? error.message : 'unknown error';
      if (this.failures.get(dmId) === message) return;
      this.failures.set(dmId, message);
      this.dependencies.logger.warn(`[AgentDM] Catch-up poll could not read dm=${ dmId }: ${ message }`);
    }
  }

  private logPoll(listed: number, found: number): void {
    const now = this.now();
    if (found === 0 && this.polls > 1 && now - this.lastIdleLogAt < this.idleLogIntervalMs) return;
    if (found === 0) this.lastIdleLogAt = now;
    this.dependencies.logger.log(`[AgentDM] Catch-up poll ran: ${ listed } DM(s) listed, ${ found } with unread messages `
      + `(live events ${ this.dependencies.liveConnected() ? 'connected' : 'not connected' })`);
  }

  private scheduleNext(): void {
    if (!this.running) return;
    const delayMs = this.dependencies.liveConnected() ? this.liveIntervalMs : this.fallbackIntervalMs;
    this.task = this.dependencies.scheduler.schedule(() => { void this.tick() }, delayMs);
  }

  private async tick(): Promise<void> {
    this.task = null;
    if (!this.running) return;
    try {
      await this.pollOnce();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown error';
      if (this.failures.get(ConversationAgentDmCatchUpPoller.LIST_FAILURE_KEY) !== message) {
        this.failures.set(ConversationAgentDmCatchUpPoller.LIST_FAILURE_KEY, message);
        this.dependencies.logger.warn(`[AgentDM] Catch-up poll could not list DMs: ${ message }`);
      }
    } finally {
      this.scheduleNext();
    }
  }
}
