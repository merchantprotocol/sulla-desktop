// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Closes agent-opened background browser tabs after 30 minutes unused.
 *
 * Agents open browser tabs in the background (hidden `browser/background_browse`
 * tabs and the inline browser sessions of hidden sub-agent jobs). Nobody is
 * looking at those, so a forgotten one would hold a renderer forever. Each
 * tool call against a tab touches it; a sweep closes every agent-opened tab
 * that has gone `idleMs` without a touch. Tabs the human opened themselves are
 * never tracked, so they are never auto-closed.
 *
 * The closer may decline (for example while the human has taken control of an
 * inline session); a declined close counts as use and restarts the idle timer.
 */

export interface BrowserTabIdleClock {
  now(): number;
}

export class SystemBrowserTabIdleClock implements BrowserTabIdleClock {
  now(): number { return Date.now(); }
}

/** Timer seam so tests drive sweeps by hand instead of waiting. */
export interface BrowserTabIdleScheduler {
  every(intervalMs: number, run: () => void): { cancel(): void };
}

export class SystemBrowserTabIdleScheduler implements BrowserTabIdleScheduler {
  every(intervalMs: number, run: () => void): { cancel(): void } {
    const handle = setInterval(run, intervalMs);
    (handle as { unref?: () => void }).unref?.();
    return { cancel: () => clearInterval(handle) };
  }
}

/** Which surface a tracked tab lives on, so the closer can route the close. */
export type BrowserTabIdleKind = 'hidden' | 'inline';

/** Closes one tab. Resolve false to decline (tab is in use); the reaper keeps it. */
export interface BrowserTabIdleCloser {
  close(tabId: string, kind: BrowserTabIdleKind): Promise<boolean>;
}

/**
 * Production closer: hidden tabs via the Chrome API service, inline sessions
 * via the inline browser session service. Imports are lazy so loading the
 * reaper never pulls Electron-bound modules into a tool's import graph.
 */
export class DefaultBrowserTabIdleCloser implements BrowserTabIdleCloser {
  async close(tabId: string, kind: BrowserTabIdleKind): Promise<boolean> {
    if (kind === 'inline') {
      const { inlineBrowserSessionService } = await import('@pkg/main/browserTabs/InlineBrowserSessionService');
      const snapshot = inlineBrowserSessionService.snapshot(tabId);
      if (!snapshot || snapshot.status === 'closed') return true;
      // The human is using it right now: never pull it out from under them.
      if (snapshot.status === 'human_control' || snapshot.status === 'needs_you') return false;
      inlineBrowserSessionService.close(tabId, 'agent');
      return true;
    }
    const { getChromeApi } = await import('@pkg/main/chromeApi');
    await getChromeApi().tabs.remove(tabId);
    return true;
  }
}

export interface BrowserTabIdleLogger {
  info(message: string, data: Record<string, unknown>): void;
}

export class ConsoleBrowserTabIdleLogger implements BrowserTabIdleLogger {
  info(message: string, data: Record<string, unknown>): void {
    console.log(`[BrowserTabIdleReaper] ${ message }`, data);
  }
}

export const BROWSER_TAB_IDLE_MS = 30 * 60 * 1000;
export const BROWSER_TAB_IDLE_SWEEP_MS = 60 * 1000;

interface TrackedBrowserTab {
  kind:     BrowserTabIdleKind;
  lastUsed: number;
}

export class BrowserTabIdleReaper {
  private readonly tabs = new Map<string, TrackedBrowserTab>();
  private timer: { cancel(): void } | null = null;
  private sweeping: Promise<string[]> | null = null;

  constructor(
    private readonly closer: BrowserTabIdleCloser = new DefaultBrowserTabIdleCloser(),
    private readonly clock: BrowserTabIdleClock = new SystemBrowserTabIdleClock(),
    private readonly scheduler: BrowserTabIdleScheduler | null = new SystemBrowserTabIdleScheduler(),
    private readonly logger: BrowserTabIdleLogger = new ConsoleBrowserTabIdleLogger(),
    private readonly idleMs: number = BROWSER_TAB_IDLE_MS,
    private readonly sweepMs: number = BROWSER_TAB_IDLE_SWEEP_MS,
  ) {}

  /**
   * Start the idle clock for a tab. Only agent-opened tabs are tracked; a tab
   * the human opened is ignored (and forgotten if it was tracked before).
   */
  track(tabId: string, openedByAgent: boolean, kind: BrowserTabIdleKind = 'hidden'): void {
    const id = String(tabId ?? '').trim();
    if (!id) return;
    if (!openedByAgent) {
      this.tabs.delete(id);
      return;
    }
    this.tabs.set(id, { kind, lastUsed: this.clock.now() });
    this.ensureTimer();
  }

  /** A tool call used this tab: restart its idle clock. Unknown tabs are ignored. */
  touch(tabId: string): void {
    const tracked = this.tabs.get(String(tabId ?? '').trim());
    if (tracked) tracked.lastUsed = this.clock.now();
  }

  /** The tab closed by other means (agent close, human close, foreground grant). */
  untrack(tabId: string): void {
    this.tabs.delete(String(tabId ?? '').trim());
    if (this.tabs.size === 0) this.stopTimer();
  }

  isTracked(tabId: string): boolean {
    return this.tabs.has(tabId);
  }

  /** Close every tracked tab idle for at least `idleMs`. Resolves the ids closed. */
  sweep(): Promise<string[]> {
    if (!this.sweeping) {
      this.sweeping = this.runSweep().finally(() => { this.sweeping = null; });
    }
    return this.sweeping;
  }

  /** Stop the background timer and forget every tab (app shutdown, tests). */
  dispose(): void {
    this.stopTimer();
    this.tabs.clear();
  }

  private async runSweep(): Promise<string[]> {
    const now = this.clock.now();
    const due = [...this.tabs.entries()].filter(([, tab]) => now - tab.lastUsed >= this.idleMs);
    const closed: string[] = [];
    for (const [tabId, tab] of due) {
      let didClose = false;
      try {
        didClose = await this.closer.close(tabId, tab.kind);
      } catch (error) {
        // The tab is already gone or its surface died; nothing left to keep.
        this.logger.info('idle close failed; forgetting tab', { tabId, kind: tab.kind, error: (error as Error).message });
        didClose = true;
      }
      if (!this.tabs.has(tabId)) continue;
      if (didClose) {
        this.tabs.delete(tabId);
        closed.push(tabId);
        this.logger.info('closed idle agent browser tab', { tabId, kind: tab.kind, idleMs: now - tab.lastUsed });
      } else {
        this.touch(tabId);
      }
    }
    if (this.tabs.size === 0) this.stopTimer();
    return closed;
  }

  private ensureTimer(): void {
    if (this.timer || !this.scheduler) return;
    this.timer = this.scheduler.every(this.sweepMs, () => { void this.sweep() });
  }

  private stopTimer(): void {
    this.timer?.cancel();
    this.timer = null;
  }
}

/** Process-wide instance shared by browser/tab, background_browse and the bridge resolver. */
export class BrowserTabIdleReaperRegistry {
  private static instance: BrowserTabIdleReaper | null = null;

  static get(): BrowserTabIdleReaper {
    if (!this.instance) this.instance = new BrowserTabIdleReaper();
    return this.instance;
  }

  /** Test seam: install a reaper with a fake clock, scheduler and closer. */
  static install(reaper: BrowserTabIdleReaper | null): void {
    this.instance?.dispose();
    this.instance = reaper;
  }
}
