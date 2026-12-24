// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { CompletionKey } from '../app/Services/CompletionKey';
import { DelegatedCompletionHandoff } from '../app/Services/DelegatedCompletionHandoff';
import { DeferredStallInput } from '../app/Services/DeferredStallInput';
import type { PendingCompletion } from './AgentCompletionInbox';
import { DelegatedTurnProgressProbe } from './DelegatedTurnProgressProbe';
import { DelegatedWakeSettlementPolicy } from './DelegatedWakeSettlementPolicy';

/** Collaborators a delegated task supplies so the turn loop stays testable. */
export interface DelegatedFreshTurnPorts {
  readonly jobId?:    string;
  readonly taskIndex: number;
  readonly threadId:  string;
  readonly state:     any;
  readonly signal?:   AbortSignal;
  prepare(state: any): void;
  execute(): Promise<any>;
  returnedTask(): Promise<any>;
  getJob(jobId: string): Promise<any>;
  openChildren(threadId: string): Promise<number>;
  pendingWait(jobId: string, taskIndex: number): Promise<unknown>;
  updateJobTask(jobId: string, taskIndex: number, patch: Record<string, unknown>): Promise<unknown>;
  endWakeTurn(jobId: string, taskIndex: number): Promise<unknown>;
  waitForWake(threadId: string, signal?: AbortSignal): Promise<unknown>;
  resume(jobId: string, taskIndex: number): Promise<unknown>;
  rerouteCompletions(manager: any, taskIndex: number, reason: string, entries: any[]): Promise<unknown>;
  acknowledgeCompletions(entries: PendingCompletion[]): Promise<unknown>;
  /** Open tasks anywhere below this thread (children, grandchildren ...); a parked child can return while its own workers run. */
  openDescendants?(threadId: string): Promise<number>;
  /** Re-parks with a timer so an empty turn is retried even if no other wake arrives. */
  scheduleRetryWake?(jobId: string, taskIndex: number, seconds: number, reason: string): Promise<{ waitId?: string } | undefined>;
  /** Cancels only that retry wait once another wake ran the task first, so it never fires a stale wake later. */
  cancelRetryWake?(jobId: string, taskIndex: number, waitId: string): Promise<unknown>;
  /** Raises a blocker to the parent (progress/parent-notice path) when empty wakes hit their ceiling. */
  raiseBlocker?(threadId: string, summary: string, blocker: string): Promise<unknown>;
  /** The runtime's background log (Logging), for the one line a stalled manager writes. */
  warn?(message: string): void;
  /** Puts unconsumed completions back on the manager's own inbox while it is parked. */
  returnCompletions?(entries: PendingCompletion[]): void;
  /** After the wake: takes back the returned completions still queued (they are already in the transcript). */
  reclaimCompletions?(entries: PendingCompletion[]): PendingCompletion[];
  /** Waits for a wake honouring a latch only while unread input remains. */
  hasUnreadInput?(): boolean;
}

export interface DelegatedFreshTurnResult { finalState: any; returned: any }

/**
 * Runs one delegated turn after a wake, reminder or resume, retrying once when
 * the turn did nothing. Only real output (a non-blank token, a tool call or
 * an appended reply, see DelegatedTurnProgressProbe) is progress. A
 * truly empty turn parks while something can wake it (always while children
 * or deeper descendants run), hands back to the settlement loop when nothing
 * was waiting to be consumed, and fails only when nothing runs below the task
 * and the empty-turn bound is exceeded.
 */
export class DelegatedFreshTurnRunner {
  constructor(
    private readonly ports: DelegatedFreshTurnPorts,
    private readonly policy = new DelegatedWakeSettlementPolicy(),
  ) {}

  async run(currentState: any): Promise<DelegatedFreshTurnResult> {
    return this.runBatch(currentState, []);
  }

  private async runBatch(currentState: any, carried: PendingCompletion[]): Promise<DelegatedFreshTurnResult> {
    const { ports } = this;
    const { state, jobId, taskIndex } = ports;
    let entries = this.claimWakeEntries(carried);
    // Actual inputs (including reminders and orchestrator steers) make a mixed
    // wake actionable, even if the notice expires before provider dispatch.
    let currentInputs = DeferredStallInput.actionableMessages(state);
    const progress = new DelegatedTurnProgressProbe(state);
    currentState = await this.executeOnce();
    let returned = await ports.returnedTask();
    // A "[SILENT]"-only reply is a deliberate non-answer, not a provider
    // glitch: never retry it at once (another model call) and never let it
    // reset the empty-wake count. The caller's settlement loop reminds once,
    // then parks it without a timer.
    const silentOnly = !returned && !progress.waitingOnQuota() && progress.silentOnly();
    if (!silentOnly && !returned && !progress.waitingOnQuota() && !progress.madeProgress()) {
      entries = this.claimWakeEntries(entries);
      currentInputs = [...currentInputs, ...DeferredStallInput.actionableMessages(state)];
      currentState = await this.executeOnce();
      returned = await ports.returnedTask();
      if (!returned && !progress.waitingOnQuota() && !progress.madeProgress() && !progress.silentOnly()) return this.settleEmptyTurn(currentState, entries, currentInputs.length > 0, currentInputs.at(-1)?.metadata?.source);
    }
    if (jobId && (returned || progress.madeProgress())) {
      const currentTask = (await ports.getJob(jobId))?.tasks[taskIndex];
      const completionUpdate = currentTask && !progress.waitingOnQuota() && this.policy.completionUpdate(currentTask);
      if (completionUpdate) await ports.updateJobTask(jobId, taskIndex, completionUpdate);
    }
    const completions = entries.filter(entry => CompletionKey.isTaskCompletion(entry));
    if (completions.length && !returned && progress.waitingOnQuota()) {
      // Keep the completion claim alive: the manager's injected steer remains
      // pending in its transcript, but it cannot read it until the provider is back.
      DelegatedCompletionHandoff.recordWakeEntries(state, completions);
    } else if (completions.length) await ports.acknowledgeCompletions(completions);
    return { finalState: currentState, returned };
  }

