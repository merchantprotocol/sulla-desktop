// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AgentWaitRequest } from './AgentWaitRequest';

/** What a parked runner's resume needs from the rest of Sulla; injected so tests run without containers or timers. */
export interface ResumeLaunchRecoveryPorts {
  /** Records a timed wait for the task (durable, survives a restart) so a timer wakes it again. */
  park(jobId: string, taskIndex: number, request: AgentWaitRequest): Promise<unknown>;
  /** Blocks until the runner is woken (the timer above, a child completion or a message). */
  waitForWake(threadId: string, signal?: AbortSignal): Promise<unknown>;
  /** Marks the task running again after the wake. */
  resume(jobId: string, taskIndex: number): Promise<unknown>;
  /** Invalidates the retry timer once the task is running again. */
  cancelWait(jobId: string, taskIndex: number): Promise<unknown>;
  /** Open work below the manager (children and deeper descendants). */
  openWork(threadId: string): Promise<number>;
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
 * gives up only after MAX_ATTEMPTS and only when nothing below it is still
 * running; while children or descendants run it keeps re-parking, because
 * their completions would otherwise be stranded on a failed manager.
 */
export class ResumeLaunchRecovery {
  static readonly MAX_ATTEMPTS = 5;
  static readonly RETRY_SECONDS = 60;

  constructor(private readonly ports: ResumeLaunchRecoveryPorts) {}

  /** True for an AgentLaunchError that says the same launch should work shortly. */
  static isRetryable(error: unknown): boolean {
    return error instanceof Error && error.name === 'AgentLaunchError' && (error as { retryable?: unknown }).retryable === true;
  }

  /**
   * Runs launch (resume/resumeFor) until it succeeds. Returns false when the
   * task was aborted while re-parked (the caller ends its loop as stopped).
   */
  async run(target: ResumeLaunchTarget, launch: () => Promise<void>): Promise<boolean> {
    for (let attempt = 1; ; attempt++) {
      try {
        await launch();
        return true;
      } catch (error) {
        if (!ResumeLaunchRecovery.isRetryable(error)) throw error;
        const openWork = await this.ports.openWork(target.threadId).catch(() => 0);
        if (attempt >= ResumeLaunchRecovery.MAX_ATTEMPTS && openWork === 0) throw error;
        const bound = openWork > 0 ? `${ openWork } open below; no limit` : `attempt ${ attempt }/${ ResumeLaunchRecovery.MAX_ATTEMPTS }`;
        this.ports.warn(`[AgentResume] job ${ target.jobId } task ${ target.taskIndex } resume refused: ${ ResumeLaunchRecovery.describe(error) }; re-parking for ${ ResumeLaunchRecovery.RETRY_SECONDS }s (${ bound })`);
        await this.ports.park(target.jobId, target.taskIndex, AgentWaitRequest.create(ResumeLaunchRecovery.RETRY_SECONDS, 'resume retry'));
        await this.ports.waitForWake(target.threadId, target.signal);
        if (target.signal?.aborted) return false;
        await this.ports.resume(target.jobId, target.taskIndex);
        await this.ports.cancelWait(target.jobId, target.taskIndex);
      }
    }
  }

  private static describe(error: unknown): string {
    const err = error as { name?: string; message?: string };
    return `${ err?.name ?? 'Error' } (${ String(err?.message ?? error).slice(0, 160) })`;
  }
}
