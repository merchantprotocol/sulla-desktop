// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { LocalVaultError } from './LocalVaultError.js';

export type CredentialDeltaKind = 'text' | 'partial_json' | 'thinking';

/** Holds complete SSE frames in wire order while any client-assembled delta ends in a credential prefix. */
export class CredentialDeltaHoldback {
  private readonly failureTables: readonly Int32Array[];
  private readonly tails = new Map<CredentialDeltaKind, string>();
  private readonly pendingFrames: Buffer[] = [];
  private pendingBytes = 0;
  private tailBytes = 0;

  constructor(
    private readonly variants: readonly string[],
    private readonly maxPendingBytes: number,
    private readonly maxPendingFrames: number,
    private readonly rejectOverflow: (checkName: string) => Error,
  ) {
    this.failureTables = variants.map(variant => CredentialDeltaHoldback.failureTable(variant));
  }

  push(frame: Buffer, delta?: { kind: CredentialDeltaKind; text: string }): Buffer[] {
    if (delta) this.inspect(delta.kind, delta.text);
    if (!this.tails.size) {
      return this.pendingFrames.length ? [...this.drain(), frame] : [frame];
    }
    this.enqueue(frame);
    return [];
  }

  /** A terminal provider error or end-of-stream means an incomplete prefix cannot continue. */
  flush(): Buffer[] {
    this.tails.clear();
    this.tailBytes = 0;
    return this.drain();
  }

  private inspect(kind: CredentialDeltaKind, text: string): void {
    const combined = `${ this.tails.get(kind) ?? '' }${ text }`;
    if (this.variants.some(variant => combined.includes(variant))) {
      throw new LocalVaultError('invalid_upstream_response', 502, 'Upstream response echoed a credential', 'upstream_echoed_credential', undefined, undefined, 'credential_echo');
    }
    const previousBytes = Buffer.byteLength(this.tails.get(kind) ?? '', 'utf8');
    const overlap = this.suffixPrefixOverlap(combined);
    const tail = overlap ? combined.slice(-overlap) : '';
    if (tail) this.tails.set(kind, tail);
    else this.tails.delete(kind);
    this.tailBytes += Buffer.byteLength(tail, 'utf8') - previousBytes;
    if (this.pendingBytes + this.tailBytes > this.maxPendingBytes) throw this.rejectOverflow('decoded_delta_pending_bytes');
  }

  private enqueue(frame: Buffer): void {
    const pendingBytes = this.pendingBytes + frame.byteLength;
    if (pendingBytes + this.tailBytes > this.maxPendingBytes) throw this.rejectOverflow('decoded_delta_pending_bytes');
    if (this.pendingFrames.length >= this.maxPendingFrames) throw this.rejectOverflow('decoded_delta_pending_frames');
    this.pendingFrames.push(frame);
    this.pendingBytes = pendingBytes;
  }

  private drain(): Buffer[] {
    const frames = this.pendingFrames.splice(0);
    this.pendingBytes = 0;
    return frames;
  }

  private suffixPrefixOverlap(value: string): number {
    let overlap = 0;
    this.variants.forEach((variant, variantIndex) => {
      if (variant.length < 2) return;
      const tail = value.slice(Math.max(0, value.length - variant.length + 1));
      const table = this.failureTables[variantIndex];
      let state = 0;
      for (let index = 0; index < tail.length; index++) {
        const unit = tail[index];
        while (state > 0 && variant[state] !== unit) state = table[state - 1];
        if (variant[state] === unit) state++;
        if (state === variant.length) state = table[state - 1];
      }
      overlap = Math.max(overlap, state);
    });
    return overlap;
  }

  private static failureTable(pattern: string): Int32Array {
    const table = new Int32Array(pattern.length);
    for (let index = 1, length = 0; index < pattern.length; index++) {
      while (length > 0 && pattern[index] !== pattern[length]) length = table[length - 1];
      if (pattern[index] === pattern[length]) length++;
      table[index] = length;
    }
    return table;
  }
}
