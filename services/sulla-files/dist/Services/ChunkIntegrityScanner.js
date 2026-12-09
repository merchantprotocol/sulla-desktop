// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { createHmac } from 'node:crypto';
import * as zlib from 'node:zlib';
import { defaultChunkCrypto } from '../crypto.js';
/** Chunks scanned per page (per collection). A 100k-chunk collection takes 50 pages at the default. */
const DEFAULT_LIMIT = 2_000;
const MAX_LIMIT = 10_000;
/** Chunk ids are lowercase SHA-256 HMAC hex (see ChunkCrypto.chunkId). Cursors must match this shape. */
const CHUNK_ID_PATTERN = /^[0-9a-f]{64}$/;
const DEFAULT_CONCURRENCY = 4;
const BATCH_SIZE = 200;
const FINGERPRINT_CONTEXT = 'sulla-files-key-fingerprint';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Hard cap on decompressed bytes while diagnosing. Chunks are far smaller; this only stops a runaway stream. */
const MAX_PLAIN_BYTES = 16 * 1024 * 1024;
/** At most this many failing chunks get the cross-collection key probe per scan request. */
const DIAGNOSE_CHUNK_CAP = 50;
export class ChunkIntegrityQueryError extends Error {
}
/** Marker for a chunk that an all-zero 32-byte data key opens. Cached key buffers can be zeroed in place, so this is a distinct case. */
export const ZERO_KEY_OPENER = 'zero-key';
function aadFor(chunkId) { return `sulla:file-chunk:v1:${chunkId}`; }
function isEnvelope(value) {
    return typeof value === 'object' && value !== null
        && typeof value.nonce === 'string'
        && typeof value.ciphertext === 'string';
}
/**
 * For aead failures with diagnose=1: tries the data key of every other collection that owns chunk rows.
 * The probe only opens the AEAD envelope (the AAD binds it to the chunk id). It returns ids and fingerprints only.
 */
class KeyOpenProbe {
    repository;
    keyring;
    crypto;
    remaining = DIAGNOSE_CHUNK_CAP;
    candidates;
    keysByCollection = new Map();
    constructor(repository, keyring, crypto) {
        this.repository = repository;
        this.keyring = keyring;
        this.crypto = crypto;
    }
    /** Reserves one diagnosis slot. Returns false once the per-request cap is spent. */
    reserve() {
        if (this.remaining <= 0)
            return false;
        this.remaining -= 1;
        return true;
    }
    async findOpener(ownCollectionId, chunkId, envelope) {
        for (const other of await this.allCollections()) {
            if (other === ownCollectionId)
                continue;
            const keys = await this.keysFor(other);
            if (!keys)
                continue;
            if (await this.opens(envelope, keys.data, chunkId))
                return { collectionId: other, keyFingerprint: ChunkIntegrityScanner.fingerprint(keys.data) };
        }
        return await this.crypto.opensWithZeroKeyForDiagnosis(envelope, aadFor(chunkId)) ? ZERO_KEY_OPENER : null;
    }
    async opens(envelope, dataKey, chunkId) {
        try {
            await this.crypto.decrypt(envelope, dataKey, aadFor(chunkId));
            return true;
        }
        catch {
            return false;
        }
    }
    allCollections() {
        this.candidates ??= this.repository.collectionIds();
        return this.candidates;
    }
    keysFor(collectionId) {
        let keys = this.keysByCollection.get(collectionId);
        if (!keys) {
            keys = this.keyring.keys(collectionId).catch(() => null);
            this.keysByCollection.set(collectionId, keys);
        }
        return keys;
    }
}
/**
 * Read-only scan that lists undecryptable and missing chunks per collection, with the stage each failure died at.
 * It reports chunk ids, stages, counts and key fingerprints only: no plaintext, no key bytes and no file names.
 * Plaintext is discarded as soon as it is checked.
 */
