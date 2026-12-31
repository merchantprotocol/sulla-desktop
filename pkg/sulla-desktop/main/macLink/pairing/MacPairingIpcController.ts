// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BrowserWindow, ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron';

import { MacLinkRegistry } from '../MacLinkRegistry';
import type { PeerDirectory } from '../PeerDirectory';
import type { MacPairingService } from './MacPairingService';
import type { MacAccessEvent, MacAccessService } from './MacAccessService';

/** Secure renderer IPC for tailnet discovery, pairing, peer management and status pushes. */
export class MacPairingIpcController {
  private readonly windows = new Set<WebContents>();
  private linked: ReturnType<typeof MacLinkRegistry.instance> | null = null;
  private unsubscribeLink: (() => void) | null = null;
  private registered = false;

  constructor(
    private readonly directory: PeerDirectory,
    private readonly pairing: MacPairingService,
    private readonly access?: MacAccessService,
  ) {}

  register(): void {
    if (this.registered) return;
    this.registered = true;
    this.directory.onChange(() => this.broadcastChanged());
    this.access?.on(event => this.broadcastAccessEvent(event));
    this.monitorLink();

    ipcMain.handle('mac-link:discover', async(event) => {
      this.requireTrusted(event);
      const status = await this.pairing.discover();
      return {
        tailscale: status.tailscale,
        ...(status.selfLogin ? { selfLogin: status.selfLogin } : {}),
        macs: status.macs.map(mac => ({ name: mac.name, dnsName: mac.dnsName, online: mac.online, paired: mac.paired, ...(mac.deviceId ? { deviceId: mac.deviceId } : {}) })),
      };
    });
    ipcMain.handle('mac-link:pair-code-start', async(event) => {
      this.requireTrusted(event);
      return this.pairing.startCode();
    });
    ipcMain.handle('mac-link:pair-code-cancel', async(event) => {
      this.requireTrusted(event);
      await this.pairing.cancelCode();
    });
    ipcMain.handle('mac-link:pair-join', async(event, input: unknown) => {
      this.requireTrusted(event);
      if (!input || typeof input !== 'object') return { ok: false, reason: 'error', message: 'Select a device and enter its pairing code.' };
      const value = input as Record<string, unknown>;
      if (typeof value.address !== 'string' || typeof value.code !== 'string') {
        return { ok: false, reason: 'error', message: 'Select a device and enter its pairing code.' };
      }
      return this.pairing.join(value.address, value.code);
    });
    ipcMain.handle('mac-link:peers', (event) => {
      this.requireTrusted(event);
      this.monitorLink();
      return this.pairing.peers();
    });
    ipcMain.handle('mac-link:pending-list', (event) => {
      this.requireTrusted(event);
      return this.access?.pendingPeers() ?? [];
    });
    ipcMain.handle('mac-link:pending-accept', async(event, input: unknown) => {
      this.requireTrusted(event);
      const deviceId = input && typeof input === 'object' ? (input as Record<string, unknown>).deviceId : undefined;
      return typeof deviceId === 'string' && this.access ? this.access.accept(deviceId) : { ok: false };
    });
    ipcMain.handle('mac-link:pending-reject', async(event, input: unknown) => {
      this.requireTrusted(event);
      const deviceId = input && typeof input === 'object' ? (input as Record<string, unknown>).deviceId : undefined;
      return typeof deviceId === 'string' && this.access ? this.access.reject(deviceId) : { ok: false };
    });
    ipcMain.handle('mac-link:own-fingerprint', (event) => {
      this.requireTrusted(event);
      return this.access?.ownFingerprint() ?? null;
    });
    ipcMain.handle('mac-link:access-request', async(event, input: unknown) => {
      this.requireTrusted(event);
      const value = input && typeof input === 'object' ? input as Record<string, unknown> : {};
      return this.access && typeof value.address === 'string'
        ? this.access.requestAccess(value.address, typeof value.displayName === 'string' ? value.displayName : undefined)
        : { ok: false, message: 'Select a device on the local network.' };
    });
    ipcMain.handle('mac-link:revoke', async(event, input: unknown) => {
      this.requireTrusted(event);
      const deviceId = input && typeof input === 'object' ? (input as Record<string, unknown>).deviceId : undefined;
      return typeof deviceId === 'string' ? this.pairing.revoke(deviceId) : { ok: false };
    });
    ipcMain.handle('mac-link:rename', async(event, input: unknown) => {
      this.requireTrusted(event);
      const value = input && typeof input === 'object' ? input as Record<string, unknown> : {};
      return typeof value.deviceId === 'string' && typeof value.name === 'string'
        ? this.pairing.rename(value.deviceId, value.name) : { ok: false };
    });
  }

  private requireTrusted(event: IpcMainInvokeEvent): void {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window || event.senderFrame !== event.sender.mainFrame || !/^(file:|app:)/.test(event.senderFrame?.url ?? '')) {
      throw new Error('Untrusted device pairing IPC sender.');
    }
    if (this.windows.has(event.sender)) return;
    this.windows.add(event.sender);
    const sender = event.sender;
    sender.once('destroyed', () => this.windows.delete(sender));
  }

  private monitorLink(): void {
    const current = MacLinkRegistry.instance();
    if (current === this.linked) return;
    this.unsubscribeLink?.();
    this.linked = current;
    this.unsubscribeLink = current.on(event => {
      if (event.type === 'peer-updated' || event.type === 'route-changed' || event.type === 'peer-revoked' || event.type === 'peer-added') {
        this.broadcastChanged();
      }
    });
  }

  private broadcastChanged(): void {
    this.monitorLink();
    const peers = this.pairing.peers();
    for (const window of [...this.windows]) {
      if (window.isDestroyed() || !/^(file:|app:)/.test(window.getURL())) {
        this.windows.delete(window);
        continue;
      }
      window.send('mac-link:changed', peers);
    }
  }

  private broadcastAccessEvent(event: MacAccessEvent): void {
    const channel = event.type === 'pending-added'
      ? 'mac-link:pending-added'
      : event.type === 'key-mismatch'
        ? 'mac-link:key-mismatch'
        : 'mac-link:access-status';
    for (const window of [...this.windows]) {
      if (window.isDestroyed() || !/^(file:|app:)/.test(window.getURL())) {
        this.windows.delete(window);
        continue;
      }
      window.send(channel, event.type === 'pending-added' ? event.peer : event);
    }
  }
}
