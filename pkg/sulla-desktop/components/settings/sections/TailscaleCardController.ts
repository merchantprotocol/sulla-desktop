// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { QrSvgEncoder } from '@pkg/main/remoteWeb/QrSvgEncoder';
import { TAILSCALE_IPC } from '@pkg/shared/tailscale';

import type { TailnetStatus } from '@pkg/shared/tailscale';
import { ipcRenderer, type IpcRendererListener } from '@pkg/utils/ipcRenderer';

export type TailscaleCardPhase = 'signed-out' | 'signing-in' | 'connected' | 'off' | 'error';

export interface TailscaleCardControllerDependencies {
  ipc: typeof ipcRenderer;
  openExternal: (url: string) => void;
  writeClipboard: (text: string) => Promise<void>;
  qrEncoder?: QrSvgEncoder;
}

/** Owns the renderer state and IPC lifecycle for the built-in Tailscale card. */
export class TailscaleCardController {
  phase: TailscaleCardPhase = 'signed-out';
  status: TailnetStatus | null = null;
  busy = false;
  loginUrl: string | null = null;
  loginQrSvg: string | null = null;
  copied = false;
  copyError = '';

  private readonly ipc: typeof ipcRenderer;
  private readonly openExternal: (url: string) => void;
  private readonly writeClipboard: (text: string) => Promise<void>;
  private readonly qrEncoder: QrSvgEncoder;
  private readonly statusChangedListener: IpcRendererListener<typeof TAILSCALE_IPC.statusChanged>;
  private signedOutByUser = false;
  private listening = false;
  private copyTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(dependencies: TailscaleCardControllerDependencies) {
    this.ipc = dependencies.ipc;
    this.openExternal = dependencies.openExternal;
    this.writeClipboard = dependencies.writeClipboard;
    this.qrEncoder = dependencies.qrEncoder ?? new QrSvgEncoder();
    this.statusChangedListener = (_event, status) => this.applyStatus(status);
  }

  get statusLabel(): string {
    switch (this.phase) {
      case 'signing-in': return 'Signing in';
      case 'connected': return 'Online';
      case 'off': return 'Off';
      case 'error': return "Can't connect";
      default: return 'Not signed in';
    }
  }

  get statusTone(): 'muted' | 'warn' | 'ok' | 'bad' {
    switch (this.phase) {
      case 'signing-in': return 'warn';
      case 'connected': return 'ok';
      case 'error': return 'bad';
      default: return 'muted';
    }
  }

  get displayLoginUrl(): string {
    return this.loginUrl?.replace(/^https?:\/\//i, '') ?? '';
  }

  get nodeName(): string {
    return this.status?.self?.hostName || this.status?.self?.dnsName || '—';
  }

  get tailnetName(): string {
    return this.status?.tailnetName || this.status?.self?.dnsName || '—';
  }

  get nodeAddress(): string {
    const addresses = this.status?.self?.ips ?? [];
    return addresses.find(address => address.includes('.')) || addresses[0] || '—';
  }

  get sourceLabel(): string {
    return this.status?.mode === 'system' ? 'Using your Tailscale app' : "Using Sulla's built-in Tailscale";
  }

  async mount(): Promise<void> {
    if (!this.listening) {
      this.ipc.on(TAILSCALE_IPC.statusChanged, this.statusChangedListener);
      this.listening = true;
    }
    await this.refreshStatus();
  }

  dispose(): void {
    if (this.listening) {
      this.ipc.removeListener(TAILSCALE_IPC.statusChanged, this.statusChangedListener);
      this.listening = false;
    }
    if (this.copyTimer) clearTimeout(this.copyTimer);
    this.copyTimer = null;
  }

  async refreshStatus(): Promise<void> {
    this.busy = true;
    try {
      this.applyStatus(await this.ipc.invoke(TAILSCALE_IPC.status));
    } catch {
      this.phase = 'error';
      this.setLoginUrl(null);
    } finally {
      this.busy = false;
    }
  }

  async signIn(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.signedOutByUser = false;
    this.phase = 'signing-in';
    this.copyError = '';
    this.copied = false;
    this.setLoginUrl(null);
    try {
      const enabledStatus = await this.ipc.invoke(TAILSCALE_IPC.setEnabled, true);
      this.applyStatus(enabledStatus);
      const login = await this.ipc.invoke(TAILSCALE_IPC.login);
      const loginUrl = login.authUrl ?? this.status?.authUrl ?? enabledStatus.authUrl;
      if (this.status?.loggedIn || enabledStatus.loggedIn) {
        this.phase = 'connected';
        this.setLoginUrl(null);
      } else if (loginUrl) {
        this.phase = 'signing-in';
        this.setLoginUrl(loginUrl);
        try { this.openExternal(loginUrl) } catch { /* Copy link remains available if the browser cannot open. */ }
      }
    } catch {
      this.phase = 'error';
      this.setLoginUrl(null);
    } finally {
      this.busy = false;
    }
  }

  async signOut(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.signedOutByUser = true;
    this.copyError = '';
    this.setLoginUrl(null);
    try {
      await this.ipc.invoke(TAILSCALE_IPC.logout);
      this.phase = 'off';
    } catch {
      this.phase = 'error';
    } finally {
      this.busy = false;
    }
  }

  async copyLoginLink(): Promise<void> {
    if (!this.loginUrl) return;
    this.copyError = '';
    try {
      await this.writeClipboard(this.loginUrl);
      this.copied = true;
      if (this.copyTimer) clearTimeout(this.copyTimer);
      this.copyTimer = setTimeout(() => {
        this.copied = false;
        this.copyTimer = null;
      }, 1400);
    } catch {
      this.copyError = 'Could not copy the link.';
    }
  }

  private applyStatus(status: TailnetStatus): void {
    this.status = status;
    if (status.loggedIn) {
      this.phase = 'connected';
      this.setLoginUrl(null);
      return;
    }
    if (!status.enabled || status.mode === 'off') {
      this.phase = this.signedOutByUser ? 'off' : 'signed-out';
      this.setLoginUrl(null);
      return;
    }
    if (status.backendState === 'Stopped') {
      this.phase = 'error';
      this.setLoginUrl(null);
      return;
    }
    if (status.authUrl) {
      this.phase = 'signing-in';
      this.setLoginUrl(status.authUrl);
      return;
    }
    if (this.phase !== 'signing-in') this.phase = 'signed-out';
  }

  private setLoginUrl(url: string | null): void {
    const nextUrl = url?.trim() || null;
    if (this.loginUrl === nextUrl) return;
    this.loginUrl = nextUrl;
    this.loginQrSvg = null;
    if (!nextUrl) return;
    try { this.loginQrSvg = this.qrEncoder.toSvg(nextUrl) } catch { this.loginQrSvg = null; }
  }
}
