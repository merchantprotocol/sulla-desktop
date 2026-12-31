// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';

import type { PairedPeerRecord, PeerDirectory } from '../PeerDirectory';
import type { LanBonjourPowerMonitor, LanBonjourReconnectSignals } from './LanBonjourAdvertiser';
import type { LanBonjourInterface, LanBonjourProcess, LanBonjourRuntime } from './LanBonjourRuntime';

const SERVICE_TYPE = '_sulla-link._tcp';
const SERVICE_TTL_MS = 120_000;

export interface LanPeerAddress {
  host: string;
  port: number;
}

export interface LanDiscoveredMac {
  deviceId: string;
  name: string;
  fingerprint: string;
  addresses: string[];
  port: number;
}

export interface PeerAddressProvider {
  setLanEnabled(enabled: boolean): void;
  setLinkRunning(running: boolean): void;
  setReconnectSignals(signals?: LanBonjourReconnectSignals): void;
  addressesFor(peer: PairedPeerRecord): LanPeerAddress[];
  discoveredPeers(): LanDiscoveredMac[];
  onChange(listener: () => void): () => void;
}

export type LanBonjourPeerEvent =
  | { type: 'peer-changed'; deviceId?: string }
  | { type: 'key-mismatch'; deviceId: string; advertisedFingerprint: string; pinnedFingerprint: string };

interface ServiceState {
  key: string;
  networkInterface: LanBonjourInterface;
  name: string;
  host?: string;
  port?: number;
  version?: string;
  deviceId?: string;
  fingerprint?: string;
  addresses: Set<string>;
  resolve?: LanBonjourProcess;
  addressLookup?: LanBonjourProcess;
  expiry?: NodeJS.Timeout;
  resolveText: string;
}

/** LAN-only candidate addresses; every candidate remains subject to the signed link handshake. */
export class LanBonjourPeerProvider implements PeerAddressProvider {
  private readonly browserProcesses = new Map<number, LanBonjourProcess>();
  private readonly browserBuffers = new Map<number, string>();
  private readonly services = new Map<string, ServiceState>();
  private readonly listeners = new Set<() => void>();
  private readonly eventListeners = new Set<(event: LanBonjourPeerEvent) => void>();
  private readonly reportedMismatches = new Set<string>();
  private enabledForLan = false;
  private linkRunning = false;
  private revision = 0;
  private localDeviceIdValue = '';
  private suspended = false;
  private reconnectUnsubscribe?: () => void;
  private networkUnsubscribe?: () => void;
  private readonly onSuspend = (): void => {
    this.suspended = true;
    this.revision++;
    this.stopBrowsers();
    for (const key of [...this.services.keys()]) this.removeService(key);
  };
  private readonly onResume = (): void => {
    this.suspended = false;
    void this.refresh();
  };

  constructor(
    private readonly localDeviceId: () => string | Promise<string>,
    private readonly directory: PeerDirectory,
    private readonly runtime: LanBonjourRuntime,
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly logger: Pick<Console, 'warn'> = console,
    private readonly powerMonitor?: LanBonjourPowerMonitor,
  ) {
    this.powerMonitor?.on('suspend', this.onSuspend);
    this.powerMonitor?.on('resume', this.onResume);
  }

  setLanEnabled(enabled: boolean): void {
    if (this.enabledForLan === enabled) return;
    this.enabledForLan = enabled;
    this.updateNetworkWatch();
    void this.refresh();
  }

  setLinkRunning(running: boolean): void {
    if (this.linkRunning === running) return;
    this.linkRunning = running;
    this.updateNetworkWatch();
    void this.refresh();
  }

  setReconnectSignals(signals?: LanBonjourReconnectSignals): void {
    this.reconnectUnsubscribe?.();
    this.reconnectUnsubscribe = signals?.onReconnect(() => { void this.refresh() });
  }

  addressesFor(peer: PairedPeerRecord): LanPeerAddress[] {
    const pinnedPeer = this.directory.get(peer.deviceId);
    if (!pinnedPeer || pinnedPeer.revokedAt !== undefined || pinnedPeer.epoch !== peer.epoch || pinnedPeer.publicKey !== peer.publicKey) return [];
    const expected = this.shortFingerprint(pinnedPeer.publicKey);
    const addresses = new Map<string, LanPeerAddress>();
    for (const service of this.services.values()) {
      if (service.deviceId !== peer.deviceId || service.fingerprint !== expected || !service.port) continue;
      for (const host of service.addresses) addresses.set(`${host}:${service.port}`, { host, port: service.port });
    }
    return [...addresses.values()];
  }

