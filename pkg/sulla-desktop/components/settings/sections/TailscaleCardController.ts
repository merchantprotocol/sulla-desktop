// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { TAILSCALE_IPC } from '@pkg/shared/tailscale';

import type { TailnetApprovalState, TailnetStatus } from '@pkg/shared/tailscale';

export type TailscaleCardPhase =
  | 'connected'
  | 'pending-approval'
  | 'off'
  | 'waiting-for-cloud'
  | 'denied'
  | 'revoked'
  | 'signed-out'
  | 'error';

/** Narrow renderer port so this controller doesn't depend on Electron's channel registry. */
export interface TailnetCardIpc {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  on(channel: string, listener: (...args: unknown[]) => void): unknown;
  removeListener(channel: string, listener: (...args: unknown[]) => void): unknown;
}

export interface TailscaleCardControllerDependencies {
  ipc: TailnetCardIpc;
}

/** Owns the Sulla network card's state and status IPC lifecycle. */
export class TailscaleCardController {
  phase: TailscaleCardPhase = 'signed-out';
  status: TailnetStatus | null = null;
  busy = false;
  errorMessage = '';

  private readonly ipc: TailnetCardIpc;
  private readonly statusChangedListener: (...args: unknown[]) => void;
  private listening = false;

  constructor(dependencies: TailscaleCardControllerDependencies) {
    this.ipc = dependencies.ipc;
    this.statusChangedListener = (_event, status) => this.applyStatus(status);
  }

  get statusLabel(): string {
    switch (this.phase) {
      case 'connected': return 'Connected';
      case 'pending-approval': return 'Waiting for approval';
      case 'off': return 'Off';
      case 'waiting-for-cloud': return 'Waiting for Cloud';
      case 'denied': return 'Denied';
      case 'revoked': return 'Revoked';
      case 'error': return "Can't connect";
      default: return 'Not signed in';
    }
  }

  get statusTone(): 'muted' | 'warn' | 'ok' | 'bad' {
    switch (this.phase) {
      case 'connected': return 'ok';
      case 'pending-approval':
      case 'waiting-for-cloud': return 'warn';
      case 'denied':
      case 'revoked':
      case 'error': return 'bad';
      default: return 'muted';
    }
  }

  get nodeName(): string {
    return this.status?.self?.hostName || 'This device';
  }

  get networkName(): string {
    return 'Sulla account';
  }

  get nodeAddress(): string {
    const addresses = this.status?.self?.ips ?? [];

    return addresses.find(address => /^100\./.test(address)) ?? '—';
  }

  get hasToggle(): boolean {
    return this.phase === 'connected' || this.phase === 'pending-approval' || this.phase === 'off' || this.phase === 'waiting-for-cloud';
  }

  async mount(): Promise<void> {
    if (!this.listening) {
      this.ipc.on(TAILSCALE_IPC.statusChanged, this.statusChangedListener);
      this.listening = true;
    }
    await this.refreshStatus();
  }

  dispose(): void {
    if (!this.listening) return;
    this.ipc.removeListener(TAILSCALE_IPC.statusChanged, this.statusChangedListener);
    this.listening = false;
  }

  async refreshStatus(): Promise<void> {
    this.busy = true;
    this.errorMessage = '';
    try {
      this.applyStatus(await this.ipc.invoke(TAILSCALE_IPC.status));
    } catch {
      this.phase = 'error';
      this.errorMessage = "This device couldn't connect. Check that it's online, then try again.";
    } finally {
      this.busy = false;
    }
  }

  async turnOn(): Promise<void> {
    await this.setEnabled(true);
  }

  async turnOff(): Promise<void> {
    await this.setEnabled(false);
  }

  async tryAgain(): Promise<void> {
    if (this.status?.enabled) {
      await this.refreshStatus();

      return;
    }
    await this.turnOn();
  }

  private async setEnabled(enabled: boolean): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.errorMessage = '';
    try {
      this.applyStatus(await this.ipc.invoke(TAILSCALE_IPC.setEnabled, enabled));
    } catch {
      this.phase = 'error';
      this.errorMessage = "This device couldn't connect. Check that it's online, then try again.";
    } finally {
      this.busy = false;
    }
  }

  private applyStatus(value: unknown): void {
    if (!value || typeof value !== 'object') {
      this.phase = 'error';
      this.errorMessage = "This device couldn't connect. Check that it's online, then try again.";

      return;
    }

    const status = value as TailnetStatus;
    this.status = status;
    this.errorMessage = '';
    if (status.backendState === 'Stopped') this.errorMessage = "This device couldn't connect. Check that it's online, then try again.";

    if (status.approvalState === 'signed_out') {
      this.phase = 'signed-out';

      return;
    }
    if (!status.enabled || status.mode === 'off') {
      this.phase = 'off';

      return;
    }

    this.phase = this.phaseForApproval(status.approvalState);
    if (this.phase !== 'signed-out') return;
    if (status.loggedIn) {
      this.phase = 'connected';
    } else if (status.backendState === 'Stopped') {
      this.phase = 'error';
    }
  }

  private phaseForApproval(approvalState: TailnetApprovalState | undefined): TailscaleCardPhase {
    switch (approvalState) {
      case 'waiting_for_cloud': return 'waiting-for-cloud';
      case 'pending_approval': return 'pending-approval';
      case 'approved': return 'connected';
      case 'denied': return 'denied';
      case 'revoked': return 'revoked';
      default: return 'signed-out';
    }
  }
}
