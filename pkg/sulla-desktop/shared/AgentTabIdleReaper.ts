// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Closes agent-opened tabs the human hasn't used for a while (30 minutes).
 *
 * "Unused" means the tab is not the active tab and has not been active or
 * interacted with for `idleMs`. Closing a tab never stops its agent job; only
 * the tab goes away (its thread stays and can be reopened).
 *
 * Lives in the renderer (AgentRouter owns one instance) because only the
 * renderer knows which tab is active and when the human switched tabs; main
 * never sees a chat tab's activation. It has no DOM or Electron dependency, so
 * it sits in `shared/` and tests drive it with a fake clock and a fake close
 * action. Kind 'browser' is accepted for any renderer-owned browser tab; the
 * main-owned agent browser sessions use BrowserTabIdleReaper (agent/services)
 * because main is where their tool activity is seen.
 *
 * Interaction tracking: the active tab is never reaped, and switching tabs
 * touches both the tab being left and the tab being shown. So a tab's idle
 * time always starts from the last moment the human had it in front of them;
 * any extra `touch()` (click, typing) just refreshes that.
 */

export type IdleTabKind = 'chat' | 'browser';

export interface IdleReaperClock {
  now(): number;
}

export class SystemIdleReaperClock implements IdleReaperClock {
  now(): number { return Date.now(); }
}

/** Runs `tick` every `ms`; returns a function that stops it. */
export interface IdleReaperScheduler {
  every(ms: number, tick: () => void): () => void;
}

export class IntervalIdleReaperScheduler implements IdleReaperScheduler {
  every(ms: number, tick: () => void): () => void {
    const handle = setInterval(tick, ms);
    return () => clearInterval(handle);
  }
}

/** Closes one tab. Its result is ignored: the tab is untracked before the call, so a refused close is not retried. */
export type IdleTabCloseAction = (tabId: string, kind: IdleTabKind) => unknown;

interface TrackedTab {
  kind:          IdleTabKind;
  openedByAgent: boolean;
  lastUsedAt:    number;
}

export const AGENT_TAB_IDLE_MS = 30 * 60 * 1000;
export const AGENT_TAB_SWEEP_MS = 60 * 1000;

export class AgentTabIdleReaper {
  private readonly tracked = new Map<string, TrackedTab>();
  private stopTimer: (() => void) | null = null;

  constructor(
    private readonly close: IdleTabCloseAction,
    private readonly isActive: (tabId: string) => boolean,
    private readonly clock: IdleReaperClock = new SystemIdleReaperClock(),
    private readonly idleMs: number = AGENT_TAB_IDLE_MS,
  ) {}

  /** Start watching a tab. Only `openedByAgent` tabs are ever reaped; re-tracking keeps the newer flag and resets idle time. */
  track(tabId: string, kind: IdleTabKind, openedByAgent: boolean): void {
    if (!tabId) return;
    this.tracked.set(tabId, { kind, openedByAgent, lastUsedAt: this.clock.now() });
  }

  /** The human viewed or interacted with the tab: restart its idle time. */
  touch(tabId: string | undefined): void {
    const tab = tabId ? this.tracked.get(tabId) : undefined;
    if (tab) tab.lastUsedAt = this.clock.now();
  }

  untrack(tabId: string): void {
    this.tracked.delete(tabId);
  }

  /** Forget tabs that are no longer open (closed by the human or by a return). */
  retain(openTabIds: Iterable<string>): void {
    const open = new Set(openTabIds);
    for (const tabId of [...this.tracked.keys()]) if (!open.has(tabId)) this.tracked.delete(tabId);
  }

  isTracked(tabId: string): boolean {
    return this.tracked.has(tabId);
  }

  /** Close every agent-opened, non-active tab idle for at least `idleMs`. Returns the closed ids. */
  sweep(): string[] {
    const now = this.clock.now();
    const closed: string[] = [];
    for (const [tabId, tab] of [...this.tracked.entries()]) {
      if (!tab.openedByAgent) continue;
      if (this.isActive(tabId)) {
        tab.lastUsedAt = now;
        continue;
      }
      if (now - tab.lastUsedAt < this.idleMs) continue;
      this.tracked.delete(tabId);
      closed.push(tabId);
      try {
        void Promise.resolve(this.close(tabId, tab.kind)).catch(() => undefined);
      } catch { /* one failed close must not stop the sweep */ }
    }
    return closed;
  }

  /** Sweep periodically until stop(). Idempotent. */
  start(scheduler: IdleReaperScheduler = new IntervalIdleReaperScheduler(), everyMs: number = AGENT_TAB_SWEEP_MS): void {
    if (this.stopTimer) return;
    this.stopTimer = scheduler.every(everyMs, () => { this.sweep(); });
  }

  stop(): void {
    this.stopTimer?.();
    this.stopTimer = null;
  }
}
