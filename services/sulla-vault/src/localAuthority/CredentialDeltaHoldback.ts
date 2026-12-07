// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Keeps only a credential-prefix suffix per content block until it is safe to release. */
export class CredentialDeltaHoldback {
  private readonly failureTables: readonly Int32Array[];
  private readonly pending = new Map<number, string>();

  constructor(private readonly variants: readonly string[]) {
    this.failureTables = variants.map(variant => CredentialDeltaHoldback.failureTable(variant));
  }

  push(index: number, value: string): string {
    const combined = `${ this.pending.get(index) ?? '' }${ value }`;
    this.pending.delete(index);
    const output: string[] = [];
    let cursor = 0;
    while (cursor < combined.length) {
      let matchIndex = -1;
      let match = '';
      for (const variant of this.variants) {
        const found = combined.indexOf(variant, cursor);
        if (found >= 0 && (matchIndex < 0 || found < matchIndex || (found === matchIndex && variant.length > match.length))) {
          matchIndex = found;
          match = variant;
        }
      }
      if (matchIndex < 0) break;
      output.push(combined.slice(cursor, matchIndex), '[REDACTED]');
      cursor = matchIndex + match.length;
    }
    const unmatched = combined.slice(cursor);
    const overlap = this.suffixPrefixOverlap(unmatched);
    output.push(unmatched.slice(0, unmatched.length - overlap));
    const pending = unmatched.slice(unmatched.length - overlap);
    if (pending) this.pending.set(index, pending);
    return output.join('');
  }

  flush(index?: number): Array<{ index: number; text: string }> {
    const entries = index === undefined ? [...this.pending.entries()] : [[index, this.pending.get(index) ?? ''] as [number, string]];
    if (index === undefined) this.pending.clear();
    else this.pending.delete(index);
    return entries.filter(([, text]) => text).map(([blockIndex, text]) => ({ index: blockIndex, text }));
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
