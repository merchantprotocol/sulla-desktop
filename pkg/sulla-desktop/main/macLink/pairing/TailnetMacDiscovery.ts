// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { TailscaleServeService } from '../../remoteWeb/TailscaleServeService';
import type { PeerDirectory } from '../PeerDirectory';

export type TailnetDiscoveryState = 'ok' | 'not-installed' | 'not-running' | 'logged-out';

export interface TailnetMacSummary {
  name: string;
  dnsName: string;
  os: string;
  online: boolean;
  paired: boolean;
  deviceId?: string;
}

export interface TailnetMacDiscoveryResult {
  tailscale: TailnetDiscoveryState;
  selfLogin?: string;
  /** Kept in the main process for mutual pairing; never included in the renderer discovery response. */
  selfDnsName?: string;
  macs: TailnetMacSummary[];
  message?: string;
}

/** Read-only tailnet picker backed by Tailscale's own status document. */
export class TailnetMacDiscovery {
  constructor(private readonly tailscale: TailscaleServeService, private readonly directory: PeerDirectory) {}

  async discover(): Promise<TailnetMacDiscoveryResult> {
    const result = await this.tailscale.readStatusJson();
    if (!result.installed) return { tailscale: 'not-installed', macs: [], message: 'Tailscale is not installed on this Mac.' };
    if (!result.status) return { tailscale: 'not-running', macs: [], message: result.error ?? 'Tailscale is not running.' };

    const status = result.status;
    const backendState = String(status.BackendState ?? 'Unknown');
    if (backendState === 'NeedsLogin') return { tailscale: 'logged-out', macs: [], message: 'Sign in to Tailscale before pairing.' };
    if (backendState !== 'Running') return { tailscale: 'not-running', macs: [], message: `Tailscale is ${backendState.toLowerCase()}.` };

    const self = status.Self && typeof status.Self === 'object' ? status.Self as Record<string, unknown> : {};
    const selfLogin = this.userLogin(status, self);
    if (!selfLogin) return { tailscale: 'logged-out', macs: [], message: 'Tailscale did not report a signed-in login.' };
    const selfDnsName = this.text(self.DNSName)?.replace(/\.$/, '').toLowerCase();
    const peers = status.Peer && typeof status.Peer === 'object' ? status.Peer as Record<string, unknown> : {};
    const pairedByDns = new Map(this.directory.list().map(peer => [this.normalizeDns(peer.dnsName), peer]));
    const macs = Object.values(peers).flatMap((raw): TailnetMacSummary[] => {
      if (!raw || typeof raw !== 'object') return [];
      const peer = raw as Record<string, unknown>;
      const osName = String(peer.OS ?? peer.OperatingSystem ?? '').toLowerCase();
      if (!(osName === 'macos' || osName === 'darwin' || osName === 'mac os')) return [];
      const dnsName = this.text(peer.DNSName)?.replace(/\.$/, '').toLowerCase();
      if (!dnsName || this.normalizeDns(dnsName) === this.normalizeDns(selfDnsName ?? '')) return [];
      const paired = pairedByDns.get(this.normalizeDns(dnsName));
      const hostName = this.text(peer.HostName);
      return [{
        name: hostName || dnsName.split('.')[0] || dnsName,
        dnsName,
        os: this.text(peer.OS) ?? this.text(peer.OperatingSystem) ?? 'macOS',
        online: peer.Online === true,
        paired: Boolean(paired),
        ...(paired ? { deviceId: paired.deviceId } : {}),
      }];
    }).sort((left, right) => left.name.localeCompare(right.name));

    return { tailscale: 'ok', selfLogin, ...(selfDnsName ? { selfDnsName } : {}), macs };
  }

  private userLogin(status: Record<string, any>, self: Record<string, unknown>): string | undefined {
    const userId = self.UserID;
    const users = status.User;
    if (userId === undefined || !users || typeof users !== 'object') return undefined;
    const profile = (users as Record<string, any>)[String(userId)];
    return typeof profile?.LoginName === 'string' && profile.LoginName.trim() ? profile.LoginName.trim().toLowerCase() : undefined;
  }

  private text(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  }

  private normalizeDns(value: string): string { return value.trim().toLowerCase().replace(/\.$/, '') }
}
