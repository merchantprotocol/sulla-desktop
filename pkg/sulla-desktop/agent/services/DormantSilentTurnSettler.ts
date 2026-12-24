// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { DelegatedSilentTurnPolicy, type SilentTurnTaskFields, type SilentTurnTaskPatch } from './DelegatedSilentTurnPolicy';
import { DelegatedTurnProgressProbe } from './DelegatedTurnProgressProbe';
import { NoProgressParkDeadline } from './NoProgressParkDeadline';
import { LazyStalledWorkBlockerPort, NoProgressParkNotifier } from './NoProgressParkNotifier';

/** Persistence the dormant wake path supplies (BackendGraphWebSocketService.executeReadyTurn). */
export interface DormantSilentTurnPorts {
  getTask(jobId: string, taskIndex: number): Promise<SilentTurnTaskFields | undefined>;
  updateJobTask(jobId: string, taskIndex: number, patch: SilentTurnTaskPatch): Promise<unknown>;
  markJobMessagesDelivered(ids: string[], threadId: string): Promise<unknown>;
}

/** One dispatched turn: its probe and the ids its wake carried. */
export class DormantSilentTurn {
  constructor(
    private readonly probe: DelegatedTurnProgressProbe,
    private readonly wakeInputIds: readonly string[],
    private readonly priorTask: SilentTurnTaskFields | undefined,
    private readonly ports: DormantSilentTurnPorts,
    private readonly policy: DelegatedSilentTurnPolicy,
    private readonly notifier: NoProgressParkNotifier,
  ) {}

  /** The turn's reply is only "[SILENT]" and it called no tool. */
  silentOnly(): boolean {
    return this.probe.silentOnly();
  }

  /**
   * Runs after a dormant wake turn, before endDormantWakeTurn re-parks it.
   * A silent-only answer never gets a timer: the task re-parks as
   * no_progress_park with this wake's ids recorded as consumed, so the same
   * re-delivered input is ignored next time. The live runner already spent
   * the one reminder, so the dormant path records it as sent rather than
   * dispatching another model call. The first park of the task raises one
   * blocker so its manager hears about it (deduped by the task's marker).
   */
  async settle(jobId: string, taskIndex: number): Promise<void> {
    const task = await this.ports.getTask(jobId, taskIndex);
    // A turn that returned is settled by endDormantWakeTurn; never mark it parked.
    if (!task || task.returnedAt) return;
    // Genuinely new input after a no_progress_park starts a fresh count.
    const freshAfterPark = this.policy.isNoProgressPark(this.priorTask);
    const base = freshAfterPark ? { ...task, reminderSent: false, autoParkCount: 0, silentTurnCount: 0 } : task;
    if (this.probe.silentOnly()) {
      await this.ports.updateJobTask(jobId, taskIndex, {
        ...this.policy.silentTurnPatch(base),
        reminderSent: true,
        ...(freshAfterPark ? { autoParkCount: 0 } : {}),
        ...this.policy.parkPatch(task, [...this.probe.turnInputIds, ...this.wakeInputIds]),
      });
      const posted = await this.notifier.notifyOnce({ jobId, taskIndex, threadId: task.threadId ?? '' }, task);
      if (posted) await this.ports.updateJobTask(jobId, taskIndex, posted);
      return;
    }
    const reset = this.probe.toolCallsMade() || freshAfterPark ? this.policy.resetPatch(task) : undefined;
    if (reset) await this.ports.updateJobTask(jobId, taskIndex, reset);
    else if (this.policy.counters(task).silentTurnCount > 0) await this.ports.updateJobTask(jobId, taskIndex, { silentTurnCount: 0 });
  }
}

/**
 * Applies the "[SILENT]" policy on the dormant wake path, where no
 * spawn_agent runner owns the task any more (after a restart, or a task
 * parked by a previous process).
 */
export class DormantSilentTurnSettler {
  constructor(
    private readonly ports: DormantSilentTurnPorts,
    private readonly policy = new DelegatedSilentTurnPolicy(),
    private readonly probeFactory: (state: any) => DelegatedTurnProgressProbe = state => new DelegatedTurnProgressProbe(state),
    private readonly notifier = new NoProgressParkNotifier(new LazyStalledWorkBlockerPort(), NoProgressParkDeadline.DEFAULT_MS / 60_000),
  ) {}

  /**
   * True when a wake for a no_progress_park task carries only input it
   * already consumed. The re-sent orchestrator messages are marked delivered
   * so they are not redelivered again; no model call is made.
   */
  async ignoreStaleWake(task: SilentTurnTaskFields | undefined, metadata: Record<string, any> | undefined, threadId: string): Promise<boolean> {
    if (!this.policy.isStaleWake(task, this.policy.wakeInputIds(metadata))) return false;
    const jobMessageIds = [metadata?.jobMessageId, ...(Array.isArray(metadata?.jobMessageIds) ? metadata.jobMessageIds : [])]
      .filter((id: unknown): id is string => typeof id === 'string' && id.length > 0);
    if (jobMessageIds.length) await this.ports.markJobMessagesDelivered(jobMessageIds, threadId).catch(() => undefined);
    return true;
  }

  /** Call before the graph runs; the returned turn settles after it. */
  begin(state: any, metadata: Record<string, any> | undefined, task: SilentTurnTaskFields | undefined): DormantSilentTurn {
    return new DormantSilentTurn(this.probeFactory(state), this.policy.wakeInputIds(metadata), task, this.ports, this.policy, this.notifier);
  }
}
