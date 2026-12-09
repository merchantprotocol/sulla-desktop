// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { createHash } from 'node:crypto';
import { headsAsPages, streamingStateHash } from './stateHashStream.js';
import { deflateRawSync } from 'node:zlib';
import { decryptAndVerifyChunk } from '../crypto.js';
import { chunkId, FLAG_DEFLATE_RAW, sealChunk, sealManifest, signHead, stateHash, } from './envelope.js';
import { serializeNamespaceEvent } from './namespaceSerializer.js';
const MAX_MANIFEST_ENVELOPE_BYTES = 192 * 1024;
const MAX_DECLARED_CHUNKS = 4096;
/**
 * Drives already-staged tombstones through the commit sender. Progress is saved
 * after every acknowledged commit and reconciled with Cloud before resuming.
 */
export async function resumeRecursiveDeleteBatches(input) {
    const local = await input.progress.load(input.rootItemId);
    if (local && (local.batchId !== input.batchId || local.rootItemId !== input.rootItemId || local.deviceId !== input.deviceId))
        throw new Error('recursive delete resume identity changed');
    const remote = await input.status(input.batchId);
    if (remote && (remote.rootItemId !== input.rootItemId || remote.deviceId !== input.deviceId))
        throw new Error('recursive delete remote identity changed');
    const sessions = local?.sessions ?? input.sessions;
    if (!local)
        await input.progress.save({ batchId: input.batchId, rootItemId: input.rootItemId, deviceId: input.deviceId, nextIndex: 0, sessions });
    const count = Math.ceil(sessions.length / 256);
    let index = Math.max(local?.nextIndex ?? 0, (remote?.lastIndex ?? -1) + 1);
    for (; index < count; index++) {
        const part = sessions.slice(index * 256, (index + 1) * 256);
        await input.send({ batchId: input.batchId, type: 'recursive-delete', rootItemId: input.rootItemId, index, final: index === count - 1 }, part);
        await input.progress.save({ batchId: input.batchId, rootItemId: input.rootItemId, deviceId: input.deviceId, nextIndex: index + 1, sessions });
    }
    await input.progress.clear(input.batchId);
}
/** Re-pulls and re-enumerates after every final batch so concurrent descendants cannot escape deletion. */
export async function drainRecursiveDelete(input) {
    let sessions = input.initial;
    while (sessions.length) {
        const saved = await input.progress.load(input.rootItemId);
        await resumeRecursiveDeleteBatches({ ...input, batchId: saved?.batchId ?? input.newBatchId(), sessions });
        sessions = await input.refreshAndEnumerate();
    }
}
export function sha256Text(text) {
    return createHash('sha256').update(text, 'utf8').digest('hex');
}
/**
 * stateHash for the head this commit creates: one entry per fileId, taken from
 * this device's view of every file's current cloud head, with the committed
 * version replacing its file's entry. Never computed from local files or from
 * the full list of pushed versions.
 */
