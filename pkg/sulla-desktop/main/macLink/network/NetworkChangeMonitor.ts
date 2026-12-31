// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { NetworkIdentity, NetworkInterfaces, NetworkInterfacesSource, NetworkIdentityProbe } from './NetworkIdentityProbe';

export type NetworkTimer = ReturnType<typeof setTimeout>;

export interface NetworkClock {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): NetworkTimer;
  clearTimeout(timer: NetworkTimer): void;
  setInterval(callback: () => void, intervalMs: number): NetworkTimer;
  clearInterval(timer: NetworkTimer): void;
}

export class SystemNetworkClock implements NetworkClock {
  now(): number { return Date.now() }
  setTimeout(callback: () => void, delayMs: number): NetworkTimer { return setTimeout(callback, delayMs) }
  clearTimeout(timer: NetworkTimer): void { clearTimeout(timer) }
  setInterval(callback: () => void, intervalMs: number): NetworkTimer { return setInterval(callback, intervalMs) }
  clearInterval(timer: NetworkTimer): void { clearInterval(timer) }
}

export interface NetworkResumeEventSource {
  on(event: 'resume', listener: () => void): unknown;
  removeListener(event: 'resume', listener: () => void): unknown;
}

export type NetworkChangeListener = (identity: NetworkIdentity | null) => void;

/** Polls inexpensive interface state and refreshes gateway identity on change, resume, or a 30-second safety interval. */
export class NetworkChangeMonitor {
  private readonly listeners = new Set<NetworkChangeListener>();
  private pollTimer: NetworkTimer | null = null;
  private started = false;
  private probing = false;
  private refreshRequested = false;
  private lastProbeAt = 0;
  private lastInterfaceSignature = '';
  private currentIdentity: NetworkIdentity | null = null;
  private hasPublished = false;
  private readonly pollIntervalMs = 2000;
  private readonly maxProbeAgeMs = 30_000;
  private readonly onResume = (): void => { void this.refresh() };

  constructor(
    private readonly probe: NetworkIdentityProbe,
    private readonly interfaces: NetworkInterfacesSource,
    private readonly clock: NetworkClock,
    private readonly resumeSource?: NetworkResumeEventSource,
  ) {}

  on(event: 'changed', listener: NetworkChangeListener): () => void {
    if (event !== 'changed') return () => undefined;
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.hasPublished = false;
    this.lastInterfaceSignature = this.interfaceSignature(this.interfaces.list());
    this.resumeSource?.on('resume', this.onResume);
    this.pollTimer = this.clock.setInterval(() => this.poll(), this.pollIntervalMs);
    await this.refresh();
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    if (this.pollTimer !== null) this.clock.clearInterval(this.pollTimer);
    this.pollTimer = null;
    this.resumeSource?.removeListener('resume', this.onResume);
    this.refreshRequested = false;
  }

  current(): NetworkIdentity | null {
    return this.currentIdentity;
  }

  private poll(): void {
    if (!this.started) return;
    const signature = this.interfaceSignature(this.interfaces.list());
    const addressesChanged = signature !== this.lastInterfaceSignature;
    this.lastInterfaceSignature = signature;
    if (addressesChanged || this.clock.now() - this.lastProbeAt >= this.maxProbeAgeMs) void this.refresh();
  }

  private async refresh(): Promise<void> {
    if (!this.started) return;
    if (this.probing) {
      this.refreshRequested = true;
      return;
    }

    this.probing = true;
    this.lastProbeAt = this.clock.now();
    try {
      const identity = await this.probe.identify();
      if (!this.started) return;
      const changed = !this.hasPublished
        || identity?.key !== this.currentIdentity?.key
        || identity?.displayName !== this.currentIdentity?.displayName;
      this.currentIdentity = identity;
      this.hasPublished = true;
      if (changed) this.publish(identity);
    } catch {
      if (!this.started) return;
      const changed = !this.hasPublished || this.currentIdentity !== null;
      this.currentIdentity = null;
      this.hasPublished = true;
      if (changed) this.publish(null);
    } finally {
      this.probing = false;
      if (this.refreshRequested && this.started) {
        this.refreshRequested = false;
        void this.refresh();
      }
    }
  }

  private publish(identity: NetworkIdentity | null): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(identity);
      } catch {
        // One consumer must not prevent other network-change consumers from closing LAN surfaces.
      }
    }
  }

  private interfaceSignature(interfaces: NetworkInterfaces): string {
    const rows = Object.keys(interfaces).sort().flatMap((name) =>
      (interfaces[name] ?? []).map((address) => [
        name,
        address.family,
        address.address,
        address.netmask ?? '',
        address.internal ? '1' : '0',
      ].join('|')),
    );
    return rows.sort().join('\n');
  }
}