  private async executeOnce(): Promise<any> {
    this.ports.prepare(this.ports.state);
    return await this.ports.execute();
  }

  private claimWakeEntries(carried: PendingCompletion[]): PendingCompletion[] {
    const batch = [...carried, ...DelegatedCompletionHandoff.takeWakeEntries(this.ports.state)];
    return [...new Map(batch.map(entry => [CompletionKey.of(entry), entry])).values()];
  }

  private async settleEmptyTurn(currentState: any, entries: PendingCompletion[], actionable: boolean, wakeSource: unknown): Promise<DelegatedFreshTurnResult> {
    const { ports } = this;
    const { jobId, taskIndex, threadId } = ports;
    const completionEntries = entries.filter(entry => !CompletionKey.isStall(entry));
    const advisoryOnly = !actionable && entries.length > 0 && completionEntries.length === 0;
    if (!jobId) {
      // No agent job row (direct/legacy run): nothing can park it, count its
      // empty turns or own child completions, so hand the turn back to the
      // caller's settlement loop, which reminds and then auto-parks with its
      // own bound. Completions stay unacknowledged for that loop to retry.
      return { finalState: currentState, returned: undefined };
    }
    if (advisoryOnly) return { finalState: currentState, returned: undefined };
    const job = await ports.getJob(jobId);
    const liveChildren = await ports.openChildren(threadId);
    const descendantsRunning = liveChildren > 0 ? liveChildren : await ports.openDescendants?.(threadId).catch(() => 0) ?? 0;
    const pendingWait = Boolean(await ports.pendingWait(jobId, taskIndex));
    const emptyWakeCount = (job?.tasks[taskIndex]?.emptyWakeCount ?? 0) + 1;
    const quotaWait = Boolean(currentState?.metadata?.quotaWait);
    const action = this.policy.emptyTurnAction({ liveChildren, descendantsRunning, pendingWait, consecutiveEmptyWakes: emptyWakeCount, pendingCompletions: completionEntries.length, quotaWait });
    if (action === 'park' || action === 'block') {
      const liveWork = Math.max(liveChildren, descendantsRunning);
      await ports.updateJobTask(jobId, taskIndex, { emptyWakeCount, waitReason: this.policy.reason(liveWork) });
      if (action === 'block') {
        const blocker = `Woke ${ emptyWakeCount } times in a row without producing anything while ${ liveWork } task(s) below are still open; no longer retrying on a timer (job ${ jobId } task ${ taskIndex }).`;
        ports.warn?.(`[DelegatedFreshTurnRunner] ${ blocker }`);
        await ports.raiseBlocker?.(threadId, 'Manager stalled on empty wakes', blocker).catch(() => undefined);
      }
      // A backoff timer guarantees the retry even when no child or message will
      // wake the task; an existing scheduled/quota wait already does. Past the
      // ceiling (block) only a real wake runs the task again.
      let retryWait: { waitId?: string } | undefined;
      if (action === 'park' && !pendingWait && !quotaWait && ports.scheduleRetryWake) {
        retryWait = await ports.scheduleRetryWake(jobId, taskIndex, this.policy.retryWaitSeconds(emptyWakeCount), this.policy.reason(liveWork));
      } else {
        await ports.endWakeTurn(jobId, taskIndex);
      }
      // Unconsumed completions stay the manager's: back on its own inbox
      // (durable if this runner is lost), never rerouted to the grandparent.
      const returned = completionEntries.length && ports.returnCompletions && ports.reclaimCompletions ? completionEntries : [];
      if (returned.length) ports.returnCompletions!(returned);
      await ports.waitForWake(threadId, ports.signal);
      if (ports.signal?.aborted) return { finalState: currentState, returned: undefined };
      await ports.resume(jobId, taskIndex);
      // Another wake may have arrived before the retry timer: retire that timer.
      if (retryWait?.waitId) await ports.cancelRetryWake?.(jobId, taskIndex, retryWait.waitId).catch(() => undefined);
      const carried = returned.length ? ports.reclaimCompletions!(returned) : completionEntries;
      // Unsettled terminal entries remain owned across another park, even if
      // the next handoff is advisory-only or the graph trimmed the old prompt.
      return await this.runBatch(currentState, carried);
    }
    if (action === 'settle') {
      // Nothing was waiting to be consumed (a contract reminder, resume nudge
      // or message turn). The caller's settlement loop reminds/auto-parks with
      // its own bound; counting here bounds repeated truly-empty turns.
      await ports.updateJobTask(jobId, taskIndex, { emptyWakeCount });
      return { finalState: currentState, returned: undefined };
    }
    const wakeReason = String(completionEntries.length ? 'sub_agent_completion' : wakeSource || 'unknown_wake');
    const completionIds = completionEntries.map((entry: any) => entry?.jobId).filter(Boolean).join(',') || 'none';
    const failureReason = `Delegated wake turn produced no assistant output after retry: job=${ jobId }, wake=${ wakeReason }, unconsumedCompletionJobs=${ completionIds }`;
    if (completionEntries.length && job) await ports.rerouteCompletions(job, taskIndex, failureReason, completionEntries);
    throw new Error(failureReason);
  }
}
