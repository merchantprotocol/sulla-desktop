// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { MemoryBlindIndex } from './MemoryBlindIndex.js';
import { MemoryHeadSigner } from './MemoryHeadSigner.js';
import { MemoryKeyring } from './MemoryKeyring.js';
import type { MemoryRandomSource } from './MemoryRandomSource.js';
import { MemoryRecordCodec } from './MemoryRecordCodec.js';

interface Kat {
  inputs: {
    userId: string;
    kek: { version: number; bytesBase64: string };
    dataKeyBase64: string;
    wrapNonceBase64: string;
    recordNonceBase64: string;
    keyVersion: number;
    generation: number;
    record: Parameters<MemoryRecordCodec['encrypt']>[0];
    indexQuery: string;
    headEntries: Parameters<MemoryHeadSigner['stateHash']>[0];
    headSeq: number;
    deviceId: string;
  };
  expected: {
    wrappedKey: unknown;
    recordEnvelope: unknown;
    tokenHashes: string[];
    queryHashes: string[];
    tagHashes: string[];
    kindHash: string;
    stateHash: string;
    headMac: string;
  };
}

const bytes = (base64: string) => Uint8Array.from(Buffer.from(base64, 'base64'));

class FixedRandom implements MemoryRandomSource {
  constructor(private readonly values: Uint8Array[]) {}
  fill(target: Uint8Array): void {
    const next = this.values.shift();
    if (!next || next.byteLength !== target.byteLength) throw new Error('Unexpected KAT entropy request');
    target.set(next);
  }
}

const loadKat = async () => JSON.parse(await readFile(new URL('./memory-codec-v2-vectors.json', import.meta.url), 'utf8')) as Kat;

describe('memory codec v2 known-answer vectors', () => {
  // Story: Jonathon can store encrypted Cloud memory with one byte-identical codec across Workers and Desktop
  // Asked: 2026-12-23 · Source: cloud-plugin-memory ACCEPTANCE.md C8
  // Catches: any key hierarchy, AAD, envelope, blind-index, or head-signing drift that makes stored memory unreadable
  it('matches every published v2 vector and opens the resulting ciphertext', async () => {
    const kat = await loadKat();
    const keyring = new MemoryKeyring(
      {
        currentVersion: () => kat.inputs.kek.version,
        getKek: async () => bytes(kat.inputs.kek.bytesBase64),
      },
      new FixedRandom([bytes(kat.inputs.wrapNonceBase64)]),
    );
    const dataKey = bytes(kat.inputs.dataKeyBase64);

    const wrapped = await keyring.wrapDataKey(kat.inputs.userId, dataKey);
    expect(wrapped).toEqual(kat.expected.wrappedKey);
    await expect(keyring.unwrapDataKey(kat.inputs.userId, wrapped)).resolves.toEqual(dataKey);

    const recordKey = await keyring.deriveRecordKey(dataKey);
    const codec = new MemoryRecordCodec(new FixedRandom([bytes(kat.inputs.recordNonceBase64)]));
    const envelope = await codec.encrypt(kat.inputs.record, kat.inputs.userId, kat.inputs.generation, kat.inputs.keyVersion, recordKey);
    expect(envelope).toEqual(kat.expected.recordEnvelope);
    await expect(codec.decrypt(envelope, kat.inputs.userId, kat.inputs.record.id, kat.inputs.generation, kat.inputs.keyVersion, recordKey))
      .resolves.toEqual(kat.inputs.record);

    const index = new MemoryBlindIndex(await keyring.deriveIndexKey(dataKey));
    expect(await index.tokenHashes(kat.inputs.record.text)).toEqual(kat.expected.tokenHashes);
    expect(await index.queryHashes(kat.inputs.indexQuery)).toEqual(kat.expected.queryHashes);
    expect(await index.tagHashes(kat.inputs.record.tags ?? [])).toEqual(kat.expected.tagHashes);
    expect(await index.kindHash(kat.inputs.record.kind)).toBe(kat.expected.kindHash);

    const signer = new MemoryHeadSigner();
    expect(await signer.stateHash(kat.inputs.headEntries)).toBe(kat.expected.stateHash);
    const headKey = await keyring.deriveHeadKey(dataKey);
    expect(await signer.sign(kat.inputs.headSeq, kat.expected.stateHash, kat.inputs.deviceId, headKey)).toBe(kat.expected.headMac);
    await expect(signer.verify(kat.inputs.headSeq, kat.expected.stateHash, kat.inputs.deviceId, kat.expected.headMac, headKey)).resolves.toBe(true);
  });
});
