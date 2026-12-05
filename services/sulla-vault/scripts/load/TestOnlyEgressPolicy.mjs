// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

const SYNTHETIC_LOOPBACK = Object.freeze([{ address: '127.0.0.1', family: 4 }]);
const HOST_PORT = /^([a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?):([1-9][0-9]{0,4})$/;

/** Routes only the explicitly configured synthetic HTTPS host:port to loopback. */
export class TestOnlyEgressPolicy {
  constructor(allowlistedHostPort) {
    const match = HOST_PORT.exec(String(allowlistedHostPort ?? ''));
    const port = Number(match?.[2]);
    if (!match || !match[1].includes('.') || port > 65_535 || /\.\.|\.$/.test(match[1])) {
      throw new Error('Test-only egress requires one synthetic DNS host:port');
    }
    this.host = match[1];
    this.port = port;
  }

  async resolveTarget(target, resolveDefault) {
    const url = target instanceof URL ? target : new URL(target);
    const effectivePort = Number(url.port || (url.protocol === 'https:' ? 443 : 0));
    if (url.protocol === 'https:' && url.hostname === this.host && effectivePort === this.port &&
      !url.username && !url.password && !url.hash) {
      return SYNTHETIC_LOOPBACK.map(address => ({ ...address }));
    }
    return resolveDefault(url.hostname);
  }
}
