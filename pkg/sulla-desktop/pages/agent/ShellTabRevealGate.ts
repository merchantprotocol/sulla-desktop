// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** The slice of ipcRenderer the gate needs, so tests can pass a recorder. */
export interface ShellTabRevealIpc {
  invoke(channel: string, ...args: unknown[]): Promise<unknown> | unknown;
}

export interface ShellTabRevealState {
  /** The shell has mounted and painted its first frame. */
  painted:            boolean;
  /** The app is shutting down; the shutdown overlay must stay in front. */
  shuttingDown:       boolean;
  /** The vault unlock screen is showing and must stay visible and usable. */
  vaultUnlockVisible: boolean;
}

/**
 * Decides when the shell lets main attach its native tab views.
 *
 * The restored tab is revealed as soon as the shell paints. Backend readiness and the
 * startup overlay never hold it back. A shell overlay that must stay in front (vault
 * unlock, shutdown) detaches the tab views while it is up and they return when it closes.
 */
export class ShellTabRevealGate {
  private revealed = false;
  private overlay = false;

  constructor(
    private readonly ipc: ShellTabRevealIpc,
    private readonly log: Pick<Console, 'warn'> = console,
  ) {}

  update(state: ShellTabRevealState): void {
    const overlay = state.vaultUnlockVisible || state.shuttingDown;
    if (!this.revealed) {
      if (!state.painted || state.shuttingDown) return;
      this.revealed = true;
      this.overlay = overlay;
      // Raise the overlay first so main never attaches a tab view over the unlock screen.
      if (overlay) this.send('internal-tab-view:shell-overlay', true);
      this.send('internal-tab-view:chrome-ready');
      return;
    }
    if (overlay === this.overlay) return;
    this.overlay = overlay;
    this.send('internal-tab-view:shell-overlay', overlay);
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
