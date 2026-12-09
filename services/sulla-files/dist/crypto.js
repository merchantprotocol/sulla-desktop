// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import * as zlib from 'node:zlib';
import sodium from 'libsodium-wrappers-sumo';
/**
 * Chunk and envelope cryptography for Files: XChaCha20-Poly1305 envelopes, zstd-compressed
 * chunk envelopes, keyed chunk ids, and the stored-size bound the read path enforces.
 * Every stored chunk depends on this exact byte format; never change it.
 */
export class ChunkCrypto {
    aead;
    nonces;
    static ZSTD_BLOCK_BYTES = 128 * 1024;
    static AEAD_TAG_BYTES = 16;
    static XCHACHA_NONCE_BYTES = 24;
    static EMPTY_ENVELOPE_BYTES = Buffer.byteLength(JSON.stringify({ version: 1, algorithm: 'xchacha20-poly1305', nonce: '', ciphertext: '' }));
    constructor(aead = sodium, nonces = randomBytes) {
        this.aead = aead;
        this.nonces = nonces;
    }
    /** ZSTD_COMPRESSBOUND plus the fixed AEAD and serialized envelope expansion. */
    maxEncryptedChunkBytes(plainBytes) {
        if (!Number.isSafeInteger(plainBytes) || plainBytes < 0)
            throw new Error('Invalid plaintext bound');
        const block = ChunkCrypto.ZSTD_BLOCK_BYTES;
        const compressed = plainBytes + Math.floor(plainBytes / 256) + (plainBytes < block ? Math.floor((block - plainBytes) / 2048) : 0);
        return ChunkCrypto.EMPTY_ENVELOPE_BYTES + this.b64Length(ChunkCrypto.XCHACHA_NONCE_BYTES) + this.b64Length(compressed + ChunkCrypto.AEAD_TAG_BYTES);
    }
    async encrypt(value, key, context) {
        this.assertNonZeroKey(key);
        await this.aead.ready;
        const nonce = this.nonces(24);
        const ciphertext = this.aead.crypto_aead_xchacha20poly1305_ietf_encrypt(value, Buffer.from(context), null, nonce, key);
        return { version: 1, algorithm: 'xchacha20-poly1305', nonce: this.b64(nonce), ciphertext: this.b64(ciphertext) };
    }
    async decrypt(value, key, context) {
        this.assertNonZeroKey(key, true);
        await this.aead.ready;
        return this.aead.crypto_aead_xchacha20poly1305_ietf_decrypt(null, this.bytes(value.ciphertext), Buffer.from(context), this.bytes(value.nonce), key);
    }
    /** Diagnostic-only probe for identifying ciphertext sealed with a zeroized key. Never returns plaintext. */
    async opensWithZeroKeyForDiagnosis(value, context) {
        await this.aead.ready;
        try {
            const plaintext = this.aead.crypto_aead_xchacha20poly1305_ietf_decrypt(null, this.bytes(value.ciphertext), Buffer.from(context), this.bytes(value.nonce), new Uint8Array(32));
            plaintext.fill(0);
            return true;
        }
        catch {
            return false;
        }
    }
    chunkId(value, key) { return createHmac('sha256', key).update(value).digest('hex'); }
    /** Non-reversible operational identifier; never log key material. */
    keyFingerprint(key) { return createHmac('sha256', key).update('sulla-files-key-fingerprint').digest('hex').slice(0, 8); }
    keysMatch(left, right) { return left.byteLength === right.byteLength && timingSafeEqual(Buffer.from(left), Buffer.from(right)); }
    async encryptChunkForCollection(value, key, id, activeKey, collectionId) {
        const used = this.keyFingerprint(key);
        const active = this.keyFingerprint(activeKey);
        console.info('[SullaFiles] chunk encrypt stage', { collectionId, keyVersion: null, keyFingerprint: used });
        if (!this.keysMatch(key, activeKey)) {
            console.error('[SullaFiles] collection key mismatch at chunk encryption', { collectionId, keyVersion: null, keyFingerprint: used, activeKeyFingerprint: active });
            throw Object.assign(new Error('Collection key changed during chunk staging'), { status: 503, code: 'collection_key_unavailable', retryAfter: 1 });
        }
        const encrypted = await this.encryptChunk(value, key, id);
        // Bounded per-chunk (4 MiB max) verification before any blob is committed.
        const verified = await this.decryptChunk(encrypted, activeKey, id, value.length);
        if (!Buffer.from(verified).equals(Buffer.from(value)))
            throw new Error('New chunk encryption verification failed');
        return encrypted;
    }
    async encryptChunk(value, key, id) {
        this.assertNonZeroKey(key);
        const compressed = zlib.zstdCompressSync(Buffer.from(value), { level: 3 });
        return Buffer.from(JSON.stringify(await this.encrypt(compressed, key, `sulla:file-chunk:v1:${id}`)));
    }
    async decryptChunk(value, key, id, expectedPlainBytes) {
        const compressed = await this.decrypt(JSON.parse(Buffer.from(value).toString('utf8')), key, `sulla:file-chunk:v1:${id}`);
        const options = expectedPlainBytes === undefined ? undefined : { maxOutputLength: Math.max(1, expectedPlainBytes) };
        const plain = zlib.zstdDecompressSync(Buffer.from(compressed), options);
        if (expectedPlainBytes !== undefined && plain.length !== expectedPlainBytes)
            throw new Error(`Decrypted chunk size mismatch for ${id}`);
        return plain;
    }
    async decryptAndVerifyChunk(value, dataKey, dedupKey, id, expectedPlainBytes) {
        const plain = await this.decryptChunk(value, dataKey, id, expectedPlainBytes);
        if (this.chunkId(plain, dedupKey) !== id)
            throw new Error(`Decrypted chunk identity mismatch for ${id}`);
        return plain;
    }
    assertNonZeroKey(key, programmingError = false) {
        const zero = Buffer.alloc(key.byteLength);
        if (key.byteLength !== 32 || timingSafeEqual(Buffer.from(key), zero)) {
            if (programmingError)
                throw new Error('All-zero key passed to Files decryption');
            throw Object.assign(new Error('Collection key is unavailable'), { status: 503, code: 'collection_key_unavailable', retryAfter: 1 });
        }
    }
    b64(value) { return Buffer.from(value).toString('base64url'); }
    bytes(value) { return new Uint8Array(Buffer.from(value, 'base64url')); }
    b64Length(length) { return Math.ceil(length * 4 / 3); }
}
/** Shared stateless instance behind the function exports below. */
export const defaultChunkCrypto = new ChunkCrypto();
// Function exports kept for callers outside this module (keyring, ReplicationPuller, TrackedFuseMount, WatchedFileIngestor, app, cloudSync,
// legacyImport, preview, residency, shares, indexSource). They delegate to `defaultChunkCrypto`.
export function maxEncryptedChunkBytes(plainBytes) { return defaultChunkCrypto.maxEncryptedChunkBytes(plainBytes); }
export function encrypt(value, key, context) { return defaultChunkCrypto.encrypt(value, key, context); }
export function decrypt(value, key, context) { return defaultChunkCrypto.decrypt(value, key, context); }
export function chunkId(value, key) { return defaultChunkCrypto.chunkId(value, key); }
export function encryptChunk(value, key, id) { return defaultChunkCrypto.encryptChunk(value, key, id); }
export function decryptChunk(value, key, id, expectedPlainBytes) { return defaultChunkCrypto.decryptChunk(value, key, id, expectedPlainBytes); }
export function decryptAndVerifyChunk(value, dataKey, dedupKey, id, expectedPlainBytes) {
    return defaultChunkCrypto.decryptAndVerifyChunk(value, dataKey, dedupKey, id, expectedPlainBytes);
}
