// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type * as childProcess from 'node:child_process';

import { getWakeAdmission } from '@pkg/main/power/WakeAdmissionRuntime';
import type { WakeAdmissionPriority } from '@pkg/main/power/WakeAdmissionTypes';

type WakeAdmissionPort = ReturnType<typeof getWakeAdmission>;

/**
 * Reports, while one CLI start sits in the admission queue, whether the queue is
 * blocked on memory. Polls the shared admission status; never affects admission.
 */
export class ModelCliMemoryWaitWatcher {
  static readonly POLL_MS = 1_000;

  private timer: ReturnType<typeof setTimeout> | null = null;
  private waiting = false;
  private stopped = false;

  constructor(
    private readonly admission: WakeAdmissionPort,
    private readonly onChange: (waiting: boolean) => void,
  ) {}

  start(): void {
    if (this.stopped || this.timer) return;
    // First check after one poll interval: a brand-new request has no probe yet and
    // would otherwise flash a spurious memory notice.
    this.timer = setTimeout(() => this.check(), ModelCliMemoryWaitWatcher.POLL_MS);
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.set(false);
  }

  private check(): void {
    this.timer = null;
    if (this.stopped) return;
    let waiting = false;
    try {
      const status = this.admission.status();
      waiting = status.waitingFor === 'memory' && status.memory.state !== 'ready';
    } catch { /* Status is advisory only. */ }
    this.set(waiting);
    this.timer = setTimeout(() => this.check(), ModelCliMemoryWaitWatcher.POLL_MS);
  }

  private set(waiting: boolean): void {
    if (this.waiting === waiting) return;
    this.waiting = waiting;
    try { this.onChange(waiting) } catch { /* Progress reporting must not affect admission. */ }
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
    onMemoryWaitChange?: (waiting: boolean) => void,
  ): Promise<T> {
    const admission = this.getAdmission();
    const memoryWait = onMemoryWaitChange ? new ModelCliMemoryWaitWatcher(admission, onMemoryWaitChange) : undefined;
    const admitted = admission.admitStart({ kind: 'model-cli', priority, signal }, admissionSignal => new Promise<T>((resolve, reject) => {
      memoryWait?.stop();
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
    if (memoryWait) {
      memoryWait.start();
      void admitted.then(() => memoryWait.stop(), () => memoryWait.stop());
    }

    return admitted;
  }

  private static abortError(): Error {
    const error = new Error('Model CLI start aborted');
    error.name = 'AbortError';
    return error;
  }
}

/** Maps CLI memory-wait transitions onto the chat's status activity line. */
export class ModelCliMemoryWaitActivity {
  static readonly WAITING_TEXT = 'Waiting for memory';
  static readonly RESUMED_TEXT = 'Preparing your turn…';

  constructor(private readonly onActivity?: (message: string, reportingActivity?: 'status' | 'tool') => void) {}

  readonly onMemoryWaitChange = (waiting: boolean): void => {
    try {
      this.onActivity?.(waiting ? ModelCliMemoryWaitActivity.WAITING_TEXT : ModelCliMemoryWaitActivity.RESUMED_TEXT, 'status');
    } catch { /* renderer unavailable */ }
  };
}
