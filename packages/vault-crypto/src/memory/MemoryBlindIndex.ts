// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { PortableBase64 } from './PortableBase64.js';

/**
 * Computes keyed keyword, tag and kind hashes for encrypted memory records.
 * Persisted hashes reveal equality of terms under one user's index key and the
 * number of distinct indexed tokens. That limited search leakage is accepted
 * instead of placing searchable words in plaintext storage.
 */
export class MemoryBlindIndex {
  private readonly encoder = new TextEncoder();
  private static readonly HASH_BYTES = 16;

  constructor(
    private readonly indexKey: CryptoKey,
    private readonly maxTokensPerRecord = 256,
    private readonly base64: PortableBase64 = new PortableBase64(),
  ) {
    if (!Number.isSafeInteger(maxTokensPerRecord) || maxTokensPerRecord < 1) {
      throw new Error('Memory token limit must be a positive integer');
    }
  }

  async tokenHashes(text: string): Promise<string[]> {
    return this.hashTokens(this.tokens(text));
  }

  async queryHashes(query: string): Promise<string[]> {
    return this.hashTokens(this.tokens(query));
  }

  async tagHashes(tags: readonly string[]): Promise<string[]> {
    if (!Array.isArray(tags)) throw new Error('Memory tags must be an array');
    const values = new Set<string>();
    for (const tag of tags) {
      if (typeof tag !== 'string') throw new Error('Memory tags must be strings');
      const normalized = this.normalize(tag).trim();
      if (normalized) values.add(`tag:${normalized}`);
      if (values.size >= this.maxTokensPerRecord) break;
    }
    return this.hashTokens([...values]);
  }

  async kindHash(kind: string): Promise<string> {
    if (typeof kind !== 'string') throw new Error('Memory kind must be a string');
    const normalized = this.normalize(kind).trim();
    if (!normalized) throw new Error('Memory kind cannot be empty');
    return this.hashToken(`kind:${normalized}`);
  }

  private tokens(text: string): string[] {
    if (typeof text !== 'string') throw new Error('Memory search text must be a string');
    const values = new Set<string>();
    for (const token of this.normalize(text).split(/[^\p{L}\p{N}]+/u)) {
      if ([...token].length < 2) continue;
      values.add(token);
      if (values.size >= this.maxTokensPerRecord) break;
    }
    return [...values];
  }

  private normalize(value: string): string {
    return value.normalize('NFKC').toLowerCase();
  }

  private async hashTokens(tokens: readonly string[]): Promise<string[]> {
    const hashes: string[] = [];
    for (const token of tokens) hashes.push(await this.hashToken(token));
    return hashes;
  }

  private async hashToken(token: string): Promise<string> {
    const digest = new Uint8Array(await globalThis.crypto.subtle.sign('HMAC', this.indexKey, this.toArrayBuffer(this.encoder.encode(token))));
    return this.base64.encodeUrl(digest.slice(0, MemoryBlindIndex.HASH_BYTES));
  }

  private toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
    return Uint8Array.from(bytes).buffer;
  }
}
