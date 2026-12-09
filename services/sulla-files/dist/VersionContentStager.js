// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { createHash } from 'node:crypto';
import { defaultChunkCrypto } from './crypto.js';
import { TransactionScope } from './TransactionScope.js';
export const VERSION_CHUNK_BYTES = 4 * 1024 * 1024;
export class ChunkKeyMismatchError extends Error {
    collectionId;
    chunkId;
    status = 422;
    code = 'chunk_key_mismatch';
    constructor(collectionId, chunkId) {
        super(`Stored chunk cannot be decrypted with collection key: ${chunkId}`);
        this.collectionId = collectionId;
        this.chunkId = chunkId;
    }
}
/**
 * Does every slow part of writing a version (key lookup, chunk ids, encryption, fsync'd chunk
 * writes) before any database transaction opens. A chunk written here and never committed is
 * only an unreferenced content-addressed blob; it can never become a half-written version.
 */
export class VersionContentStager {
    keyring;
    store;
    crypto;
    metrics;
    recordQuarantine;
    constructor(keyring, store, crypto, metrics, recordQuarantine) {
        this.keyring = keyring;
        this.store = store;
        this.crypto = crypto;
        this.metrics = metrics;
        this.recordQuarantine = recordQuarantine;
    }
    async stage(collectionId, bytes) {
        const started = performance.now();
        try {
            return await this.stageContent(collectionId, bytes);
        }
        finally {
            this.metrics?.observeStage(performance.now() - started);
        }
    }
    async stageContent(collectionId, bytes) {
        TransactionScope.assertOutside('staging version content (key lookup, encrypt, fsync)');
        const { data, dedup } = await this.keyring.keys(collectionId);
        let active;
        try {
            if (this.keyring.keysFresh) {
                active = await this.keyring.keysFresh(collectionId);
                if (!defaultChunkCrypto.keysMatch(data, active.data) || !defaultChunkCrypto.keysMatch(dedup, active.dedup)) {
                    console.error('[SullaFiles] collection key mismatch before chunk staging', { collectionId, keyVersion: null, keyFingerprint: defaultChunkCrypto.keyFingerprint(data), activeKeyFingerprint: defaultChunkCrypto.keyFingerprint(active.data) });
                    this.keyring.invalidate?.(collectionId);
                    throw Object.assign(new Error('Collection key changed during chunk staging'), { status: 503, code: 'collection_key_unavailable', retryAfter: 1 });
                }
            }
            const chunkIds = [];
            const chunks = new Map();
            for (let offset = 0; offset < Math.max(1, bytes.length); offset += VERSION_CHUNK_BYTES) {
                const plain = bytes.subarray(offset, Math.min(bytes.length, offset + VERSION_CHUNK_BYTES));
                const id = this.crypto.chunkId(plain, dedup);
                chunkIds.push(id);
                if (chunks.has(id))
                    continue;
                const existing = await this.store.storedSize(collectionId, id);
                if (existing !== undefined) {
                    if (!this.store.getBounded || !this.crypto.decryptAndVerifyChunk)
                        throw new Error('Chunk dedupe requires ciphertext verification support');
                    const ciphertext = await this.store.getBounded(collectionId, id, existing, existing);
                    try {
                        await this.crypto.decryptAndVerifyChunk(ciphertext, data, dedup, id, plain.length);
                    }
                    catch {
                        if (!this.store.quarantineAndReplace || !this.keyring.keysFresh || !this.crypto.encryptChunkForCollection) {
                            throw new ChunkKeyMismatchError(collectionId, id);
                        }
                        // A corrupt blob is replaceable only after proving this stager still has the active key.
                        // Never let stale cached material quarantine an otherwise healthy blob.
                        let encrypted;
                        try {
                            if (!active || !defaultChunkCrypto.keysMatch(data, active.data) || !defaultChunkCrypto.keysMatch(dedup, active.dedup)) {
                                console.error('[SullaFiles] collection key mismatch before chunk quarantine', { collectionId, keyVersion: null, keyFingerprint: defaultChunkCrypto.keyFingerprint(data), activeKeyFingerprint: active ? defaultChunkCrypto.keyFingerprint(active.data) : 'unavailable' });
                                this.keyring.invalidate?.(collectionId);
                                throw Object.assign(new Error('Collection key changed before chunk quarantine'), { status: 503, code: 'collection_key_unavailable', retryAfter: 1 });
                            }
                            encrypted = await this.crypto.encryptChunkForCollection(plain, data, id, active.data, collectionId);
                        }
                        catch (error) {
                            if (error?.code === 'collection_key_unavailable')
                                this.keyring.invalidate?.(collectionId);
                            throw error;
                        }
                        const refs = await this.store.quarantineAndReplace(collectionId, id, encrypted);
                        await this.recordQuarantine?.({ collectionId, chunkId: id, ...refs, reason: 'decrypt_verify_failed' });
                        chunks.set(id, { id, size: plain.length, storedSize: encrypted.length });
                        continue;
                    }
                    chunks.set(id, { id, size: plain.length, storedSize: existing });
                    continue;
                }
                let encrypted;
                if (this.keyring.keysFresh && this.crypto.encryptChunkForCollection) {
                    try {
                        if (!active || this.crypto.chunkId(plain, active.dedup) !== id) {
                            const usedFingerprint = defaultChunkCrypto.keyFingerprint(dedup);
                            const activeFingerprint = active ? defaultChunkCrypto.keyFingerprint(active.dedup) : 'unavailable';
                            console.error('[SullaFiles] collection dedup key mismatch at chunk encryption', { collectionId, keyVersion: null, keyFingerprint: usedFingerprint, activeKeyFingerprint: activeFingerprint });
                            this.keyring.invalidate?.(collectionId);
                            throw Object.assign(new Error('Collection key changed during chunk staging'), { status: 503, code: 'collection_key_unavailable', retryAfter: 1 });
                        }
                        encrypted = await this.crypto.encryptChunkForCollection(plain, data, id, active.data, collectionId);
                    }
                    catch (error) {
                        if (error?.code === 'collection_key_unavailable')
                            this.keyring.invalidate?.(collectionId);
                        throw error;
                    }
                }
                else
                    encrypted = await this.crypto.encryptChunk(plain, data, id);
                const writeStarted = performance.now();
                await (this.store.putStaged ?? this.store.put).call(this.store, collectionId, id, encrypted);
                this.metrics?.observeChunkWrite(performance.now() - writeStarted);
                chunks.set(id, { id, size: plain.length, storedSize: encrypted.length });
            }
            return {
                collectionId, size: bytes.length, chunkIds, chunks: [...chunks.values()],
                manifestHash: createHash('sha256').update(JSON.stringify({ ids: chunkIds, size: bytes.length })).digest('hex'),
                sourceHash: createHash('sha256').update(bytes).digest('hex'),
            };
        }
        finally {
            active?.data.fill(0);
            active?.dedup.fill(0);
            data.fill(0);
            dedup.fill(0);
        }
    }
}
