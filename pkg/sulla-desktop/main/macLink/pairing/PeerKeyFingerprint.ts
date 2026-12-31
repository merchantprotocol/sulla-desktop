// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';

/** One canonical, human-friendly fingerprint for Ed25519 device public keys. */
export class PeerKeyFingerprint {
  private static readonly BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

  compute(publicKeyBase64: string): string {
    const publicKey = Buffer.from(publicKeyBase64, 'base64');
    if (publicKey.length !== 32 || publicKey.toString('base64') !== publicKeyBase64) {
      throw new TypeError('A device public key must be canonical base64 for 32 raw Ed25519 bytes.');
    }
    const digest = crypto.createHash('sha256').update(publicKey).digest().subarray(0, 5);
    const encoded = this.encodeBase32(digest);
    return `${ encoded.slice(0, 4) }-${ encoded.slice(4, 8) }`;
  }

  private encodeBase32(bytes: Uint8Array): string {
    let accumulator = 0;
    let bitCount = 0;
    let output = '';
    for (const byte of bytes) {
      accumulator = (accumulator << 8) | byte;
      bitCount += 8;
      while (bitCount >= 5) {
        bitCount -= 5;
        output += PeerKeyFingerprint.BASE32[(accumulator >>> bitCount) & 31];
        accumulator &= (1 << bitCount) - 1;
      }
    }
    if (bitCount > 0) output += PeerKeyFingerprint.BASE32[(accumulator << (5 - bitCount)) & 31];
    return output;
  }
}
