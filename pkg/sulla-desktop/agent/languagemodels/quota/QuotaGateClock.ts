// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Wall-clock source for the quota gate (epoch ms). Injected so tests can drive time. */
export interface Clock {
  now(): number;
}

export class SystemClock implements Clock {
  now(): number {
    return Date.now();
  }
}

/** Opaque handle for a scheduled wake-up. */
export type QuotaGateTimerHandle = unknown;

/** Schedules the gate's expiry checks. Injected so tests never wait on real timers. */
export interface QuotaGateTimer {
  set(callback: () => void, delayMs: number): QuotaGateTimerHandle;
  clear(handle: QuotaGateTimerHandle): void;
}

/** Real timers, unref'd so a pending quota wait never keeps the process alive. */
export class NodeQuotaGateTimer implements QuotaGateTimer {
  set(callback: () => void, delayMs: number): QuotaGateTimerHandle {
    const handle = setTimeout(callback, Math.max(0, delayMs));
    (handle as { unref?: () => void }).unref?.();
    return handle;
  }

  clear(handle: QuotaGateTimerHandle): void {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  }
}
