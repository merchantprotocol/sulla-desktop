// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type * as childProcess from 'node:child_process';

import { getWakeAdmission } from '@pkg/main/power/WakeAdmissionRuntime';
import type { WakeAdmissionPriority, WakeAdmissionRequest } from '@pkg/main/power/WakeAdmissionTypes';
import type { MemoryWaitReason } from '@pkg/shared/agentReadinessStatus';
import type { BaseThreadState } from '../nodes/Graph';
import { MemoryAdmissionNoticePublisher } from '../services/MemoryAdmissionNoticePublisher';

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
    const noticeToken = globalThis.crypto.randomUUID();
    let memoryWaitActive = false;
    let memoryWaitReason: MemoryWaitReason | undefined;
    const request: WakeAdmissionRequest = {
      kind: 'model-cli',
      priority,
      signal,
      onMemoryWait: (waiting, reason?: MemoryWaitReason) => {
        if (waiting === memoryWaitActive && (!waiting || reason === memoryWaitReason)) return;
        memoryWaitActive = waiting;
        memoryWaitReason = waiting ? reason : undefined;
        this.memoryWaitNotice.update(state, waiting, noticeToken, reason);
      },
    };
    return this.getAdmission().admitStart(request, admissionSignal => new Promise<T>((resolve, reject) => {
      if (admissionSignal.aborted) {
        reject(ModelCliStartAdmission.abortError());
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
      const handleAbort = () => settleError(ModelCliStartAdmission.abortError(), true);

      try {
        process = spawn();
        process.once('spawn', handleSpawn);
        process.once('error', handleError);
        admissionSignal.addEventListener('abort', handleAbort, { once: true });
        if (admissionSignal.aborted) handleAbort();
      } catch (error) {
        settleError(error);
      }
    })).finally(() => {
      if (!memoryWaitActive) return;
      memoryWaitActive = false;
      memoryWaitReason = undefined;
      this.memoryWaitNotice.update(state, false, noticeToken);
    });
  }

  private static abortError(): Error {
    const error = new Error('Model CLI start aborted');
    error.name = 'AbortError';
    return error;
  }
}
