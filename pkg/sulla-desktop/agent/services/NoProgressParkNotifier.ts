// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SilentTurnTaskFields } from './DelegatedSilentTurnPolicy';

/** The report_progress blocker path (StalledWorkBlockerReporter); alerts the worker's manager. */
export interface NoProgressBlockerPort {
  raise(threadId: string, summary: string, blocker: string): Promise<boolean>;
}

/**
 * Production blocker port. Imports lazily so callers do not pull the
 * messaging model into every importer (same pattern as DelegatedNoToolTurnParker).
 */
export class LazyStalledWorkBlockerPort implements NoProgressBlockerPort {
  async raise(threadId: string, summary: string, blocker: string): Promise<boolean> {
    const { StalledWorkBlockerReporter } = await import('./StalledWorkBlockerReporter');
    return new StalledWorkBlockerReporter().raise(threadId, summary, blocker);
  }
}

/** Which parked task the blocker is about. */
export interface NoProgressParkTarget {
  jobId:     string;
  taskIndex: number;
  /** The worker's own thread: the check-in is recorded there and forwarded to its manager. */
  threadId:  string;
}

/**
 * Tells a manager, once per park, that its worker parked on
 * `no_progress_park` (two "[SILENT]"-only turns). Without it the park has no
 * timer and no signal, so a manager waiting in child_park would hang.
 *
 * The dedupe marker (`noProgressBlockerPostedAt`) lives on the durable task
 * record so a re-park, a stale wake or a dormant turn of the same park never
 * posts again; fresh input and resume clear it (DelegatedSilentTurnPolicy
 * resetPatch, AgentJobService.resumeParkedJob).
 */
export class NoProgressParkNotifier {
  static readonly SUMMARY = 'Task parked: answered only [SILENT] with no progress';

  constructor(
    private readonly reporter: NoProgressBlockerPort,
    private readonly timeoutMinutes: number,
    private readonly clock: () => number = Date.now,
    private readonly warn: (message: string) => void = message => console.warn(message),
  ) {}

  /** True when this park already alerted the manager. */
  alreadyPosted(task: SilentTurnTaskFields | undefined): boolean {
    return typeof task?.noProgressBlockerPostedAt === 'number';
  }

  /**
   * Raises the blocker when this park has not raised one. Returns the patch
   * that records it, or undefined when nothing was posted. Never throws.
   */
  async notifyOnce(target: NoProgressParkTarget, task: SilentTurnTaskFields | undefined): Promise<{ noProgressBlockerPostedAt: number } | undefined> {
    if (this.alreadyPosted(task) || !target.threadId) return undefined;
    try {
      if (!await this.reporter.raise(target.threadId, NoProgressParkNotifier.SUMMARY, this.blockerText(target))) return undefined;
      return { noProgressBlockerPostedAt: this.clock() };
    } catch (error) {
      this.warn(`[NoProgressParkNotifier] Failed to post blocker for ${ target.jobId }#${ target.taskIndex }: ${ (error as Error)?.message || String(error) }`);
      return undefined;
    }
  }

  /** The blocked result a task settles with when the safety timer expires. */
  timeoutSummary(target: Pick<NoProgressParkTarget, 'jobId' | 'taskIndex'>): string {
    return `Blocked: job ${ target.jobId } task ${ target.taskIndex } answered only "[SILENT]" twice and then received no new message, child result or wait timer for ${ this.timeoutMinutes } minutes. `
      + 'It made no progress and never returned a result. Send it new direction (reopen it) or re-launch the work.';
  }

  private blockerText(target: NoProgressParkTarget): string {
    return `Job ${ target.jobId } task ${ target.taskIndex } parked with no timer (no_progress_park) after answering only "[SILENT]" twice without a tool call or a result. `
      + `It wakes only on a genuinely new message, child result or wait timer; after ${ this.timeoutMinutes } minutes with none it settles as blocked. `
      + 'Send it a message with new direction, or stop it.';
  }
}
