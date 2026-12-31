// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { DEFAULT_REMOTE_HTTPS_PORT } from '../../remoteWeb/RemoteAccessAuth';
import type { PeerDirectory, PairedPeerRecord } from '../PeerDirectory';
import { MacPairingHttpClient } from './MacPairingHttpClient';
import type { TailnetProvider, TailnetProviderStatus, TailnetState } from './TailnetProvider';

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
    if (status.selfDnsName) selfAddresses.add(this.normalizeHost(status.selfDnsName));
    const pairedByAddress = this.indexPairedAddresses(this.directory.list());
    const candidates = peers.filter(peer => peer.online && this.isMac(peer.os)
      && !!status.selfLogin && !!peer.userLogin && peer.userLogin.trim().toLowerCase() === status.selfLogin.trim().toLowerCase()
      && peer.isSulla !== false
      && this.normalizeHost(peer.dnsName) !== this.normalizeHost(status.selfDnsName ?? '')
      && !peer.addresses.some(address => selfAddresses.has(this.normalizeHost(address))));
    const results = await Promise.all(candidates.map(async peer => {
      if (!(await this.isSullaHealthResponder(peer.dnsName))) return null;
      const matched = peer.addresses.map(address => pairedByAddress.get(this.normalizeHost(address))).find(Boolean)
        ?? pairedByAddress.get(this.normalizeHost(peer.dnsName));
      return {
        name: peer.name || peer.dnsName,
        dnsName: peer.dnsName,
        os: peer.os || 'macOS',
        online: true,
        addresses: [...new Set([peer.dnsName, ...peer.addresses])],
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

  private async isSullaHealthResponder(dnsName: string): Promise<boolean> {
    const url = `https://${dnsName}:${DEFAULT_REMOTE_HTTPS_PORT}/api/remote/v1/health`;
    try {
      const response = await this.http.request(url, 'GET', undefined, await this.provider.agentFor(url), 2_500);
      if (response.status < 200 || response.status >= 300 || !response.body || typeof response.body !== 'object') return false;
      const body = response.body as Record<string, unknown>;
      return body.ok === true && body.service === 'sulla-remote-web';
    } catch { return false }
  }

  private indexPairedAddresses(peers: PairedPeerRecord[]): Map<string, PairedPeerRecord> {
    const result = new Map<string, PairedPeerRecord>();
    for (const peer of peers) {
      result.set(this.normalizeHost(peer.dnsName), peer);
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

  private normalizeHost(value: string): string { return value.trim().toLowerCase().replace(/\.$/, '') }
}
