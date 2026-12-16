// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface HiddenTabReleaseClock {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface HiddenTabReleaserOptions {
  timeoutMs?: number;
  retryMs?: number;
  isHidden(tabId: string): boolean;
  canRelease(tabId: string): boolean;
  release(tabId: string): void;
}

/** Releases a hidden tab only after its uninterrupted hidden interval has elapsed. */
export class HiddenTabReleaser {
  static readonly DEFAULT_TIMEOUT_MS = 10 * 60_000;
  static readonly DEFAULT_RETRY_MS = 30_000;

  private readonly hiddenSince = new Map<string, number>();
  private readonly timers = new Map<string, unknown>();
  private readonly timeoutMs: number;
  private readonly retryMs: number;

  constructor(
    private readonly clock: HiddenTabReleaseClock,
    private readonly options: HiddenTabReleaserOptions,
  ) {
    this.timeoutMs = Math.max(0, options.timeoutMs ?? HiddenTabReleaser.DEFAULT_TIMEOUT_MS);
    this.retryMs = Math.max(1, options.retryMs ?? HiddenTabReleaser.DEFAULT_RETRY_MS);
  }

  /** Begin the timer once; repeated hidden notifications must not reset it. */
  hide(tabId: string): void {
    if (this.hiddenSince.has(tabId)) return;
    this.hiddenSince.set(tabId, this.clock.now());
    this.schedule(tabId, this.timeoutMs);
  }

  /** Cancel and forget the hidden interval as soon as the tab is shown. */
  show(tabId: string): void {
    this.clearTimer(tabId);
    this.hiddenSince.delete(tabId);
  }

  /** Forget a tab that was closed or stopped being a chat. */
  forget(tabId: string): void {
    this.show(tabId);
  }

  /** Recheck a pending tab when its activity signal changes. */
  recheck(tabId: string): void {
    if (!this.hiddenSince.has(tabId)) return;
    this.clearTimer(tabId);
    this.check(tabId);
  }

  recheckAll(): void {
    for (const tabId of this.hiddenSince.keys()) this.recheck(tabId);
  }

  dispose(): void {
    for (const tabId of this.timers.keys()) this.clearTimer(tabId);
    this.hiddenSince.clear();
  }

  private schedule(tabId: string, delayMs: number): void {
    this.clearTimer(tabId);
    const handle = this.clock.setTimeout(() => {
      this.timers.delete(tabId);
      this.check(tabId);
    }, delayMs);
    this.timers.set(tabId, handle);
  }

  private check(tabId: string): void {
    const hiddenAt = this.hiddenSince.get(tabId);
    if (hiddenAt === undefined) return;
    if (!this.options.isHidden(tabId)) {
      this.show(tabId);
      return;
    }

    const remainingMs = hiddenAt + this.timeoutMs - this.clock.now();
    if (remainingMs > 0) {
      this.schedule(tabId, remainingMs);
      return;
    }

    if (!this.options.canRelease(tabId)) {
      this.schedule(tabId, this.retryMs);
      return;
    }

    this.hiddenSince.delete(tabId);
    this.options.release(tabId);
  }

  private clearTimer(tabId: string): void {
    const handle = this.timers.get(tabId);
    if (handle === undefined) return;
    this.clock.clearTimeout(handle);
    this.timers.delete(tabId);
  }
}
