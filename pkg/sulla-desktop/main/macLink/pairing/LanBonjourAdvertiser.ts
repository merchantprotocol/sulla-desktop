// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import os from 'node:os';

import type { LanBonjourProcess, LanBonjourRuntime } from './LanBonjourRuntime';

export interface LanBonjourDeviceIdentity { deviceId(): string | Promise<string> }

export interface LanBonjourReconnectSignals { onReconnect(listener: () => void): () => void }

export interface LanBonjourPowerMonitor {
  on(event: 'suspend' | 'resume', listener: () => void): void;
  removeListener(event: 'suspend' | 'resume', listener: () => void): void;
}

/** Advertises only on indexed Ethernet/Wi-Fi LAN interfaces via macOS mDNSResponder. */
export class LanBonjourAdvertiser {
  private readonly processes = new Set<LanBonjourProcess>();
  private enabledForLan = false;
  private linkRunning = false;
  private listenerPort: number | undefined;
  private suspended = false;
  private revision = 0;
  private reconnectUnsubscribe?: () => void;
  private networkUnsubscribe?: () => void;
  private readonly onSuspend = (): void => {
    this.suspended = true;
    this.revision++;
    this.stopProcesses();
  };
  private readonly onResume = (): void => {
    this.suspended = false;
    void this.announce();
  };

  constructor(
    private readonly identity: LanBonjourDeviceIdentity,
    private readonly publicKey: () => Promise<string>,
    private readonly runtime: LanBonjourRuntime,
    private readonly powerMonitor?: LanBonjourPowerMonitor,
    private readonly hostName: () => string = os.hostname,
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly logger: Pick<Console, 'warn'> = console,
  ) {
    this.powerMonitor?.on('suspend', this.onSuspend);
    this.powerMonitor?.on('resume', this.onResume);
  }

  setLanEnabled(enabled: boolean, listenerPort?: number): void {
    const nextPort = enabled ? listenerPort : undefined;
    if (this.enabledForLan === enabled && this.listenerPort === nextPort) return;
    this.enabledForLan = enabled;
    this.listenerPort = nextPort;
    this.updateNetworkWatch();
    void this.announce();
  }

  setLinkRunning(running: boolean): void {
    if (this.linkRunning === running) return;
    this.linkRunning = running;
    this.updateNetworkWatch();
    void this.announce();
  }

  setReconnectSignals(signals?: LanBonjourReconnectSignals): void {
    this.reconnectUnsubscribe?.();
    this.reconnectUnsubscribe = signals?.onReconnect(() => { void this.announce() });
  }

  shutdown(): void {
    this.enabledForLan = false;
    this.linkRunning = false;
    this.listenerPort = undefined;
    this.revision++;
    this.stopProcesses();
    this.setReconnectSignals(undefined);
    this.networkUnsubscribe?.();
    this.networkUnsubscribe = undefined;
    this.powerMonitor?.removeListener('suspend', this.onSuspend);
    this.powerMonitor?.removeListener('resume', this.onResume);
  }

  private async announce(): Promise<void> {
    const revision = ++this.revision;
    this.stopProcesses();
    const port = this.listenerPort;
    if (this.platform !== 'darwin' || !this.enabledForLan || !this.linkRunning || this.suspended || !port) return;
    try {
      const [interfaces, deviceId, publicKey] = await Promise.all([
        this.runtime.interfaces(),
        this.identity.deviceId(),
        this.publicKey(),
      ]);
      if (revision !== this.revision || !this.enabledForLan || !this.linkRunning || this.suspended) return;
      const name = this.hostName().trim().replace(/\.local$/i, '') || 'Sulla device';
      const fingerprint = this.shortFingerprint(publicKey);
      for (const networkInterface of interfaces) {
        const process = this.runtime.start([
          '-i', String(networkInterface.index),
          '-R', name, '_sulla-link._tcp', 'local', String(port),
          'v=1', `id=${deviceId}`, `fp=${fingerprint}`,
        ], () => undefined, error => this.logger.warn('[LanBonjourAdvertiser] dns-sd failed on a LAN interface:', error.message));
        this.processes.add(process);
      }
    } catch (error) {
      this.logger.warn('[LanBonjourAdvertiser] Could not refresh LAN advertisements:', error instanceof Error ? error.message : 'unknown error');
    }
  }

  private shortFingerprint(publicKey: string): string {
    const bytes = crypto.createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest().subarray(0, 5);
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let buffer = 0;
    let bits = 0;
    let encoded = '';
    for (const byte of bytes) {
      buffer = (buffer << 8) | byte;
      bits += 8;
      while (bits >= 5) {
        bits -= 5;
        encoded += alphabet[(buffer >>> bits) & 31];
      }
      buffer &= (1 << bits) - 1;
    }
    return `${encoded.slice(0, 4)}-${encoded.slice(4, 8)}`;
  }

  private stopProcesses(): void {
    for (const process of this.processes) process.stop();
    this.processes.clear();
  }

  private updateNetworkWatch(): void {
    const shouldWatch = this.platform === 'darwin' && this.enabledForLan && this.linkRunning;
    if (shouldWatch && !this.networkUnsubscribe) this.networkUnsubscribe = this.runtime.watchInterfaces(() => { void this.announce() });
    else if (!shouldWatch && this.networkUnsubscribe) {
      this.networkUnsubscribe();
      this.networkUnsubscribe = undefined;
    }
  }
}
