// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { PortableBase64 } from './PortableBase64.js';
import { WebCryptoMemoryRandomSource, type MemoryRandomSource } from './MemoryRandomSource.js';

export interface MemoryKekProvider {
  getKek(version: number): Promise<Uint8Array>;
  currentVersion(): number;
}

export interface WrappedMemoryDataKey {
  v: 2;
  kv: number;
  w: string;
}

/** Owns DEK generation, KEK wrapping/rotation and versioned HKDF sub-key derivation. */
export class MemoryKeyring {
  private readonly encoder = new TextEncoder();
  private static readonly KEY_BYTES = 32;
  private static readonly NONCE_BYTES = 12;
  private static readonly TAG_BYTES = 16;

  constructor(
    private readonly kekProvider: MemoryKekProvider,
    private readonly randomSource: MemoryRandomSource = new WebCryptoMemoryRandomSource(),
    private readonly base64: PortableBase64 = new PortableBase64(),
  ) {}

  /** Generates independent 256-bit data-key material; no identifier is an input. */
  generateDataKey(): Uint8Array {
    const key = new Uint8Array(MemoryKeyring.KEY_BYTES);
    this.randomSource.fill(key);
    return key;
  }

  async wrapDataKey(userId: string, dataKey: Uint8Array): Promise<WrappedMemoryDataKey> {
    this.assertUserId(userId);
    this.assertKey(dataKey, 'Memory data key');
    const version = this.kekProvider.currentVersion();
    this.assertVersion(version, 'KEK version');
    const nonce = new Uint8Array(MemoryKeyring.NONCE_BYTES);
    this.randomSource.fill(nonce);
    const kek = await this.importKek(version, 'encrypt');
    const ciphertext = new Uint8Array(await globalThis.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: this.toArrayBuffer(nonce), additionalData: this.toArrayBuffer(this.encoder.encode(`SVmemkek002|${userId}|${version}`)), tagLength: 128 },
      kek,
      this.toArrayBuffer(dataKey),
    ));
    const wrapped = new Uint8Array(nonce.byteLength + ciphertext.byteLength);
    wrapped.set(nonce, 0);
    wrapped.set(ciphertext, nonce.byteLength);
    return { v: 2, kv: version, w: this.base64.encode(wrapped) };
  }

  async unwrapDataKey(userId: string, wrappedKey: WrappedMemoryDataKey): Promise<Uint8Array> {
    this.assertUserId(userId);
    if (!wrappedKey || wrappedKey.v !== 2) throw new Error('Unsupported wrapped memory key version');
    this.assertVersion(wrappedKey.kv, 'KEK version');
    if (typeof wrappedKey.w !== 'string' || wrappedKey.w.length !== 80) throw new Error('Invalid wrapped memory key length');
    const wrapped = this.base64.decode(wrappedKey.w);
    if (wrapped.byteLength !== MemoryKeyring.NONCE_BYTES + MemoryKeyring.KEY_BYTES + MemoryKeyring.TAG_BYTES) {
      throw new Error('Invalid wrapped memory key length');
    }
    const nonce = wrapped.slice(0, MemoryKeyring.NONCE_BYTES);
    const ciphertext = wrapped.slice(MemoryKeyring.NONCE_BYTES);
    const kek = await this.importKek(wrappedKey.kv, 'decrypt');
    const dataKey = new Uint8Array(await globalThis.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: this.toArrayBuffer(nonce), additionalData: this.toArrayBuffer(this.encoder.encode(`SVmemkek002|${userId}|${wrappedKey.kv}`)), tagLength: 128 },
      kek,
      this.toArrayBuffer(ciphertext),
    ));
    if (dataKey.byteLength !== MemoryKeyring.KEY_BYTES) {
      dataKey.fill(0);
      throw new Error('Invalid unwrapped memory data key length');
    }
    return dataKey;
  }

  /** Re-wraps a DEK under the provider's current KEK version and clears its transient copy. */
  async rotateWrappedDataKey(userId: string, wrappedKey: WrappedMemoryDataKey): Promise<WrappedMemoryDataKey> {
    const dataKey = await this.unwrapDataKey(userId, wrappedKey);
    try {
      return await this.wrapDataKey(userId, dataKey);
    } finally {
      dataKey.fill(0);
    }
  }

  deriveRecordKey(dataKey: Uint8Array): Promise<CryptoKey> {
    return this.deriveSubkey(dataKey, 'SVmem002-record', { name: 'AES-GCM' }, ['encrypt', 'decrypt']);
  }

  deriveIndexKey(dataKey: Uint8Array): Promise<CryptoKey> {
    return this.deriveSubkey(dataKey, 'SVmem002-index', { name: 'HMAC', hash: 'SHA-256' }, ['sign']);
  }

  deriveHeadKey(dataKey: Uint8Array): Promise<CryptoKey> {
    return this.deriveSubkey(dataKey, 'SVmem002-head', { name: 'HMAC', hash: 'SHA-256' }, ['sign']);
  }

  private async deriveSubkey(
    dataKey: Uint8Array,
    info: string,
    algorithm: AlgorithmIdentifier | HmacImportParams,
    usages: KeyUsage[],
  ): Promise<CryptoKey> {
    this.assertKey(dataKey, 'Memory data key');
    const source = await globalThis.crypto.subtle.importKey('raw', this.toArrayBuffer(dataKey), 'HKDF', false, ['deriveBits']);
    const raw = new Uint8Array(await globalThis.crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: new ArrayBuffer(0), info: this.toArrayBuffer(this.encoder.encode(info)) },
      source,
      256,
    ));
    try {
      return await globalThis.crypto.subtle.importKey('raw', this.toArrayBuffer(raw), algorithm, false, usages);
    } finally {
      raw.fill(0);
    }
  }

  private async importKek(version: number, usage: 'encrypt' | 'decrypt'): Promise<CryptoKey> {
    const provided = await this.kekProvider.getKek(version);
    this.assertKey(provided, 'Cloud KEK');
    const keyBytes = Uint8Array.from(provided);
    try {
      return await globalThis.crypto.subtle.importKey('raw', this.toArrayBuffer(keyBytes), { name: 'AES-GCM' }, false, [usage]);
    } finally {
      keyBytes.fill(0);
    }
  }

  private toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
    return Uint8Array.from(bytes).buffer;
  }

  private assertKey(key: Uint8Array, name: string): void {
    if (!(key instanceof Uint8Array) || key.byteLength !== MemoryKeyring.KEY_BYTES) {
      throw new Error(`${name} must be 32 bytes`);
    }
  }

  private assertUserId(userId: string): void {
    if (typeof userId !== 'string' || userId.length === 0) throw new Error('Memory user id is required');
  }

  private assertVersion(version: number, name: string): void {
    if (!Number.isSafeInteger(version) || version < 1) throw new Error(`${name} must be a positive integer`);
  }
}
