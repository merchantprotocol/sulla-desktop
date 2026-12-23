// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type * as childProcess from 'node:child_process';

import { getWakeAdmission } from '@pkg/main/power/WakeAdmissionRuntime';
import type { WakeAdmissionPriority, WakeAdmissionRequest } from '@pkg/main/power/WakeAdmissionTypes';
import type { StreamCallbacks } from './BaseLanguageModel';

class ModelCliMemoryWaitActivity {
  static readonly WAITING_TEXT = 'Waiting for memory';

  constructor(private readonly onActivity?: StreamCallbacks['onActivity']) {}

  update(waiting: boolean): void {
    try {
      this.onActivity?.(waiting ? ModelCliMemoryWaitActivity.WAITING_TEXT : '', 'status');
    } catch { /* Renderer activity is best-effort and cannot block a start. */ }
  }
}

/**
 * Holds admission until the returned local ChildProcess emits 'spawn'.
 * For VM/container transports this confirms helper creation only, not that
 * guest provider execution is live.
 */
export class ModelCliStartAdmission {
  constructor(private readonly getAdmission: typeof getWakeAdmission = getWakeAdmission) {}

  start<T extends childProcess.ChildProcessWithoutNullStreams>(
    signal: AbortSignal | undefined,
    priority: WakeAdmissionPriority,
    spawn: () => T,
    onSpawn: (process: T, startedAtMs: number) => void = () => {},
    onActivity?: StreamCallbacks['onActivity'],
  ): Promise<T> {
    const memoryWaitActivity = new ModelCliMemoryWaitActivity(onActivity);
    const request: WakeAdmissionRequest = {
      kind: 'model-cli',
      priority,
      signal,
      onMemoryWait: waiting => memoryWaitActivity.update(waiting),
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
    }));
  }

  private static abortError(): Error {
    const error = new Error('Model CLI start aborted');
    error.name = 'AbortError';
    return error;
  }
}
