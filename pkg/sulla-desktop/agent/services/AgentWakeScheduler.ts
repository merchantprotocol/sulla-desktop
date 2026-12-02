// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentTaskWait, AgentTaskWaitRepository } from '../app/Repositories/AgentTaskWaitRepository';

/**
 * Wake callback result: true (or void) when the wake was delivered or there
 * is nothing left to wake; false when it could not be delivered yet and the
 * claimed wait must be retried rather than dropped.
 */
export type AgentWakeHandler = (wait: AgentTaskWait) => Promise<boolean | void>;

export class AgentWakeScheduler {
  static readonly RETRY_DELAY_MS = 30_000;
  static readonly MAX_ATTEMPTS = 5;

  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly failedAttempts = new Map<string, number>();
  private started = false;
  private stopping = new AbortController();
  private starting?: Promise<void>;
  constructor(private readonly waits: AgentTaskWaitRepository, private readonly wake: AgentWakeHandler, private readonly now = () => Date.now(),
    private readonly beforeClaim: (signal: AbortSignal) => Promise<void> = () => Promise.resolve()) {}

  async start(): Promise<void> {
    if (this.started) return;
    if (this.stopping.signal.aborted) this.stopping = new AbortController();
    if (this.starting) return this.starting;
    this.starting = (async() => {
      const waits = await this.waits.scheduled();
      if (this.stopping.signal.aborted) return;
      for (const wait of waits) this.schedule(wait);
      this.started = true;
    })().finally(() => { this.starting = undefined });
    return this.starting;
  }

  stop(): void {
    this.stopping.abort();
    this.started = false;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  schedule(wait: AgentTaskWait): void {
    if (this.stopping.signal.aborted) return;
    const key = `${ wait.jobId }:${ wait.taskIndex }`;
    const prior = this.timers.get(key);
    if (prior) clearTimeout(prior);
    const timer = setTimeout(() => {
      if (this.timers.get(key) !== timer) return;
      this.timers.delete(key);
      this.fire(wait).catch(err => console.error(`[AgentWakeScheduler] Wake for ${ key } failed:`, err));
    }, Math.max(0, wait.wakeAt.getTime() - this.now()));
    timer.unref?.();
    this.timers.set(key, timer);
  }

  cancel(jobId: string, taskIndex: number): void {
    const key = `${ jobId }:${ taskIndex }`;
    const timer = this.timers.get(key);
    if (timer) clearTimeout(timer);
    this.timers.delete(key);
  }

  private async fire(wait: AgentTaskWait): Promise<void> {
    const { jobId, taskIndex, decision } = wait;
    const slot = `${ jobId }:${ taskIndex }`;
    const key = decision?.token ?? slot;
    const signal = this.stopping.signal;
    try { await this.beforeClaim(signal) } catch (error: any) {
      if (error?.name === 'AbortError' || signal.aborted) return;
      // No durable claim or attempt has been spent while infrastructure is unavailable.
      if (!this.timers.has(slot)) this.schedule({ ...wait, wakeAt: new Date(this.now() + AgentWakeScheduler.RETRY_DELAY_MS) });
      return;
    }
    if (signal.aborted) return;
    const claimed = decision ? await this.waits.claim(jobId, taskIndex, decision) : await this.waits.claim(jobId, taskIndex);
    if (!claimed) {
      if (decision && !this.timers.has(slot)) {
        const pending = await this.waits.pending(jobId, taskIndex);
        // A local timer can fire just before the database clock reaches due time.
        if (!signal.aborted && !this.timers.has(slot) && pending?.decision?.token === decision.token && pending.wakeAt.getTime() > this.now() - 1_000) {
          this.schedule({ ...pending, wakeAt: new Date(Math.max(pending.wakeAt.getTime(), this.now() + 1_000)) });
        }
      }
      return;
    }
    let delivered = false;
    try {
      delivered = (await this.wake(claimed)) !== false;
    } catch (error) {
      console.warn(`[AgentWakeScheduler] Wake for ${ key } threw; releasing it for retry:`, error);
    }
    if (delivered) {
      this.failedAttempts.delete(key);
      return;
    }
    // A claimed wake that was not delivered must go back on the schedule;
    // keeping it claimed strands the parked task with nothing left to wake it.
    const attempts = (this.failedAttempts.get(key) ?? 0) + 1;
    const retryAt = new Date(this.now() + AgentWakeScheduler.RETRY_DELAY_MS * attempts);
    const released = decision ? await this.waits.release(jobId, taskIndex, retryAt, decision) : await this.waits.release(jobId, taskIndex, retryAt);
    if (!released) { this.failedAttempts.delete(key); return }
    if (attempts >= AgentWakeScheduler.MAX_ATTEMPTS) {
      // Stop retrying in this process, but leave the wait scheduled so the
      // next app start tries again instead of losing it.
      this.failedAttempts.delete(key);
      console.error(`[AgentWakeScheduler] Wake for ${ key } undelivered after ${ attempts } attempts; left scheduled for the next app start.`);
      return;
    }
    this.failedAttempts.set(key, attempts);
    if (!this.timers.has(slot)) this.schedule(released);
  }
}
