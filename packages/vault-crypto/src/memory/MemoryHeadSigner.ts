// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { PortableBase64 } from './PortableBase64.js';

export interface MemoryHeadEntry {
  id: string;
  generation: number;
  deleted: boolean;
}

/** Hashes sorted record state and signs v1-shaped head tuples with the v2 head key. */
export class MemoryHeadSigner {
  private readonly encoder = new TextEncoder();

  constructor(private readonly base64: PortableBase64 = new PortableBase64()) {}

  async stateHash(entries: readonly MemoryHeadEntry[]): Promise<string> {
    const seenIds = new Set<string>();
    const ordered = [...entries].map((entry) => {
      if (!entry || typeof entry.id !== 'string' || entry.id.length === 0 ||
          !Number.isSafeInteger(entry.generation) || entry.generation < 1 || typeof entry.deleted !== 'boolean') {
        throw new Error('Invalid memory head state entry');
      }
      if (seenIds.has(entry.id)) throw new Error('Duplicate memory head record id');
      seenIds.add(entry.id);
      return entry;
    }).sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
    const state = ordered.map((entry) => [entry.id, entry.generation, entry.deleted]);
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', this.toArrayBuffer(this.encoder.encode(JSON.stringify(state)))));
    return [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  async sign(seq: number, stateHash: string, deviceId: string, headKey: CryptoKey): Promise<string> {
    this.assertHead(seq, stateHash, deviceId);
    const message = this.encoder.encode(JSON.stringify([seq, stateHash, deviceId]));
    const signature = new Uint8Array(await globalThis.crypto.subtle.sign('HMAC', headKey, this.toArrayBuffer(message)));
    return this.base64.encode(signature);
  }

  async verify(seq: number, stateHash: string, deviceId: string, mac: string, headKey: CryptoKey): Promise<boolean> {
    try {
      this.assertHead(seq, stateHash, deviceId);
      const expected = this.base64.decode(mac);
      const actual = new Uint8Array(await globalThis.crypto.subtle.sign(
        'HMAC',
        headKey,
        this.toArrayBuffer(this.encoder.encode(JSON.stringify([seq, stateHash, deviceId]))),
      ));
      let difference = expected.byteLength ^ actual.byteLength;
      for (let index = 0; index < actual.byteLength; index += 1) {
        difference |= (expected[index] ?? 0) ^ (actual[index] ?? 0);
      }
      return difference === 0;
    } catch {
      return false;
    }
  }

  private assertHead(seq: number, stateHash: string, deviceId: string): void {
    if (!Number.isSafeInteger(seq) || seq < 0) throw new Error('Memory head sequence must be a non-negative integer');
    if (typeof stateHash !== 'string' || !/^[0-9a-f]{64}$/.test(stateHash)) throw new Error('Invalid memory state hash');
    if (typeof deviceId !== 'string' || deviceId.length === 0) throw new Error('Memory head device id is required');
  }

  private toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
    return Uint8Array.from(bytes).buffer;
  }
}
