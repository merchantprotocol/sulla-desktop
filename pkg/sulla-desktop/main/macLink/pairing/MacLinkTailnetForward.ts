// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { TailnetProvider, TailnetProviderStatus } from './TailnetProvider';

/** Keeps the embedded node's TCP Serve rule aligned with pairing/link listener lifetime. */
export class MacLinkTailnetForward {
  private forwardedPort: number | null = null;
  private lastFailure = '';

  constructor(private readonly tailnet: TailnetProvider) {}

  async reconcile(active: boolean, port: number, status: TailnetProviderStatus): Promise<void> {
    if (status.mode !== 'built-in') return;
    if (!active || status.state !== 'ok') {
      await this.remove(this.forwardedPort ?? port);
      return;
    }
    if (this.forwardedPort === port) return;
    if (this.forwardedPort !== null) await this.remove(this.forwardedPort);
    try {
      await this.configure(port, port);
      this.forwardedPort = port;
      this.lastFailure = '';
    } catch (error) {
      this.logFailure(error);
    }
  }

  /** Removes only this feature's port before the selected embedded daemon stops. */
  async stop(): Promise<void> {
    if (this.forwardedPort === null) return;
    await this.remove(this.forwardedPort);
  }

  private async remove(port: number): Promise<void> {
    try {
      await this.configure(port, null);
      if (this.forwardedPort === port) this.forwardedPort = null;
      this.lastFailure = '';
    } catch (error) {
      this.logFailure(error);
    }
  }

  private async configure(port: number, targetPort: number | null): Promise<void> {
    if (!this.tailnet.configureTcpForward) throw new Error('The selected tailnet provider cannot configure embedded TCP forwarding.');
    await this.tailnet.configureTcpForward(port, targetPort);
  }

  private logFailure(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    if (message === this.lastFailure) return;
    this.lastFailure = message;
    console.warn('[MacLink] Embedded Tailscale TCP forwarding is unavailable; Cloud remains the fallback.', message);
  }
}
