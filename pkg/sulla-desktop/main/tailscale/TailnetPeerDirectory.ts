// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { TailnetPeer } from '@pkg/shared/tailscale';
import type { TailscaleNodeResponse, TailscaleStatusResponse } from './TailscaleLocalClient';

/** Projects Tailscale's Peer map into the stable Sulla contract without exposing keys or raw status. */
export class TailnetPeerDirectory {
  peers(status: TailscaleStatusResponse): TailnetPeer[] {
    const peers: TailnetPeer[] = [];
    for (const [key, node] of Object.entries(status.Peer ?? {})) {
      peers.push({
        nodeId: this.string(node.ID) || key,
        hostName: this.string(node.HostName),
        dnsName: this.dnsName(node.DNSName),
        ips: this.strings(node.TailscaleIPs),
        os: this.string(node.OS),
        online: node.Online === true,
        lastSeen: this.string(node.LastSeen) || null,
        userLogin: this.userLogin(status, node),
        ownerStatus: this.ownerStatus(status, node),
      });
    }
    return peers.sort((left, right) => left.hostName.localeCompare(right.hostName) || left.nodeId.localeCompare(right.nodeId));
  }

  self(status: TailscaleStatusResponse): TailnetPeer | null {
    const node = status.Self;
    if (!node) return null;
    return {
      nodeId: this.string(node.ID),
      hostName: this.string(node.HostName),
      dnsName: this.dnsName(node.DNSName),
      ips: this.strings(node.TailscaleIPs),
      os: this.string(node.OS),
      online: node.Online === true,
      lastSeen: this.string(node.LastSeen) || null,
      userLogin: this.userLogin(status, node),
      ownerStatus: this.ownerStatus(status, node),
    };
  }

  private userLogin(status: TailscaleStatusResponse, node: TailscaleNodeResponse): string | null {
    const userId = this.string(node.UserID);
    const loginName = userId ? status.Users?.[userId]?.LoginName : null;
    return this.string(loginName) || null;
  }

  private ownerStatus(status: TailscaleStatusResponse, node: TailscaleNodeResponse): 'confirmed' | 'tagged' | 'unavailable' {
    if (Array.isArray(node.Tags) && node.Tags.some(tag => typeof tag === 'string' && tag.startsWith('tag:'))) return 'tagged';
    if (this.userLogin(status, node)) return 'confirmed';
    return 'unavailable';
  }

  private dnsName(value: unknown): string {
    return this.string(value).replace(/\.$/, '');
  }

  private strings(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  }

  private string(value: unknown): string {
    return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  }
}
