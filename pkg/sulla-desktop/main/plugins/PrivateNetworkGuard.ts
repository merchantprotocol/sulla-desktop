// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BlockList, isIP } from 'node:net';

/** Resolves a hostname the way the guest's session would (Electron `Session.resolveHost`). */
export interface HostResolver {
  resolveHost(host: string, options: { source: 'system'; cacheUsage: 'allowed' }): Promise<{ endpoints: { address: string }[] }>;
}

/**
 * Decides whether a hostname points at a private, loopback, link-local or
 * otherwise non-public network. Same ranges and rules as
 * InlineHtmlPreviewSessionPolicy (whose copy is private to that class); a name
 * that can't be resolved, or resolves to any blocked address, is private.
 */
export class PrivateNetworkGuard {
  private readonly blockedNetworks = new BlockList();

  constructor(private readonly resolver: HostResolver) {
    for (const [address, prefix] of [
      ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
      ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
      ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
    ] as const) this.blockedNetworks.addSubnet(address, prefix, 'ipv4');
    for (const [address, prefix] of [
      ['::', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001:db8::', 32], ['2001::', 23],
      ['2002::', 16], ['fc00::', 7], ['fec0::', 10], ['fe80::', 10], ['ff00::', 8],
    ] as const) this.blockedNetworks.addSubnet(address, prefix, 'ipv6');
  }

  async isPrivateHost(hostname: string): Promise<boolean> {
    const host = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
    if (!host || host === 'localhost' || ['.localhost', '.local', '.internal', '.lan', '.home.arpa'].some(suffix => host.endsWith(suffix))) return true;

    const ipVersion = isIP(host);
    if (ipVersion) return this.isBlockedAddress(host, ipVersion === 4 ? 'ipv4' : 'ipv6');

    try {
      const result = await this.resolver.resolveHost(host, { source: 'system', cacheUsage: 'allowed' });
      if (!result.endpoints.length) return true;

      return result.endpoints.some(endpoint => {
        const version = isIP(endpoint.address);

        return !version || this.isBlockedAddress(endpoint.address, version === 4 ? 'ipv4' : 'ipv6');
      });
    } catch {
      return true;
    }
  }

  private isBlockedAddress(address: string, version: 'ipv4' | 'ipv6'): boolean {
    try {
      if (version === 'ipv6') {
        const mapped = this.mappedIpv4Address(address);
        if (mapped) return this.blockedNetworks.check(mapped, 'ipv4');
      }

      return this.blockedNetworks.check(address, version);
    } catch {
      return true;
    }
  }

  private mappedIpv4Address(address: string): string | undefined {
    const normalized = new URL(`http://[${ address.replace(/^\[|\]$/g, '') }]/`).hostname.slice(1, -1).toLowerCase();
    if (!normalized.startsWith('::ffff:')) return undefined;
    const tail = normalized.slice('::ffff:'.length);
    if (isIP(tail) === 4) return tail;
    const groups = tail.split(':');
    if (groups.length !== 2 || groups.some(group => !/^[0-9a-f]{1,4}$/.test(group))) return undefined;
    const high = Number.parseInt(groups[0], 16);
    const low = Number.parseInt(groups[1], 16);

    return `${ high >>> 8 }.${ high & 255 }.${ low >>> 8 }.${ low & 255 }`;
  }
}
