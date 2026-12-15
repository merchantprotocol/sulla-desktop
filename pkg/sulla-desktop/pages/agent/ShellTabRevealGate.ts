// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** The slice of ipcRenderer the gate needs, so tests can pass a recorder. */
export interface ShellTabRevealIpc {
  invoke(channel: string, ...args: unknown[]): Promise<unknown> | unknown;
}

/** Timer seam so tests can drive the overlay debounce without real time. */
export interface ShellTabRevealTimers {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface ShellTabRevealState {
  /** The shell has mounted and painted its first frame. */
  painted:            boolean;
  /** The app is shutting down; the shutdown overlay must stay in front. */
  shuttingDown:       boolean;
  /** The vault unlock screen is showing and must stay visible and usable. */
  vaultUnlockVisible: boolean;
}

/** How long the vault unlock overlay must stay up before the chat is moved out of its way. */
export const SHELL_OVERLAY_RAISE_DELAY_MS = 400;

const browserTimers: ShellTabRevealTimers = {
  setTimeout:   (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: handle => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
};

/**
 * Decides when the shell lets main attach its native tab views.
 *
 * The restored tab is revealed as soon as the shell paints. Backend readiness and the
 * startup overlay never hold it back. A shell overlay that must stay in front (vault
 * unlock, shutdown) detaches the tab views while it is up and they return when it closes.
 *
 * After the reveal, a vault overlay is only raised once it has stayed up for
 * SHELL_OVERLAY_RAISE_DELAY_MS: at launch the vault briefly reports "waiting on unlock"
 * (~0.1 s) before it unlocks itself, and that blip must not blank the chat. Shutdown and
 * lowering the overlay apply at once.
 */
export class ShellTabRevealGate {
  private revealed = false;
  private overlay = false;
  private pendingRaise: unknown = null;

  constructor(
    private readonly ipc: ShellTabRevealIpc,
    private readonly log: Pick<Console, 'warn'> = console,
    private readonly timers: ShellTabRevealTimers = browserTimers,
    private readonly raiseDelayMs: number = SHELL_OVERLAY_RAISE_DELAY_MS,
  ) {}

  update(state: ShellTabRevealState): void {
    const overlay = state.vaultUnlockVisible || state.shuttingDown;
    if (!this.revealed) {
      if (!state.painted || state.shuttingDown) return;
      this.revealed = true;
      this.overlay = overlay;
      // Always send the current overlay state first, false included: main can still hold a
      // raised overlay from before this shell reloaded, and it never attaches over the unlock screen.
      this.send('internal-tab-view:shell-overlay', overlay);
      this.send('internal-tab-view:chrome-ready');
      return;
    }
    if (!overlay) {
      this.cancelPendingRaise();
      if (!this.overlay) return;
      this.overlay = false;
      this.send('internal-tab-view:shell-overlay', false);
      return;
    }
    if (this.overlay) return;
    if (state.shuttingDown || this.raiseDelayMs <= 0) {
      this.cancelPendingRaise();
      this.raise();
      return;
    }
    if (this.pendingRaise !== null) return;
    this.pendingRaise = this.timers.setTimeout(() => {
      this.pendingRaise = null;
      this.raise();
    }, this.raiseDelayMs);
  }

  dispose(): void {
    this.cancelPendingRaise();
  }

  private raise(): void {
    if (this.overlay) return;
    this.overlay = true;
    this.send('internal-tab-view:shell-overlay', true);
  }

  private cancelPendingRaise(): void {
    if (this.pendingRaise === null) return;
    this.timers.clearTimeout(this.pendingRaise);
    this.pendingRaise = null;
  }

  private send(channel: string, ...args: unknown[]): void {
    try {
      void Promise.resolve(this.ipc.invoke(channel, ...args)).catch(error => {
        this.log.warn(`[ShellTabRevealGate] ${ channel } failed`, error);
      });
    } catch (error) {
      this.log.warn(`[ShellTabRevealGate] ${ channel } failed`, error);
    }
  }
}