export function commitStateHash(cloudHeads, committed) {
    return commitStateHashMany(cloudHeads, [committed]);
}
export function commitStateHashMany(cloudHeads, committed) {
    const heads = new Map();
    for (const entry of cloudHeads)
        heads.set(entry.fileId, entry);
    for (const entry of committed)
        heads.set(entry.fileId, entry);
    return stateHash([...heads.values()]);
}
export async function buildCommit(sync, session, cloudHeads, root) {
    return buildCommitBatch(sync, [session], cloudHeads, root);
}
/** Builds the exact signed body used by the commit transport for a bounded recursive delete. */
export async function buildCommitBatch(sync, sessions, cloudHeads, root, batch) {
    if (!sessions.length || sessions.length > 256)
        throw new Error('commit batch must contain 1 to 256 versions');
    if (batch && sessions.some(session => !session.deleted))
        throw new Error('recursive delete batches may contain only tombstones');
    // Heads stream page by page (fileId order) so a commit never loads every file's head.
    const projected = await streamingStateHash(Array.isArray(cloudHeads) ? headsAsPages(cloudHeads) : cloudHeads, sessions.map(session => ({ fileId: session.fileId, versionId: session.versionId, deleted: session.deleted })));
    const head = await signHead(root, {
        collectionId: sync.collectionId,
        keyVersion: sync.keyVersion,
        seq: sync.lastSeq + 1,
        stateHash: projected,
        prevMac: sync.head?.mac ?? '',
    });
    const body = JSON.stringify({
        baseSeq: sync.lastSeq,
        head,
        ...(batch ? { batch } : {}),
        versions: sessions.map(session => ({
            fileId: session.fileId,
            versionId: session.versionId,
            parentVersionId: session.parentVersionId,
            baseVersionId: session.baseVersionId,
            deleted: session.deleted,
            manifest: session.manifest,
            chunkIds: session.chunkIds,
        })),
    });
    return { body, sha256: sha256Text(body), head };
}
/** Turns the next unpushed local version into an upload session: decrypt locally, re-seal for Cloud, stage wires. */
export class CloudPusher {
    repository;
    store;
    keyring;
    staging;
    ordering;
    /** The version the last stage() call picked, so a failure can skip just that file. */
    lastCandidate = null;
    constructor(repository, store, keyring, staging, ordering) {
        this.repository = repository;
        this.store = store;
        this.keyring = keyring;
        this.staging = staging;
        this.ordering = ordering;
    }
    async stage(sync, root) {
        const cursor = await this.repository.pushCursor(sync.collectionId);
        // Parents before children: never publish a parentFolderId Cloud has not committed.
        const item = await this.ordering.next(sync.collectionId, cursor);
        this.lastCandidate = item ? { fileId: item.fileId, versionId: item.versionId } : null;
        if (!item)
            return null;
        const collectionId = sync.collectionId;
        // Chunks stored under another collection are re-sealed but not mapped, so P4 never evicts them on our word.
        const mapChunks = item.chunkCollectionId === collectionId;
        const keys = item.namespace?.kind === 'folder' ? null : await this.keyring.keys(item.chunkCollectionId);
        const whole = createHash('sha256');
        const chunks = [];
        const declared = new Map();
        const staged = new Set();
        let total = 0;
        for (const localId of item.chunkIds) {
            const meta = await this.repository.chunkSize(item.chunkCollectionId, localId);
            if (!meta)
                throw new Error('Local chunk metadata is missing');
            const encrypted = await this.store.getBounded(item.chunkCollectionId, localId, meta.storedSize, meta.storedSize);
            const plain = await decryptAndVerifyChunk(encrypted, keys.data, keys.dedup, localId, meta.size);
            try {
                whole.update(plain);
                total += plain.length;
                const known = mapChunks ? await this.repository.uploadedCopy(collectionId, localId) : null;
                if (known) {
                    chunks.push([known.cloudChunkId, plain.length]);
                    if (!declared.has(known.cloudChunkId))
                        declared.set(known.cloudChunkId, { id: known.cloudChunkId, cipherBytes: known.cipherBytes, cipherSha256: known.cipherSha256 });
                    continue;
                }
                const id = await chunkId(root, collectionId, sync.keyVersion, plain);
                chunks.push([id, plain.length]);
                if (declared.has(id))
                    continue;
                const compressed = deflateRawSync(plain);
                const useCompression = compressed.length <= Math.floor(plain.length * 0.95);
                const wire = await sealChunk(root, collectionId, sync.keyVersion, id, useCompression ? compressed : plain, useCompression ? FLAG_DEFLATE_RAW : 0);
                const cipherSha256 = createHash('sha256').update(wire).digest('hex');
                await this.staging.put(collectionId, id, wire);
                if (mapChunks)
                    await this.repository.recordSealedChunk(collectionId, localId, id, cipherSha256, wire.length);
                declared.set(id, { id, cipherBytes: wire.length, cipherSha256 });
                staged.add(id);
            }
            finally {
                plain.fill(0);
            }
        }
        if (total !== item.size)
            throw new Error('Local version size does not match its chunks');
        if (declared.size > MAX_DECLARED_CHUNKS)
            throw new Error('File has too many chunks for one upload');
        const digest = whole.digest('hex');
        const manifestPlain = item.namespace
            ? serializeNamespaceEvent({
                itemId: item.fileId, kind: item.namespace.kind, name: item.namespace.name, parentFolderId: item.namespace.parentFolderId,
                mime: item.mime, size: total, mtime: Math.trunc(new Date(item.mtime).getTime()), sha256: digest,
                chunks, deleted: item.deleted, parentVersionId: item.parentVersionId, operation: item.namespace.operation, restoredFromVersionId: item.namespace.restoredFromVersionId,
            })
            : {
                v: 1, path: item.path, mime: item.mime, size: total, mtime: item.mtime, sha256: digest,
                chunks, deleted: item.deleted, parentVersionId: item.parentVersionId,
            };
        const manifest = await sealManifest(root, collectionId, sync.keyVersion, item.fileId, item.versionId, manifestPlain);
        if (Buffer.byteLength(JSON.stringify(manifest)) > MAX_MANIFEST_ENVELOPE_BYTES)
            throw new Error('File manifest exceeds the 192 KiB limit');
        return {
            journalSeq: item.journalSeq,
            fileId: item.fileId,
            versionId: item.versionId,
            parentVersionId: item.parentVersionId,
            // The version this device last saw as the file's cloud head; null only for files never in Cloud.
            baseVersionId: await this.repository.cloudHead(collectionId, item.fileId),
            deleted: item.deleted,
            manifest,
            chunkIds: chunks.map(([id]) => id),
            declared: [...declared.values()],
            staged: [...staged],
            uploadId: null,
            present: [],
            namespaceKind: item.namespace?.kind,
        };
    }
}