export class ChunkIntegrityScanner {
    repository;
    store;
    keyring;
    crypto;
    concurrency;
    now;
    constructor(repository, store, keyring, crypto = defaultChunkCrypto, concurrency = DEFAULT_CONCURRENCY, now = () => new Date()) {
        this.repository = repository;
        this.store = store;
        this.keyring = keyring;
        this.crypto = crypto;
        this.concurrency = concurrency;
        this.now = now;
    }
    /** Parses the query string of the scan route. Throws ChunkIntegrityQueryError for anything malformed. */
    static parseOptions(query) {
        const options = {};
        if (query.collectionId !== undefined) {
            if (typeof query.collectionId !== 'string' || !UUID_PATTERN.test(query.collectionId))
                throw new ChunkIntegrityQueryError('collectionId must be a UUID');
            options.collectionId = query.collectionId;
        }
        if (query.cursor !== undefined) {
            if (options.collectionId === undefined)
                throw new ChunkIntegrityQueryError('cursor requires collectionId');
            if (typeof query.cursor !== 'string' || !CHUNK_ID_PATTERN.test(query.cursor))
                throw new ChunkIntegrityQueryError('cursor must be a chunk id');
            options.cursor = query.cursor;
        }
        if (query.limit !== undefined) {
            if (typeof query.limit !== 'string' || !/^[0-9]+$/.test(query.limit) || Number(query.limit) < 1)
                throw new ChunkIntegrityQueryError('limit must be a positive integer');
            // Oversized values are clamped rather than rejected, so a client can always ask for "as many as allowed".
            options.limit = Math.min(Number(query.limit), MAX_LIMIT);
        }
        if (query.diagnose !== undefined) {
            if (query.diagnose !== '1' && query.diagnose !== '0')
                throw new ChunkIntegrityQueryError('diagnose must be 1 or 0');
            options.diagnose = query.diagnose === '1';
        }
        return options;
    }
    /**
     * One page of the scan. `limit` caps the chunks scanned per collection in this page, and `cursor` resumes after the
     * last chunk id of the previous page (keyset paging on chunk id, so pages neither repeat nor skip chunks).
     * `diagnose` adds the cross-collection key probe for aead failures, capped per page.
     */
    async scan(options = {}) {
        const limit = ChunkIntegrityScanner.clampLimit(options.limit);
        const probe = options.diagnose ? new KeyOpenProbe(this.repository, this.keyring, this.crypto) : undefined;
        const collections = [];
        for (const collectionId of await this.repository.collectionIds(options.collectionId)) {
            collections.push(await this.scanCollection(collectionId, limit, probe, options.cursor ?? ''));
        }
        return {
            scannedAt: this.now().toISOString(),
            limit,
            collections,
            totals: {
                collections: collections.length,
                chunksScanned: collections.reduce((sum, item) => sum + item.chunksScanned, 0),
                undecryptable: collections.reduce((sum, item) => sum + item.undecryptable.length, 0),
                missingBlob: collections.reduce((sum, item) => sum + item.missingBlob.length, 0),
                errors: collections.reduce((sum, item) => sum + item.errors, 0),
            },
        };
    }
    /** Undefined or non-finite becomes the default; anything else is clamped into 1..MAX_LIMIT. */
    static clampLimit(limit) {
        if (limit === undefined || !Number.isFinite(limit))
            return DEFAULT_LIMIT;
        return Math.min(Math.max(Math.floor(limit), 1), MAX_LIMIT);
    }
    static fingerprint(dataKey) {
        return createHmac('sha256', dataKey).update(FINGERPRINT_CONTEXT).digest('hex').slice(0, 8);
    }
    async scanCollection(collectionId, limit, probe, cursor) {
        const result = { collectionId, keyFingerprint: null, chunksScanned: 0, undecryptable: [], failures: [], missingBlob: [], errors: 0, nextCursor: null };
        let keys;
        try {
            keys = await this.keyring.keys(collectionId);
        }
        catch {
            result.errors = 1;
            return result;
        }
        result.keyFingerprint = ChunkIntegrityScanner.fingerprint(keys.data);
        let afterId = cursor;
        while (result.chunksScanned < limit) {
            const pageSize = Math.min(BATCH_SIZE, limit - result.chunksScanned);
            const page = await this.repository.chunkPage(collectionId, afterId, pageSize);
            if (page.length === 0)
                break;
            afterId = page[page.length - 1].id;
            const checks = await this.mapBounded(page, chunk => this.check(collectionId, chunk, keys));
            for (const [index, check] of checks.entries()) {
                result.chunksScanned += 1;
                if (check.outcome === 'failed') {
                    const failure = { ...check.failure };
                    if (probe && failure.stage === 'aead' && check.envelope && probe.reserve()) {
                        failure.opensWith = await probe.findOpener(collectionId, failure.chunkId, check.envelope);
                    }
                    result.undecryptable.push(failure.chunkId);
                    result.failures.push(failure);
                }
                else if (check.outcome === 'missingBlob')
                    result.missingBlob.push(page[index].id);
                else if (check.outcome === 'error')
                    result.errors += 1;
            }
            if (page.length < pageSize)
                break;
        }
        // Page budget spent while rows may remain: resume after the last id scanned. A short final batch means the collection is done.
        if (result.chunksScanned >= limit)
            result.nextCursor = afterId;
        result.undecryptable.sort();
        result.failures.sort((a, b) => (a.chunkId < b.chunkId ? -1 : a.chunkId > b.chunkId ? 1 : 0));
        result.missingBlob.sort();
        return result;
    }
    /** Reads the blob and classifies it. Never throws. Plaintext is zeroed before this returns. */
    async check(collectionId, chunk, keys) {
        let stored;
        try {
            if (await this.store.storedSize(collectionId, chunk.id) === undefined)
                return { outcome: 'missingBlob' };
            stored = await this.store.getBounded(collectionId, chunk.id, this.crypto.maxEncryptedChunkBytes(chunk.size), chunk.storedSize);
        }
        catch {
            return { outcome: 'error' };
        }
        return this.classify(chunk, keys, stored);
    }
    /** Runs the same steps as decryptAndVerifyChunk, one at a time, so each failure reports its stage. Never throws. */
    async classify(chunk, keys, stored) {
        const failed = (stage, extra) => ({
            outcome: 'failed',
            failure: { chunkId: chunk.id, stage, ...(extra?.plainBytes === undefined ? {} : { plainBytes: extra.plainBytes }) },
            envelope: extra?.envelope,
        });
        let envelope;
        try {
            envelope = JSON.parse(Buffer.from(stored).toString('utf8'));
        }
        catch {
            return failed('envelope_parse');
        }
        if (!isEnvelope(envelope))
            return failed('envelope_parse');
        let compressed;
        try {
            compressed = await this.crypto.decrypt(envelope, keys.data, aadFor(chunk.id));
        }
        catch {
            return failed('aead', { envelope });
        }
        let plain;
        try {
            plain = zlib.zstdDecompressSync(Buffer.from(compressed), { maxOutputLength: MAX_PLAIN_BYTES });
        }
        catch {
            return failed('decompress');
        }
        try {
            if (plain.length !== chunk.size)
                return failed('size_mismatch', { plainBytes: plain.length });
            if (this.crypto.chunkId(plain, keys.dedup) !== chunk.id)
                return failed('identity_mismatch');
            return { outcome: 'healthy' };
        }
        finally {
            plain.fill(0);
        }
    }
    /** Runs fn over items with at most `concurrency` in flight, returning results in input order. */
    async mapBounded(items, fn) {
        const results = new Array(items.length);
        let next = 0;
        const worker = async () => {
            while (next < items.length) {
                const index = next++;
                results[index] = await fn(items[index]);
            }
        };
        await Promise.all(Array.from({ length: Math.min(this.concurrency, items.length) }, () => worker()));
        return results;
    }
}
