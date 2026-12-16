// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface InProcessWorkflowAdmissionClock {
  now(): Date;
  sleep(milliseconds: number, signal?: AbortSignal): Promise<void>;
}

export type InProcessWorkflowManagerHealthProbe = () => Promise<boolean>;

/** System clock used for admission timestamps and cancellable polling delays. */
export class SystemInProcessWorkflowAdmissionClock implements InProcessWorkflowAdmissionClock {
  now(): Date { return new Date(); }

  sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
    if (!signal) return new Promise(resolve => setTimeout(resolve, milliseconds));
    if (signal.aborted) return Promise.reject(this.abortError());

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, milliseconds);
      const onAbort = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        reject(this.abortError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
  }

  private abortError(): Error {
    const error = new Error('Workflow admission was aborted.');
    error.name = 'AbortError';
    return error;
  }
}

/** Polls a short admission transaction without holding either advisory lock while waiting. */
export class InProcessWorkflowAdmission {
  constructor(
    private readonly clock: InProcessWorkflowAdmissionClock = new SystemInProcessWorkflowAdmissionClock(),
    private readonly pollIntervalMs = 1_000,
    private readonly managerHealthProbe: InProcessWorkflowManagerHealthProbe = async() => true,
  ) {}

  now(): Date { return this.clock.now(); }

  async managerIsHealthy(): Promise<boolean> {
    try { return await this.managerHealthProbe(); } catch { return false; }
  }

  async waitForSlot(tryAdmit: () => Promise<boolean>, signal?: AbortSignal): Promise<void> {
    while (true) {
      this.throwIfAborted(signal);
      if (await tryAdmit()) return;
      this.throwIfAborted(signal);
      await this.clock.sleep(this.pollIntervalMs, signal);
    }
  }

  private throwIfAborted(signal?: AbortSignal): void {
    if (!signal?.aborted) return;
    if (signal.reason instanceof Error) throw signal.reason;
    const error = new Error('Workflow admission was aborted.');
    error.name = 'AbortError';
    throw error;
  }
}
