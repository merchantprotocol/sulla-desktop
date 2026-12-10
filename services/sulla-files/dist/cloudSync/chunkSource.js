// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { PgCloudChunkMapRepository } from '../Repositories/CloudChunkMapRepository.js';
import { CloudBusyError, CloudOfflineError } from './cloudApi.js';
import { CHUNK_PLAIN_BYTES, chunkId, FLAG_DEFLATE_RAW, openChunk } from './envelope.js';
function integrityError(message) {
    return Object.assign(new Error(message), { code: 'FILE_INTEGRITY' });
}
/** Opens a cloud wire object and returns verified plaintext (caller zeroes it). */
export async function openCloudChunk(root, collectionId, keyVersion, cloudChunkId, wire, expectedPlainBytes) {
    const opened = await openChunk(root, collectionId, keyVersion, cloudChunkId, wire);
    const plain = opened.flags & FLAG_DEFLATE_RAW
        ? inflateRawSync(opened.body, { maxOutputLength: CHUNK_PLAIN_BYTES })
        : Buffer.from(opened.body);
    if (typeof expectedPlainBytes === 'number' && plain.length !== expectedPlainBytes) {
        plain.fill(0);
        throw integrityError('Cloud chunk size does not match');
    }
    if (await chunkId(root, collectionId, keyVersion, plain) !== cloudChunkId) {
        plain.fill(0);
        throw integrityError('Cloud chunk identity does not match');
    }
    return plain;
}
/**
 * P4's CloudChunkSource (chunkCache/types.ts). Eviction trusts only rows whose
 * cloud copy was verified, and hydration returns plaintext only after the
 * cloud chunk id and size check out.
 */
export class FilesCloudChunkSource {
    api;
    roots;
    copies;
    constructor(db, api, roots, copies = new PgCloudChunkMapRepository(db)) {
        this.api = api;
        this.roots = roots;
        this.copies = copies;
    }
    verifiedCopy(collectionId, localChunkId) {
        return this.copies.verifiedCopy(collectionId, localChunkId);
    }
    /** GETs the cloud object and compares byte length and sha256 with the map. Any failure is "not verified". */
    async reverify(collectionId, localChunkId) {
        try {
            const mapped = await this.copies.mappedCopy(collectionId, localChunkId);
            if (!mapped)
                return false;
            const wire = await this.api.getChunk(collectionId, mapped.cloudChunkId);
            const matches = wire.length === mapped.cipherBytes && createHash('sha256').update(wire).digest('hex') === mapped.cipherSha256;
            if (matches) {
                // Only refresh rows that are still trusted; a cleared row (cloud copy being deleted) stays cleared.
                await this.copies.refreshVerified(collectionId, localChunkId);
            }
            else {
                await this.copies.clearVerified(collectionId, localChunkId);
            }
            return matches;
        }
        catch {
            return false;
        }
    }
    async fetchPlain(collectionId, localChunkId) {
        const mapped = await this.copies.mappedCopy(collectionId, localChunkId);
        if (!mapped)
            throw new CloudOfflineError('No cloud copy of this chunk is recorded');
        let wire;
        try {
            wire = await this.api.getChunk(collectionId, mapped.cloudChunkId);
        }
        catch (error) {
            if (error?.code === 'FILE_INTEGRITY')
                throw error;
            if (error instanceof CloudBusyError)
                throw error;
            throw new CloudOfflineError('Sulla Cloud is unreachable');
        }
        if (wire.length !== mapped.cipherBytes || createHash('sha256').update(wire).digest('hex') !== mapped.cipherSha256) {
            throw integrityError('Cloud chunk ciphertext does not match the recorded copy');
        }
        const root = await this.roots.unwrap(collectionId, mapped.keyVersion, mapped.wrappedRoot);
        try {
            return await openCloudChunk(root, collectionId, mapped.keyVersion, mapped.cloudChunkId, wire, mapped.plainBytes);
        }
        finally {
            root.fill(0);
        }
    }
}
