// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface ProbeTimerHandle {
  cancel(): void;
}

export interface ProbeTimerScheduler {
  schedule(delayMs: number, callback: () => void): ProbeTimerHandle;
}

class DefaultProbeTimerScheduler implements ProbeTimerScheduler {
  schedule(delayMs: number, callback: () => void): ProbeTimerHandle {
    const timer = setTimeout(callback, delayMs);
    timer.unref?.();
    return { cancel: () => clearTimeout(timer) };
  }
}

/**
 * Bounds a container/Docker liveness probe so a stalled `docker inspect`
 * (guest exec with no deadline) can never block the capability mirror chain,
 * a launch, or a turn's reuse check. A probe that does not settle in time, or
 * that throws, resolves to the caller's `fallback` (normally `'unknown'`).
 *
 * The underlying probe keeps running; only the wait is bounded.
 */
export class LivenessProbeTimeout {
  static readonly DEFAULT_TIMEOUT_MS = 4_000;

  private readonly timeoutMs: number;

  constructor(
    timeoutMs: number = LivenessProbeTimeout.DEFAULT_TIMEOUT_MS,
    private readonly scheduler: ProbeTimerScheduler = new DefaultProbeTimerScheduler(),
  ) {
    this.timeoutMs = Math.max(1, timeoutMs);
  }

  run<T, F>(probe: () => Promise<T>, fallback: F): Promise<T | F> {
    return new Promise<T | F>(resolve => {
      let settled = false;
      const finish = (value: T | F) => {
        if (settled) return;
        settled = true;
        timer.cancel();
        resolve(value);
      };
      const timer = this.scheduler.schedule(this.timeoutMs, () => finish(fallback));
      let pending: Promise<T>;
      try {
        pending = probe();
      } catch {
        finish(fallback);
        return;
      }
      Promise.resolve(pending).then(finish, () => finish(fallback));
    });
  }
}
