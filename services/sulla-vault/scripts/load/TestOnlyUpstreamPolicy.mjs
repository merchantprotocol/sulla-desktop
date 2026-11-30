// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { lookup } from 'node:dns/promises';

/** Shared test-only egress policy; both source tests and the mounted image launcher use this exact policy. */
export class TestOnlyUpstreamPolicy {
  constructor(allowedOrigin, LocalVaultError, resolveLocalhost = () => lookup('localhost', { all: true, family: 4, verbatim: true })) {
    let parsed;
    try { parsed = new URL(allowedOrigin); } catch { throw new Error('Test upstream must be the harness-generated HTTPS endpoint'); }
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'api.openai.com' || !parsed.port || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
      throw new Error('Test upstream must be the harness-generated HTTPS endpoint');
    }
    this.allowedOrigin = parsed.origin;
    this.allowedHostname = parsed.hostname;
    this.LocalVaultError = LocalVaultError;
    this.resolveLocalhost = resolveLocalhost;
  }

  async validateTarget(raw, timeline) {
    let target;
    try { target = new URL(raw); } catch {
      throw new this.LocalVaultError('invalid_destination', 400, 'Destination URL is invalid');
    }
    if (target.origin !== this.allowedOrigin || target.protocol !== 'https:' || target.username || target.password || target.hash || target.hostname !== this.allowedHostname) {
      throw new this.LocalVaultError('destination_denied', 403, 'Test vault may reach only its generated synthetic upstream');
    }
    // Resolve only the OS localhost entry (never api.openai.com or another public hostname).
    const resolve = async() => {
      const addresses = await this.resolveLocalhost();
      const loopback = addresses.find(address => address.address === '127.0.0.1' && address.family === 4);
      if (!loopback) throw new this.LocalVaultError('destination_denied', 403, 'Test resolver did not return IPv4 loopback');
      return [{ address: loopback.address, family: 4 }];
    };
    const pinnedAddresses = timeline ? await timeline.measureAsync('dnsMs', resolve) : await resolve();
    return Object.assign(target, {
      pinnedAddress: '127.0.0.1',
      pinnedFamily: 4,
      pinnedAddresses,
    });
  }

  async resolvePinnedAddresses(hostname) {
    if (hostname !== this.allowedHostname) {
      throw new this.LocalVaultError('destination_denied', 403, 'Test vault may resolve only its generated synthetic upstream');
    }
    return [{ address: '127.0.0.1', family: 4 }];
  }
}
