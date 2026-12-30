// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { PortableBase64 } from './PortableBase64.js';
import { WebCryptoMemoryRandomSource, type MemoryRandomSource } from './MemoryRandomSource.js';

export interface MemoryRecord {
  format: 2;
  id: string;
  kind: string;
  text: string;
  tags?: string[];
  createdAt: string | number;
  sourceClient?: string;
}

export interface MemoryRecordEnvelope {
  v: 2;
  kv: number;
  n: string;
  c: string;
}

/** Encrypts strict v2 memory records with identity and generation bound into GCM AAD. */
export class MemoryRecordCodec {
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder('utf-8', { fatal: true });
  private static readonly NONCE_BYTES = 12;
  private static readonly TAG_BYTES = 16;

  constructor(
    private readonly randomSource: MemoryRandomSource = new WebCryptoMemoryRandomSource(),
    private readonly maxPlaintextBytes = 16 * 1024,
    private readonly base64: PortableBase64 = new PortableBase64(),
  ) {
    if (!Number.isSafeInteger(maxPlaintextBytes) || maxPlaintextBytes < 1) {
      throw new Error('Memory record maximum must be a positive integer');
    }
  }

  async encrypt(
    record: MemoryRecord,
    userId: string,
    generation: number,
    keyVersion: number,
    recordKey: CryptoKey,
  ): Promise<MemoryRecordEnvelope> {
    this.assertContext(userId, record.id, generation, keyVersion);
    const canonical = this.canonicalRecord(record);
    const plaintext = this.encoder.encode(JSON.stringify(canonical));
    if (plaintext.byteLength > this.maxPlaintextBytes) throw new Error('Memory record exceeds configured plaintext maximum');
    const nonce = new Uint8Array(MemoryRecordCodec.NONCE_BYTES);
    this.randomSource.fill(nonce);
    const ciphertext = new Uint8Array(await globalThis.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: this.toArrayBuffer(nonce), additionalData: this.toArrayBuffer(this.associatedData(userId, record.id, generation, keyVersion)), tagLength: 128 },
      recordKey,
      this.toArrayBuffer(plaintext),
    ));
    return { v: 2, kv: keyVersion, n: this.base64.encode(nonce), c: this.base64.encode(ciphertext) };
  }

  async decrypt(
    envelope: MemoryRecordEnvelope,
    userId: string,
    recordId: string,
    generation: number,
    keyVersion: number,
    recordKey: CryptoKey,
  ): Promise<MemoryRecord> {
    this.assertContext(userId, recordId, generation, keyVersion);
    if (!envelope || envelope.v !== 2) throw new Error('Unsupported memory record envelope version');
    if (envelope.kv !== keyVersion) throw new Error('Memory record key version mismatch');
    if (typeof envelope.n !== 'string' || envelope.n.length !== 16 || typeof envelope.c !== 'string' ||
        envelope.c.length > Math.ceil((this.maxPlaintextBytes + MemoryRecordCodec.TAG_BYTES) / 3) * 4) {
      throw new Error('Invalid memory record envelope length');
    }
    const nonce = this.base64.decode(envelope.n);
    const ciphertext = this.base64.decode(envelope.c);
    if (nonce.byteLength !== MemoryRecordCodec.NONCE_BYTES || ciphertext.byteLength < MemoryRecordCodec.TAG_BYTES) {
      throw new Error('Invalid memory record envelope length');
    }
    if (ciphertext.byteLength - MemoryRecordCodec.TAG_BYTES > this.maxPlaintextBytes) {
      throw new Error('Memory record exceeds configured plaintext maximum');
    }
    const plaintext = new Uint8Array(await globalThis.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: this.toArrayBuffer(nonce), additionalData: this.toArrayBuffer(this.associatedData(userId, recordId, generation, keyVersion)), tagLength: 128 },
      recordKey,
      this.toArrayBuffer(ciphertext),
    ));
    if (plaintext.byteLength > this.maxPlaintextBytes) throw new Error('Memory record exceeds configured plaintext maximum');
    const record = this.parseRecord(this.decoder.decode(plaintext));
    if (record.id !== recordId) throw new Error('Memory record id mismatch');
    return record;
  }

  private associatedData(userId: string, recordId: string, generation: number, keyVersion: number): Uint8Array {
    return this.encoder.encode(JSON.stringify(['SVmem002', userId, recordId, generation, keyVersion]));
  }

  private canonicalRecord(record: MemoryRecord): MemoryRecord {
    if (!record || record.format !== 2 || typeof record.id !== 'string' || record.id.length === 0 ||
        typeof record.kind !== 'string' || record.kind.length === 0 || typeof record.text !== 'string' ||
        !(typeof record.createdAt === 'string' || (typeof record.createdAt === 'number' && Number.isFinite(record.createdAt)))) {
      throw new Error('Invalid memory record');
    }
    const allowedFields = new Set(['format', 'id', 'kind', 'text', 'tags', 'createdAt', 'sourceClient']);
    if (Object.keys(record).some((field) => !allowedFields.has(field))) throw new Error('Unsupported memory record field');
    if (record.tags !== undefined && (!Array.isArray(record.tags) || record.tags.some((tag) => typeof tag !== 'string'))) {
      throw new Error('Memory record tags must be strings');
    }
    if (record.sourceClient !== undefined && typeof record.sourceClient !== 'string') {
      throw new Error('Memory record source client must be a string');
    }
    const canonical = {
      format: 2,
      id: record.id,
      kind: record.kind,
      text: record.text,
    } as MemoryRecord;
    if (record.tags !== undefined) canonical.tags = [...record.tags];
    canonical.createdAt = record.createdAt;
    if (record.sourceClient !== undefined) canonical.sourceClient = record.sourceClient;
    return canonical;
  }

  private parseRecord(value: string): MemoryRecord {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new Error('Invalid memory record JSON');
    }
    return this.canonicalRecord(parsed as MemoryRecord);
  }

  private assertContext(userId: string, recordId: string, generation: number, keyVersion: number): void {
    if (typeof userId !== 'string' || userId.length === 0 || typeof recordId !== 'string' || recordId.length === 0) {
      throw new Error('Memory record requires user and record ids');
    }
    if (!Number.isSafeInteger(generation) || generation < 1) throw new Error('Memory record generation must be a positive integer');
    if (!Number.isSafeInteger(keyVersion) || keyVersion < 1) throw new Error('Memory record key version must be a positive integer');
  }

  private toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
    return Uint8Array.from(bytes).buffer;
  }
}
