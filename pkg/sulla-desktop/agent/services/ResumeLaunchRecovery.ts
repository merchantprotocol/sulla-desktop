// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AgentWaitRequest } from './AgentWaitRequest';

/** A durable wait row as the recovery sees it (the agent's own agents/wait deadline or the recovery's retry). */
export interface ResumeLaunchWait { waitId?: string; jobId: string; taskIndex: number; wakeAt: Date; reason: string; state: string }

/** What a parked runner's resume needs from the rest of Sulla; injected so tests run without containers or timers. */
export interface ResumeLaunchRecoveryPorts {
  /** Records a timed wait for the task (durable, survives a restart) so a timer wakes it again. Returns the scheduled row. */
  park(jobId: string, taskIndex: number, request: AgentWaitRequest): Promise<{ waitId?: string } | undefined>;
  /** The task's still-scheduled wait (its own agents/wait deadline), read before the recovery overwrites the single wait row. */
  pendingWait(jobId: string, taskIndex: number): Promise<ResumeLaunchWait | null>;
  /** Re-schedules a wait the recovery displaced, without re-parking the now-running task. */
  restoreWait(wait: ResumeLaunchWait): Promise<unknown>;
  /** Blocks until the runner is woken (the timer above, a child completion or a message). */
  waitForWake(threadId: string, signal?: AbortSignal): Promise<unknown>;
  /**
   * The runner loop's own post-wake checks (draining, runtimeInterrupted,
   * returnedTask). Returns false when the loop must stop instead of
   * relaunching; throws the runner's interruption error when it is draining.
   */
  afterWake(): Promise<boolean>;
  /** Marks the task running again after the wake. */
  resume(jobId: string, taskIndex: number): Promise<unknown>;
  /** Invalidates the recovery's own retry timer (only that waitId) once the task is running again. */
  cancelWait(jobId: string, taskIndex: number, waitId?: string): Promise<unknown>;
  /** Open work below the manager (queued/running descendants that will settle without this thread). */
  openWork(threadId: string): Promise<number>;
  /** Raises a blocker for the task through the progress/parent-notice path. */
  raiseBlocker(threadId: string, summary: string, blocker: string): Promise<unknown>;
  warn(message: string): void;
}

export interface ResumeLaunchTarget { jobId: string; taskIndex: number; threadId: string; signal?: AbortSignal }

/**
 * Keeps a parked runner alive when its container cannot be launched right now.
 *
 * A retryable AgentLaunchError on resume (a duplicate still running after an
 * evict race, a locked vault, the tools service still starting) used to fail
 * the whole job while its children were still working. Instead the runner
 * re-parks for RETRY_SECONDS, logs one line per refusal, and tries again. It
 * gives up after MAX_ATTEMPTS when nothing below it is still running; while
 * descendants run it keeps re-parking, up to MAX_OPEN_WORK_ATTEMPTS, after
 * which it raises a blocker to its parent and gives up rather than loop
 * forever. The task's own agents/wait deadline survives the retry park.
 */
export class ResumeLaunchRecovery {
  static readonly MAX_ATTEMPTS = 5;
  static readonly MAX_OPEN_WORK_ATTEMPTS = 30;
  static readonly RETRY_SECONDS = 60;
  static readonly RETRY_REASON = 'resume retry';

  constructor(private readonly ports: ResumeLaunchRecoveryPorts) {}

  /** True for an AgentLaunchError that says the same launch should work shortly. */
  static isRetryable(error: unknown): boolean {
    return error instanceof Error && error.name === 'AgentLaunchError' && (error as { retryable?: unknown }).retryable === true;
  }

  /**
   * Runs launch (resume/resumeFor) until it succeeds. Returns false when the
   * task was aborted or returned while re-parked (the caller ends its loop).
   */
  async run(target: ResumeLaunchTarget, launch: () => Promise<void>): Promise<boolean> {
    let displaced: ResumeLaunchWait | null = null;
    for (let attempt = 1; ; attempt++) {
      try {
        await launch();
        if (displaced) await this.ports.restoreWait(displaced).catch(restoreError => this.ports.warn(`[AgentResume] job ${ target.jobId } task ${ target.taskIndex } could not restore its own wait: ${ ResumeLaunchRecovery.describe(restoreError) }`));
        return true;
      } catch (error) {
        if (!ResumeLaunchRecovery.isRetryable(error)) throw error;
        const openWork = await this.ports.openWork(target.threadId).catch(() => 0);
        if (attempt >= ResumeLaunchRecovery.MAX_ATTEMPTS && openWork === 0) throw error;
        if (attempt >= ResumeLaunchRecovery.MAX_OPEN_WORK_ATTEMPTS) {
          const blocker = `Container resume refused ${ attempt } times in a row (${ ResumeLaunchRecovery.describe(error) }) while ${ openWork } task(s) below are still open; giving up on job ${ target.jobId } task ${ target.taskIndex }.`;
          this.ports.warn(`[AgentResume] ${ blocker }`);
          await this.ports.raiseBlocker(target.threadId, 'Manager could not be resumed', blocker).catch(() => undefined);
          throw error;
        }
        const bound = openWork > 0
          ? `${ openWork } open below; attempt ${ attempt }/${ ResumeLaunchRecovery.MAX_OPEN_WORK_ATTEMPTS }`
          : `attempt ${ attempt }/${ ResumeLaunchRecovery.MAX_ATTEMPTS }`;
        this.ports.warn(`[AgentResume] job ${ target.jobId } task ${ target.taskIndex } resume refused: ${ ResumeLaunchRecovery.describe(error) }; re-parking for ${ ResumeLaunchRecovery.RETRY_SECONDS }s (${ bound })`);
        // The task has a single wait row: remember the agent's own deadline
        // before the retry park overwrites it, and put it back after resume.
        const pending = await this.ports.pendingWait(target.jobId, target.taskIndex).catch(() => null);
        if (pending && pending.reason !== ResumeLaunchRecovery.RETRY_REASON) displaced = pending;
        const parked = await this.ports.park(target.jobId, target.taskIndex, AgentWaitRequest.create(ResumeLaunchRecovery.RETRY_SECONDS, ResumeLaunchRecovery.RETRY_REASON));
        await this.ports.waitForWake(target.threadId, target.signal);
        // Same post-wake checks as the runner loop. Stopping here leaves the
        // waits to the caller's settlement (which cancels them) or, when
        // interrupted, the retry wait to restart recovery.
        if (target.signal?.aborted || !await this.ports.afterWake()) return false;
        await this.ports.resume(target.jobId, target.taskIndex);
        await this.ports.cancelWait(target.jobId, target.taskIndex, parked?.waitId);
      }
    }
  }
  private static describe(error: unknown): string {
    const err = error as { name?: string; message?: string };
    return `${ err?.name ?? 'Error' } (${ String(err?.message ?? error).slice(0, 160) })`;
  }
}
