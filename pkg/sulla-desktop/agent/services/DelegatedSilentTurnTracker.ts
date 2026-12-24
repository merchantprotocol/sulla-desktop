// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ChatMessage } from '../languagemodels/BaseLanguageModel';
import { DelegatedSilentTurnPolicy, type DelegatedSettlementCounters, type SilentTurnTaskFields, type SilentTurnTaskPatch } from './DelegatedSilentTurnPolicy';
import { DelegatedTurnProgressProbe } from './DelegatedTurnProgressProbe';
import { NoProgressParkDeadline } from './NoProgressParkDeadline';
import { LazyStalledWorkBlockerPort, NoProgressParkNotifier, type NoProgressParkTarget } from './NoProgressParkNotifier';

/** Collaborators one live spawn_agent runner supplies for its task. */
export interface DelegatedSilentTurnPorts {
  getTask(): Promise<SilentTurnTaskFields | undefined>;
  updateTask(patch: SilentTurnTaskPatch): Promise<unknown>;
  /** Marks the task parked (status only; never schedules a timer). */
  parkTask(): Promise<unknown>;
  /** Registers the waiter, stops the container, then waits for a wake (or until `deadline` aborts). */
  parkAndWaitForWake(stillActionable: () => boolean, deadline: AbortSignal): Promise<void>;
  waitForWake(stillActionable: () => boolean, deadline: AbortSignal): Promise<void>;
  /** Which task this runner owns; undefined when it has no durable job row. */
  target?(): NoProgressParkTarget | undefined;
  aborted(): boolean;
  returned(): Promise<boolean>;
  /** Pending steers and actionable inputs the runner has not read yet. */
  unreadInputs(): ChatMessage[];
  /** Child completions still queued in this task's own inbox (a genuine new event). */
  queuedCompletions(): boolean;
  /** Retires an already-consumed input that was re-offered (no longer pending). */
  settleStaleInput(messages: ChatMessage[]): void;
}

export interface SilentTurnVerdict extends DelegatedSettlementCounters { silentOnly: boolean }

/** How a no_progress_park ended. `timed_out` means the task must settle as blocked. */
export type NoProgressParkOutcome = 'fresh' | 'returned' | 'stopped' | 'timed_out';

/**
 * Live-runner side of the "[SILENT]" policy for one delegated task.
 *
 * beginTurn() is called as every graph turn starts; settleTurn() once per
 * settled turn folds that turn into the durable counters (task record), so a
 * restart or dormant wake continues the same count. parkUntilFreshInput()
 * parks with no timer and waits until a genuinely new event arrives: a wake
 * that only re-offers input the task already consumed is retired without a
 * model call and the task keeps waiting. The first park alerts the manager
 * with exactly one blocker, and a 45-minute safety deadline settles a task
 * that never hears anything new as blocked.
 */
export class DelegatedSilentTurnTracker {
  private probe: DelegatedTurnProgressProbe | undefined;
  /** Stable ids the last settled turn read; a no_progress_park records them as consumed. */
  private lastTurnInputIds: string[] = [];

  constructor(
    private readonly state: any,
    private readonly ports: DelegatedSilentTurnPorts,
    private readonly policy = new DelegatedSilentTurnPolicy(),
    private readonly probeFactory: (state: any) => DelegatedTurnProgressProbe = state => new DelegatedTurnProgressProbe(state),
    private readonly notifier = new NoProgressParkNotifier(new LazyStalledWorkBlockerPort(), NoProgressParkDeadline.DEFAULT_MS / 60_000),
    private readonly deadlineFactory: () => NoProgressParkDeadline = () => new NoProgressParkDeadline(),
  ) {}

  beginTurn(): void {
    this.probe = this.probeFactory(this.state);
  }

  async counters(): Promise<DelegatedSettlementCounters> {
    return this.policy.counters(await this.ports.getTask());
  }

  /**
   * Folds the turn that just ended into the durable counters. A silent-only
   * turn adds one consecutive silent turn; a tool call clears the silent and
   * auto-park counts (the contract reminder stays spent, so a schema contract
   * still fails after its one reminder); any other turn ends the silent run.
   */
  async settleTurn(): Promise<SilentTurnVerdict> {
    const probe = this.probe;
    this.probe = undefined;
    const task = await this.ports.getTask();
    const current = this.policy.counters(task);
    if (!probe) return { ...current, silentOnly: false };
    this.lastTurnInputIds = [...probe.turnInputIds];
    if (probe.silentOnly()) {
      const patch = this.policy.silentTurnPatch(task);
      await this.ports.updateTask(patch);
      return { ...current, ...patch, silentOnly: true };
    }
    const patch: Partial<DelegatedSettlementCounters> = probe.toolCallsMade()
      ? { autoParkCount: 0, silentTurnCount: 0 }
      : { silentTurnCount: 0 };
    if (Object.entries(patch).some(([key, value]) => current[key as keyof DelegatedSettlementCounters] !== value)) await this.ports.updateTask(patch);
    return { ...current, ...patch, silentOnly: false };
  }

  async recordReminder(): Promise<void> {
    await this.ports.updateTask({ reminderSent: true });
  }

  async recordAutoPark(autoParkCount: number): Promise<void> {
    await this.ports.updateTask({ autoParkCount });
  }

  /**
   * Parks with no AgentWaitRequest timer (waitReason no_progress_park) and
   * returns once a genuinely new event arrived ('fresh'), the task returned,
   * the run was stopped, or the safety deadline passed with nothing new
   * ('timed_out': the caller settles the task as blocked, no model call).
   * The first park raises one blocker so the manager is never left waiting
   * silently. New input resets the durable counters (reminder and blocker
   * marker included).
   */
  async parkUntilFreshInput(turnInputIds: readonly string[] = this.lastTurnInputIds): Promise<NoProgressParkOutcome> {
    const task = await this.ports.getTask();
    const parkPatch = this.policy.parkPatch(task, turnInputIds);
    const consumed = new Set(parkPatch.consumedInputIds);
    await this.ports.updateTask(parkPatch);
    await this.ports.parkTask();
    const target = this.ports.target?.();
    const posted = target ? await this.notifier.notifyOnce(target, task) : undefined;
    if (posted) await this.ports.updateTask(posted);
    const deadline = this.deadlineFactory();
    try {
      const fresh = () => this.hasFreshInput(consumed);
      await this.ports.parkAndWaitForWake(fresh, deadline.signal);
      for (;;) {
        if (this.ports.aborted()) return 'stopped';
        if (await this.ports.returned()) return 'returned';
        if (fresh()) break;
        if (deadline.expired()) return 'timed_out';
        const stale = this.ports.unreadInputs().filter(message => !this.policy.isFreshInput(message, consumed));
        // Nothing visible at all: an id-less wake (its input may land in a
        // moment). Run one turn rather than risk missing a real event.
        if (!stale.length) break;
        this.ports.settleStaleInput(stale);
        await this.ports.waitForWake(fresh, deadline.signal);
      }
    } finally {
      deadline.dispose();
    }
    const reset = this.policy.resetPatch(await this.ports.getTask());
    if (reset) await this.ports.updateTask(reset);
    return 'fresh';
  }

  /** The blocked result text for a park whose safety deadline passed. */
  timeoutSummary(): string {
    const target = this.ports.target?.();
    return this.notifier.timeoutSummary(target ?? { jobId: 'unknown', taskIndex: -1 });
  }

  private hasFreshInput(consumed: ReadonlySet<string>): boolean {
    return this.ports.queuedCompletions()
      || this.ports.unreadInputs().some(message => this.policy.isFreshInput(message, consumed));
  }
}
