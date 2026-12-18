// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Strict trust-boundary policy governing when a local Desktop container tool
 * session header may traverse the local relay hop.
 *
 * Only plaintext local relay URLs on the VM bridge or loopback without embedded
 * credentials are allowed, and only the `twilio` category may carry a local
 * tool session (never `clerk`, which is non-relayable).
 */
export class LocalRelayTargetPolicy {
  private readonly localHostnames: ReadonlySet<string> = new Set([
    'sulla_relay',
    '127.0.0.1',
    'localhost',
    '::1',
    '[::1]',
  ]);

  private readonly maxToolSessionLength = 512;

  isLocalRelayUrl(url: string): boolean {
    if (typeof url !== 'string' || !url) return false;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:') return false;
      if (parsed.username || parsed.password) return false;
      return this.localHostnames.has(parsed.hostname.toLowerCase());
    } catch {
      return false;
    }
  }

  isLocalToolSessionCategory(category: string): boolean {
    return category === 'twilio';
  }

  normalizeToolSession(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    if (value.length === 0 || value.length > this.maxToolSessionLength) return undefined;
    if (value.trim() !== value) return undefined;
    if (/[\s\x00-\x1f\x7f]/.test(value)) return undefined;
    return value;
  }
}
