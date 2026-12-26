// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type * as childProcess from 'node:child_process';

import { getWakeAdmission } from '@pkg/main/power/WakeAdmissionRuntime';
import { WakeAdmissionCancelledError, type WakeAdmissionPriority, type WakeAdmissionRequest } from '@pkg/main/power/WakeAdmissionTypes';
import type { MemoryWaitReason } from '@pkg/shared/agentReadinessStatus';
import type { BaseThreadState } from '../nodes/Graph';
import { MemoryAdmissionNoticePublisher } from '../services/MemoryAdmissionNoticePublisher';
import { MemoryWaitNoticeSession } from '../services/MemoryWaitNoticeSession';

/**
 * Holds admission until the returned local ChildProcess emits 'spawn'.
 * For VM/container transports this confirms helper creation only, not that
 * guest provider execution is live.
 */
export class ModelCliStartAdmission {
  constructor(
    private readonly getAdmission: typeof getWakeAdmission = getWakeAdmission,
    private readonly memoryWaitNotice: MemoryAdmissionNoticePublisher = new MemoryAdmissionNoticePublisher(),
  ) {}

  start<T extends childProcess.ChildProcessWithoutNullStreams>(
    signal: AbortSignal | undefined,
    priority: WakeAdmissionPriority,
    spawn: () => T,
    onSpawn: (process: T, startedAtMs: number) => void = () => {},
    state?: BaseThreadState,
  ): Promise<T> {
    const memoryWaitSession = new MemoryWaitNoticeSession(this.memoryWaitNotice, state);
    const key = this.queueKey(state);
    const request: WakeAdmissionRequest = {
      kind: 'model-cli',
      priority,
      signal,
      ...(key ? { key } : {}),
      onMemoryWait: (waiting, reason?: MemoryWaitReason) => {
        memoryWaitSession.setWaiting(waiting, reason);
      },
    };
    return this.getAdmission().admitStart(request, admissionSignal => new Promise<T>((resolve, reject) => {
      if (admissionSignal.aborted) {
        reject(this.abortError(priority, 'aborted-before-spawn', admissionSignal.reason));
        return;
      }

      let process: T | undefined;
      let settled = false;
      const cleanup = () => {
        process?.removeListener('spawn', handleSpawn);
        process?.removeListener('error', handleError);
        admissionSignal.removeEventListener('abort', handleAbort);
      };
      const settleError = (error: unknown, terminate = false) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (terminate && process) {
          // Keep late process errors observed while an abort is stopping a
          // child whose spawn event has not completed yet.
          process.once('error', () => {});
          try { process.kill('SIGTERM') } catch { /* already exited */ }
        }
        reject(error);
      };
      const handleSpawn = () => {
        if (settled || !process) return;
        try {
          onSpawn(process, Date.now());
        } catch (error) {
          settleError(error, true);
          return;
        }
        settled = true;
        cleanup();
        resolve(process);
      };
      const handleError = (error: Error) => settleError(error);
      const handleAbort = () => settleError(this.abortError(priority, 'aborted-during-spawn', admissionSignal.reason), true);

      try {
        process = spawn();
        process.once('spawn', handleSpawn);
        process.once('error', handleError);
        admissionSignal.addEventListener('abort', handleAbort, { once: true });
        if (admissionSignal.aborted) handleAbort();
      } catch (error) {
        settleError(error);
      }
    })).finally(() => memoryWaitSession.clear());
  }

  /** One queue entry per thread: a repeated spawn request for the same thread joins the queued one. */
  private queueKey(state: BaseThreadState | undefined): string | undefined {
    const threadId = state?.metadata?.threadId;
    return typeof threadId === 'string' && threadId.length > 0 ? `thread:${ threadId }` : undefined;
  }

  /** Neutral cancellation (never gate wording in a chat), with its cause named in the log. */
  private abortError(priority: WakeAdmissionPriority, where: string, signalReason?: unknown): WakeAdmissionCancelledError {
    console.warn('[ModelCliStartAdmission] Model CLI start cancelled.', {
      priority,
      where,
      signalReason: signalReason instanceof Error ? `${ signalReason.name }: ${ signalReason.message }` : signalReason === undefined ? undefined : String(signalReason),
    });
    return new WakeAdmissionCancelledError('aborted', signalReason);
  }
}
