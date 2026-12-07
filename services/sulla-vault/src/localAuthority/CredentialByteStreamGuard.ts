// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BrokerCredentialFields } from './BrokerCredentialFields.js';
import { LocalVaultError } from './LocalVaultError.js';

/** A chunk-by-chunk response inspector: returns the bytes that are safe to forward, or throws. */
export interface CredentialResponseChunkGuard {
  push(chunk: Buffer): Buffer[];
  finish(): Buffer[];
}

/**
 * Scans opaque binary responses (git smart-HTTP packs) for raw credential echoes without decoding
 * them. Bytes are forwarded unchanged except for an overlap tail of (longest variant - 1) bytes, which
 * is held back so a credential split across chunk boundaries is still caught before any of it leaves.
 */
export class CredentialByteStreamGuard implements CredentialResponseChunkGuard {
  private readonly variants: readonly Buffer[];
  private readonly overlap: number;
  private pending: Buffer = Buffer.alloc(0);
  private inspectedBytes = 0;

  constructor(secrets: readonly string[], private readonly maxBytes: number) {
    this.variants = BrokerCredentialFields.responseCredentialVariants(secrets).map(variant => Buffer.from(variant, 'utf8'));
    this.overlap = Math.max(0, ...this.variants.map(variant => variant.byteLength - 1));
  }

  push(chunk: Buffer): Buffer[] {
    this.inspectedBytes += chunk.byteLength;
    if (this.inspectedBytes > this.maxBytes) {
      this.pending = Buffer.alloc(0);
      throw new LocalVaultError('response_too_large', 502, 'Broker stream exceeded the size limit');
    }
    const combined = this.pending.byteLength ? Buffer.concat([this.pending, chunk]) : chunk;
    this.assertNoEcho(combined);
    const safeLength = Math.max(0, combined.byteLength - this.overlap);
    // Copy the tail so a large upstream chunk is not retained just for its last few bytes.
    this.pending = Buffer.from(combined.subarray(safeLength));
    return safeLength ? [combined.subarray(0, safeLength)] : [];
  }

  finish(): Buffer[] {
    const tail = this.pending;
    this.pending = Buffer.alloc(0);
    this.assertNoEcho(tail);
    return tail.byteLength ? [tail] : [];
  }

  private assertNoEcho(value: Buffer): void {
    if (this.variants.some(variant => value.includes(variant))) {
      this.pending = Buffer.alloc(0);
      throw new LocalVaultError('invalid_upstream_response', 502, 'Upstream response echoed a credential', 'upstream_echoed_credential', undefined, undefined, 'credential_echo');
    }
  }
}