  discoveredPeers(): LanDiscoveredMac[] {
    const peers = new Map<string, LanDiscoveredMac>();
    for (const service of this.services.values()) {
      if (!service.deviceId || !service.fingerprint || !service.port || !service.addresses.size) continue;
      const peer = this.directory.get(service.deviceId);
      if (!peer || peer.revokedAt !== undefined || service.fingerprint !== this.shortFingerprint(peer.publicKey)) continue;
      const current = peers.get(peer.deviceId);
      const addresses = [...new Set([...(current?.addresses ?? []), ...service.addresses])];
      peers.set(peer.deviceId, {
        deviceId: peer.deviceId,
        name: service.name,
        fingerprint: service.fingerprint,
        addresses,
        port: service.port,
      });
    }
    return [...peers.values()];
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  on(listener: (event: LanBonjourPeerEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  shutdown(): void {
    this.enabledForLan = false;
    this.linkRunning = false;
    this.revision++;
    this.stopBrowsers();
    for (const key of [...this.services.keys()]) this.removeService(key);
    this.networkUnsubscribe?.();
    this.networkUnsubscribe = undefined;
    this.powerMonitor?.removeListener('suspend', this.onSuspend);
    this.powerMonitor?.removeListener('resume', this.onResume);
    this.setReconnectSignals(undefined);
  }

  private async refresh(): Promise<void> {
    const revision = ++this.revision;
    this.stopBrowsers();
    for (const key of [...this.services.keys()]) this.removeService(key);
    if (this.platform !== 'darwin' || !this.enabledForLan || !this.linkRunning || this.suspended) return;
    try {
      const [interfaces, localDeviceId] = await Promise.all([this.runtime.interfaces(), this.localDeviceId()]);
      if (revision !== this.revision || !this.enabledForLan || !this.linkRunning || this.suspended) return;
      this.localDeviceIdValue = localDeviceId;
      for (const networkInterface of interfaces) this.startBrowser(networkInterface);
    } catch (error) {
      this.logger.warn('[LanBonjourPeerProvider] Could not start LAN discovery:', error instanceof Error ? error.message : 'unknown error');
    }
  }

  private updateNetworkWatch(): void {
    const shouldWatch = this.platform === 'darwin' && this.enabledForLan && this.linkRunning;
    if (shouldWatch && !this.networkUnsubscribe) this.networkUnsubscribe = this.runtime.watchInterfaces(() => { void this.refresh() });
    else if (!shouldWatch && this.networkUnsubscribe) {
      this.networkUnsubscribe();
      this.networkUnsubscribe = undefined;
    }
  }

  private startBrowser(networkInterface: LanBonjourInterface): void {
    const process = this.runtime.start([
      '-i', String(networkInterface.index), '-B', SERVICE_TYPE, 'local',
    ], text => this.readBrowseOutput(networkInterface, text), error => {
      this.logger.warn('[LanBonjourPeerProvider] dns-sd browser failed on a LAN interface:', error.message);
    });
    this.browserProcesses.set(networkInterface.index, process);
  }

  private readBrowseOutput(networkInterface: LanBonjourInterface, text: string): void {
    const pending = `${this.browserBuffers.get(networkInterface.index) ?? ''}${text}`;
    const lines = pending.split(/\r?\n/);
    this.browserBuffers.set(networkInterface.index, lines.pop() ?? '');
    for (const line of lines) {
      const match = line.match(/\b(Add|Rmv)\s+\d+\s+\d+\s+\S+\s+_sulla-link\._tcp\.?\s+(.+)$/i);
      if (!match) continue;
      const name = match[2].trim().replace(/\.$/, '');
      const key = `${networkInterface.index}:${name}`;
      if (match[1].toLowerCase() === 'rmv') {
        this.removeService(key);
        continue;
      }
      const existing = this.services.get(key);
      if (existing) {
        this.refreshExpiry(existing);
        continue;
      }
      const state: ServiceState = {
        key,
        networkInterface,
        name,
        addresses: new Set<string>(),
        resolveText: '',
      };
      this.services.set(key, state);
      this.refreshExpiry(state);
      state.resolve = this.runtime.start([
        '-i', String(networkInterface.index), '-L', name, SERVICE_TYPE, 'local',
      ], output => this.readResolveOutput(state, output), error => {
        this.logger.warn('[LanBonjourPeerProvider] dns-sd service resolve failed:', error.message);
      });
    }
  }

  private readResolveOutput(state: ServiceState, text: string): void {
    if (!this.services.has(state.key)) return;
    state.resolveText = `${state.resolveText}${text}`.slice(-8_192);
    const hostMatch = state.resolveText.match(/can be reached at\s+([^\s:]+):([0-9]{1,5})/i);
    if (hostMatch) {
      const host = hostMatch[1].replace(/\.$/, '').toLowerCase();
      if (!host.endsWith('.local') || !/^[a-z0-9_.-]+$/.test(host)) {
        state.host = undefined;
        state.port = undefined;
        return;
      }
      state.host = host;
      state.port = Number(hostMatch[2]);
    }
    const txtLines = state.resolveText.match(/\bTXT\s*:.*$/gim);
    const txt = txtLines?.at(-1);
    if (txt) {
      state.version = this.txtValue(txt, 'v');
      state.deviceId = this.txtValue(txt, 'id');
      state.fingerprint = this.txtValue(txt, 'fp');
    }
    if (!state.host || !state.port || state.port < 1 || state.port > 65_535 || !state.version || !state.deviceId || !state.fingerprint) return;
    if (state.version !== '1') return;
    if (state.deviceId === this.localDeviceIdValue) return;
    if (!this.hasMatchingPinnedKey(state)) return;
    if (state.addressLookup) return;
    state.addressLookup = this.runtime.start([
      '-i', String(state.networkInterface.index), '-G', 'v4v6', state.host,
    ], output => this.readAddressOutput(state, output), error => {
      this.logger.warn('[LanBonjourPeerProvider] dns-sd address lookup failed:', error.message);
    });
    this.notifyChanged(state.deviceId);
  }

  private readAddressOutput(state: ServiceState, text: string): void {
    if (!this.services.has(state.key) || !this.hasMatchingPinnedKey(state)) return;
    let changed = false;
    for (const line of text.split(/\r?\n/)) {
      const address = line.trim().split(/\s+/).at(-1)?.replace(/\.$/, '').split('%', 1)[0] ?? '';
      if (!this.runtime.isLanAddress(address) || state.addresses.has(address)) continue;
      state.addresses.add(address);
      changed = true;
    }
    if (changed) this.notifyChanged(state.deviceId);
  }

  private hasMatchingPinnedKey(state: ServiceState): boolean {
    if (!state.deviceId || !state.fingerprint) return false;
    const peer = this.directory.get(state.deviceId);
    if (!peer || peer.revokedAt !== undefined) return false;
    const pinnedFingerprint = this.shortFingerprint(peer.publicKey);
    if (state.fingerprint === pinnedFingerprint) return true;
    const mismatchKey = `${state.deviceId}:${state.fingerprint}:${pinnedFingerprint}`;
    state.addresses.clear();
    state.addressLookup?.stop();
    state.addressLookup = undefined;
    if (!this.reportedMismatches.has(mismatchKey)) {
      this.reportedMismatches.add(mismatchKey);
      this.logger.warn('[LanBonjourPeerProvider] Discovered a paired device with a different key fingerprint.', state.deviceId);
      this.emit({ type: 'key-mismatch', deviceId: state.deviceId, advertisedFingerprint: state.fingerprint, pinnedFingerprint });
      this.notifyChanged(state.deviceId);
    }
    return false;
  }

  private txtValue(txt: string, key: string): string | undefined {
    const match = txt.match(new RegExp(`(?:^|[\\s"'])${key}=([^\\s"']+)`, 'i'));
    return match?.[1];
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

  private refreshExpiry(state: ServiceState): void {
    if (state.expiry) clearTimeout(state.expiry);
    state.expiry = setTimeout(() => this.removeService(state.key), SERVICE_TTL_MS);
    state.expiry.unref?.();
  }

  private removeService(key: string): void {
    const state = this.services.get(key);
    if (!state) return;
    this.services.delete(key);
    if (state.expiry) clearTimeout(state.expiry);
    state.resolve?.stop();
    state.addressLookup?.stop();
    this.notifyChanged(state.deviceId);
  }

  private stopBrowsers(): void {
    for (const process of this.browserProcesses.values()) process.stop();
    this.browserProcesses.clear();
    this.browserBuffers.clear();
  }

  private notifyChanged(deviceId?: string): void {
    this.emit({ type: 'peer-changed', ...(deviceId ? { deviceId } : {}) });
    for (const listener of this.listeners) {
      try { listener() } catch { /* A route observer cannot interrupt discovery. */ }
    }
  }

  private emit(event: LanBonjourPeerEvent): void {
    for (const listener of this.eventListeners) {
      try { listener(event) } catch { /* Event consumers are isolated from the browser process. */ }
    }
  }
}
