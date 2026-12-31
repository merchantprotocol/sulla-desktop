// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import net from 'node:net';
import { DEFAULT_MAC_LINK_LOCAL_PORT } from '../../remoteWeb/RemoteAccessAuth';
import type { PeerDirectory, PairedPeerRecord } from '../PeerDirectory';
import { MacPairingHttpClient } from './MacPairingHttpClient';
import type { TailnetPeer, TailnetProvider, TailnetProviderStatus, TailnetState } from './TailnetProvider';
import { TailnetSocketAgent } from '../link/TailnetSocketAgent';

export type TailnetDiscoveryState = TailnetState;

export interface TailnetMacSummary {
  name: string;
  dnsName: string;
  os: string;
  online: boolean;
  paired: boolean;
  addresses: string[];
  deviceId?: string;
}

export interface TailnetMacDiscoveryResult {
  tailscale: TailnetDiscoveryState;
  selfLogin?: string;
  selfDnsName?: string;
  selfAddresses: string[];
  macs: TailnetMacSummary[];
  message?: string;
}

/** Tailnet picker sourced from the active provider and filtered to live Sulla health responders. */
export class TailnetMacDiscovery {
  constructor(
    private readonly provider: TailnetProvider,
    private readonly directory: PeerDirectory,
    private readonly http: MacPairingHttpClient = new MacPairingHttpClient(),
    private readonly getMacLinkPort: () => number = () => DEFAULT_MAC_LINK_LOCAL_PORT,
  ) {}

  async discover(): Promise<TailnetMacDiscoveryResult> {
    let status: TailnetProviderStatus;
    try { status = await this.provider.status() }
    catch (error) {
      return { tailscale: 'not-running', selfAddresses: [], macs: [], message: error instanceof Error ? error.message : 'Tailscale status is unavailable.' };
    }
    if (status.state !== 'ok') return {
      tailscale: status.state,
      selfAddresses: status.selfAddresses,
      ...(status.selfLogin ? { selfLogin: status.selfLogin } : {}),
      ...(status.selfDnsName ? { selfDnsName: status.selfDnsName } : {}),
      ...(status.message ? { message: status.message } : {}),
      macs: [],
    };

    let peers;
    try { peers = await this.provider.peers() }
    catch (error) {
      return { tailscale: 'not-running', selfLogin: status.selfLogin, selfDnsName: status.selfDnsName, selfAddresses: status.selfAddresses, macs: [], message: error instanceof Error ? error.message : 'Tailscale peer list is unavailable.' };
    }
    const selfAddresses = new Set(status.selfAddresses.map(value => this.normalizeHost(value)));
    const pairedByAddress = this.indexPairedAddresses(this.directory.list());
    const candidates = peers.filter(peer => peer.online && this.isMac(peer.os)
      && peer.ownerStatus !== 'tagged'
      && !(status.selfLogin && peer.userLogin && peer.userLogin.trim().toLowerCase() !== status.selfLogin.trim().toLowerCase())
      && peer.isSulla !== false
      && !peer.addresses.some(address => selfAddresses.has(this.normalizeHost(address))));
    const results: Array<TailnetMacSummary | null> = await Promise.all(candidates.map(async peer => {
      if (!(await this.isSullaHealthResponder(peer, pairedByAddress))) return null;
      const tailnetAddresses = peer.addresses.filter(address => this.isTailnetIp(address));
      const matched = tailnetAddresses.map(address => pairedByAddress.get(this.normalizeHost(address))).find(Boolean);
      const name = peer.name || tailnetAddresses[0] || peer.dnsName;
      const address = tailnetAddresses[0];
      const port = address ? this.portForAddress(address, matched) : this.getMacLinkPort();
      return {
        name,
        dnsName: address ? `${this.urlHost(address)}:${port}` : peer.dnsName || name,
        os: peer.os || 'macOS',
        online: true,
        addresses: tailnetAddresses.map(host => `http://${this.urlHost(host)}:${this.portForAddress(host, matched)}`),
        paired: Boolean(matched),
        ...(matched ? { deviceId: matched.deviceId } : {}),
      } satisfies TailnetMacSummary;
    }));
    return {
      tailscale: 'ok',
      ...(status.selfLogin ? { selfLogin: status.selfLogin } : {}),
      ...(status.selfDnsName ? { selfDnsName: status.selfDnsName } : {}),
      selfAddresses: status.selfAddresses,
      macs: results.filter((peer): peer is TailnetMacSummary => peer !== null).sort((left, right) => left.name.localeCompare(right.name)),
    };
  }

  private async isSullaHealthResponder(peer: TailnetPeer, pairedByAddress: Map<string, PairedPeerRecord>): Promise<boolean> {
    for (const address of peer.addresses.filter(value => this.isTailnetIp(value))) {
      const paired = pairedByAddress.get(this.normalizeHost(address));
      const port = this.portForAddress(address, paired);
      const host = this.normalizeHost(address);
      const url = `http://${this.urlHost(host)}:${port}/api/remote/v1/mac-pair/health`;
      try {
        const agent = new TailnetSocketAgent(await this.provider.dial(host, port, { timeoutMs: 2_500 }));
        const response = await this.http.request(url, 'GET', undefined, agent, 2_500);
        if (response.status >= 200 && response.status < 300 && response.body && typeof response.body === 'object') {
          const body = response.body as Record<string, unknown>;
          if (body.ok === true && body.service === 'sulla-mac-link') return true;
        }
      } catch { /* An offline or non-Sulla peer is not a discovery result. */ }
    }
    return false;
  }

  private indexPairedAddresses(peers: PairedPeerRecord[]): Map<string, PairedPeerRecord> {
    const result = new Map<string, PairedPeerRecord>();
    for (const peer of peers) {
      for (const address of peer.addresses) {
        try { result.set(this.normalizeHost(new URL(address).hostname), peer) } catch { /* directory validation prevents this */ }
      }
    }
    return result;
  }

  private isMac(osName: string): boolean {
    const normalized = osName.trim().toLowerCase();
    return normalized === 'macos' || normalized === 'darwin' || normalized === 'mac os';
  }

  private portForAddress(address: string, paired?: PairedPeerRecord): number {
    for (const candidate of paired?.addresses ?? []) {
      try {
        const url = new URL(candidate);
        if (this.normalizeHost(url.hostname) === this.normalizeHost(address)) return Number(url.port || this.getMacLinkPort());
      } catch { /* Ignore malformed persisted addresses; the default listener port is used. */ }
    }
    return this.getMacLinkPort();
  }

  private urlHost(address: string): string {
    return net.isIP(address) === 6 ? `[${address}]` : address;
  }

  private isTailnetIp(address: string): boolean {
    const normalized = this.normalizeHost(address).replace(/^\[|\]$/g, '');
    if (normalized.startsWith('fd7a:115c:a1e0:')) return true;
    const octets = normalized.split('.').map(Number);
    return octets.length === 4 && octets.every(value => Number.isInteger(value) && value >= 0 && value <= 255)
      && octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
  }

  private normalizeHost(value: string): string { return value.trim().toLowerCase().replace(/\.$/, '') }
}
