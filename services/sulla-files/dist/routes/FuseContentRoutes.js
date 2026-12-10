// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { createHash, randomUUID } from 'node:crypto';
import express from 'express';
import { ContentReadFailureLog } from '../ContentReadFailureLog.js';
import { sendFileStream, streamFileContent } from '../fileStream.js';
import { HttpError } from '../Http/HttpError.js';
import { lockStoredNamespace, lockStoredNamespacePaths } from '../storedNamespace.js';
import { commitStreamedUpload, streamUploadChunks } from '../streamingUpload.js';
import { beginUploadIntent, completeUploadIntent } from '../uploadCleanup.js';
import { FilesRequestInput } from '../Http/FilesRequestInput.js';
const FUSE_MAX_FILE_BYTES = 64 * 1024 * 1024;
/**
 * Files-mount content (moved from app.ts): hashed reads, streamed and small version-checked writes
 * and replace-from-another-file. Every write reads and
 * stages outside its transaction; the transaction only re-checks the snapshot under the path lock.
 */
export class FuseContentRoutes {
    db;
    config;
    store;
    access;
    managers;
    versions;
    transactions;
    writes;
    live;
    audit;
    contentReadFailures;
    metrics;
    constructor(db, config, store, access, managers, versions, transactions, writes, live, audit, contentReadFailures, metrics) {
        this.db = db;
        this.config = config;
        this.store = store;
        this.access = access;
        this.managers = managers;
        this.versions = versions;
        this.transactions = transactions;
        this.writes = writes;
        this.live = live;
        this.audit = audit;
        this.contentReadFailures = contentReadFailures;
        this.metrics = metrics;
    }
    register(app) {
        app.get('/v1/fuse/write-capabilities', (_request, response) => response.json({ strictContentCas: 1 }));
        app.get('/v1/fuse/files/:id/content', async (request, response, next) => {
            const controller = new AbortController();
            const abort = () => controller.abort();
            request.once('aborted', abort);
            response.once('close', abort);
            let readVersionId;
            try {
                let file = await this.access.requireFile(request, request.params.id, 'view');
                if (this.live.sessions.has(file.id)) {
                    await this.live.flushForRead(file.id);
                    file = await this.access.requireFile(request, file.id, 'view');
                }
                readVersionId = file.current_version_id;
                const stream = await streamFileContent(this.db, this.config, this.store, file.id, file.current_version_id, undefined, controller.signal);
                if (!stream)
                    return response.sendStatus(404);
                const hash = createHash('sha256');
                for await (const part of stream.body) {
                    controller.signal.throwIfAborted();
                    hash.update(part);
                }
                const content = await streamFileContent(this.db, this.config, this.store, file.id, file.current_version_id, undefined, controller.signal);
                if (!content)
                    return response.sendStatus(404);
                response.setHeader('ETag', `"${file.current_version_id}"`);
                response.setHeader('X-Sulla-Source-Hash', hash.digest('hex'));
                await sendFileStream(request, response, content);
            }
            catch (error) {
                if (!controller.signal.aborted && ContentReadFailureLog.isServerFailure(error))
                    this.contentReadFailures.report(error, { route: 'fuse-read', fileId: request.params.id, versionId: readVersionId });
                if (!controller.signal.aborted && !response.headersSent)
                    next(error);
                else if (!controller.signal.aborted)
                    response.destroy(error);
            }
            finally {
                request.off('aborted', abort);
                response.off('close', abort);
            }
        });
        app.put(['/v1/fuse/files/:id/content/stream', '/v1/fuse/files/:id/content/stream-cas'], async (request, response, next) => {
            const uploadId = randomUUID();
            try {
                const file = await this.access.requireFile(request, request.params.id, 'edit');
                const match = request.header('if-match')?.match(/^"([0-9a-f-]+)"$/i)?.[1];
                const sourceHash = request.header('x-sulla-source-hash');
                const truncate = request.header('x-sulla-write-mode') === 'truncate';
                const declaredBytes = Number(request.header('content-length'));
                if (!match || !FilesRequestInput.UUID.test(match) || (!truncate && (!sourceHash || !/^[0-9a-f]{64}$/i.test(sourceHash))))
                    throw new HttpError(428, 'If-Match version and X-Sulla-Source-Hash are required');
                if (!Number.isSafeInteger(declaredBytes) || declaredBytes < 0)
                    throw new HttpError(400, 'valid content-length is required');
                if (declaredBytes > FUSE_MAX_FILE_BYTES)
                    throw new HttpError(413, 'Files mount writes are limited to 64 MiB');
                const actor = this.access.identity(request);
                const contentHash = request.header('x-sulla-content-hash')?.toLowerCase();
                if (match !== file.current_version_id) {
                    // A retried upload whose first attempt committed: the current version already holds this content.
                    if (contentHash && /^[0-9a-f]{64}$/.test(contentHash) && Number(file.size) === declaredBytes) {
                        const current = await streamFileContent(this.db, this.config, this.store, file.id, file.current_version_id, undefined, new AbortController().signal);
                        const currentHash = createHash('sha256');
                        if (current)
                            for await (const part of current.body)
                                currentHash.update(part);
                        if (current && currentHash.digest('hex') === contentHash) {
                            request.resume();
                            response.setHeader('ETag', `"${file.current_version_id}"`);
                            response.setHeader('X-Sulla-Source-Hash', contentHash);
                            return response.json({ id: file.id, collectionId: file.collection_id, path: file.path, mime: file.mime, size: Number(file.size), versionId: file.current_version_id, sourceHash: contentHash, mtimeMs: Date.now() });
                        }
                    }
                    throw new HttpError(409, 'Files mount version changed');
                }
                if (!truncate) {
                    const baseContent = await streamFileContent(this.db, this.config, this.store, file.id, match, undefined, new AbortController().signal);
                    if (!baseContent)
                        throw new HttpError(409, 'Files mount version changed');
                    const baseHash = createHash('sha256');
                    for await (const part of baseContent.body)
                        baseHash.update(part);
                    if (sourceHash.toLowerCase() !== baseHash.digest('hex'))
                        throw new HttpError(409, 'Files mount version changed');
                }
                // Phase 1 (no transaction): read the body, encrypt and publish chunks under an upload intent.
                await beginUploadIntent(this.db, uploadId, file.collection_id);
                const uploadInput = { uploadId, collectionId: file.collection_id, path: file.path, mime: file.mime, expectedBytes: declaredBytes, actor, body: request, intentDb: this.db,
                    existingFile: { id: file.id, current_version_id: match }, message: 'Updated through the Files mount' };
                const streamed = await streamUploadChunks(this.config, this.store, uploadInput);
                // Phase 2: a short transaction that only re-checks the version and records metadata.
                const result = await this.transactions.run('fuse-write-stream', async (client) => {
                    await lockStoredNamespace(client, file.collection_id, file.path);
                    const current = await this.access.requireFile(request, file.id, 'edit', client);
                    if (current.current_version_id !== file.current_version_id || current.path !== file.path || current.collection_id !== file.collection_id)
                        throw new HttpError(409, 'Files mount version changed');
                    const result = await commitStreamedUpload(client, uploadInput, streamed);
                    await this.audit.record(request, 'fuse-write', result, { versionId: result.current_version_id, publicationStatus: result.publication_status }, client);
                    return result;
                });
                await completeUploadIntent(this.db, uploadId).catch(() => undefined);
                const hash = result.source_hash;
                response.setHeader('ETag', `"${result.current_version_id}"`);
                response.setHeader('X-Sulla-Source-Hash', hash);
                response.json({ id: result.id, collectionId: result.collection_id, path: result.path, mime: result.mime, size: result.size, versionId: result.current_version_id, sourceHash: hash, mtimeMs: Date.now() });
            }
            catch (error) {
                next(error);
            }
        });
        app.put(['/v1/fuse/files/:id/content', '/v1/fuse/files/:id/content-cas'], express.raw({ type: '*/*', limit: '64mb' }), async (request, response, next) => {
            try {
                const routeStarted = performance.now();
                const match = request.header('if-match')?.match(/^"([0-9a-f-]+)"$/i)?.[1];
                const sourceHash = request.header('x-sulla-source-hash');
                const truncate = request.header('x-sulla-write-mode') === 'truncate';
                if (!match || !FilesRequestInput.UUID.test(match) || (!truncate && (!sourceHash || !/^[0-9a-f]{64}$/i.test(sourceHash))))
                    throw new HttpError(428, 'If-Match version and X-Sulla-Source-Hash are required');
                const written = await this.contentWrite(request, request.params.id, match, truncate ? undefined : sourceHash.toLowerCase(), Buffer.from(request.body))
                    .catch(error => { if (ContentReadFailureLog.isServerFailure(error))
                    this.contentReadFailures.report(error, { route: 'fuse-write', fileId: request.params.id, versionId: match }); throw error; });
                const result = written.result;
                response.setHeader('ETag', `"${result.current_version_id}"`);
                response.setHeader('X-Sulla-Source-Hash', written.sourceHash);
                this.metrics?.observeFuseRoute(performance.now() - routeStarted);
                response.json({ id: result.id, collectionId: result.collection_id, path: result.path, mime: result.mime, size: result.size, versionId: result.current_version_id, sourceHash: written.sourceHash, mtimeMs: Date.now() });
            }
            catch (error) {
                next(error);
            }
        });
        app.post('/v1/fuse/files/:id/replace', async (request, response, next) => {
            try {
                const routeStarted = performance.now();
                const actor = this.access.identity(request);
                const sourceFileId = String(request.body.sourceFileId ?? '');
                if (!sourceFileId)
                    throw new HttpError(400, 'sourceFileId is required');
                if (sourceFileId === request.params.id)
                    throw new HttpError(400, 'replacement source must differ from target');
                const targetBase = request.header('if-match')?.match(/^"([0-9a-f-]+)"$/i)?.[1];
                const sourceBase = request.body.sourceVersionId;
                if (!targetBase || !FilesRequestInput.UUID.test(targetBase) || typeof sourceBase !== 'string' || !FilesRequestInput.UUID.test(sourceBase))
                    throw new HttpError(428, 'Replacement requires the original target If-Match and sourceVersionId');
                const manager = this.managers.fuseExperiment();
                // Read and encrypt from a snapshot first; the transaction only re-checks it and records the version.
                const target = await this.access.requireFile(request, request.params.id, 'edit');
                const source = await this.access.requireFile(request, sourceFileId, 'edit');
                if (target.collection_id !== source.collection_id)
                    throw new HttpError(400, 'replacement source must be in the target collection');
                if (target.current_version_id !== targetBase || source.current_version_id !== sourceBase)
                    throw new HttpError(409, 'Files changed since the replacement was prepared');
                const bytes = await manager.readStoredVersion(source.id, sourceBase);
                const staged = await this.versions.stage(target.collection_id, bytes);
                const result = await this.transactions.run('fuse-replace', async (client) => {
                    // The collection stays shared (only broad renames/moves exclude it); the target and source
                    // paths are locked exclusively, so creates elsewhere in the collection run in parallel.
                    await lockStoredNamespacePaths(client, target.collection_id, [target.path, source.path]);
                    await this.writes.lockReplacementFiles(client, [target.id, source.id]);
                    const lockedTarget = await this.access.requireFile(request, target.id, 'edit', client);
                    const lockedSource = await this.access.requireFile(request, source.id, 'edit', client);
                    if (lockedTarget.current_version_id !== target.current_version_id || lockedTarget.path !== target.path || lockedSource.current_version_id !== source.current_version_id || lockedSource.path !== source.path || lockedSource.collection_id !== source.collection_id || lockedSource.deleted_at)
                        throw new HttpError(409, 'Files changed concurrently or are busy; retry the replace');
                    const result = await this.versions.insert(client, { collectionId: target.collection_id, fileId: target.id, path: target.path, mime: source.mime, bytes, staged,
                        actor, createdByType: actor.agentId ? 'agent' : 'agent-run', createdById: actor.agentId ?? actor.jobId ?? actor.userId, message: 'Replaced through the Files mount', baseVersionId: targetBase });
                    await this.writes.trash(client, source.id);
                    await this.audit.record(request, 'fuse-write', result, { versionId: result.current_version_id, replacedSourceFileId: source.id }, client);
                    return result;
                });
                this.metrics?.observeFuseRoute(performance.now() - routeStarted);
                const nextHash = staged.sourceHash;
                response.setHeader('ETag', `"${result.current_version_id}"`);
                response.setHeader('X-Sulla-Source-Hash', nextHash);
                response.json({ id: result.id, collectionId: result.collection_id, path: result.path, mime: result.mime, size: result.size, versionId: result.current_version_id, sourceHash: nextHash, mtimeMs: Date.now() });
            }
            catch (error) {
                next(error);
            }
        });
    }
    /** Buffered mount writes are full replacements, never inferred editor intent. */
    async contentWrite(request, fileId, match, sourceHash, submitted) {
        const actor = this.access.identity(request);
        const file = await this.access.requireFile(request, fileId, 'edit');
        const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
        const submittedHash = sha256(submitted);
        if (match !== file.current_version_id || sourceHash !== undefined) {
            const currentBytes = await this.managers.fuseExperiment().readStoredVersion(file.id, file.current_version_id);
            if (match !== file.current_version_id) {
                // A replay of an already-committed write is observational only; never move the head.
                if (sha256(currentBytes) === submittedHash)
                    return { result: file, sourceHash: submittedHash };
                throw new HttpError(409, 'Files mount version changed');
            }
            if (sourceHash !== sha256(currentBytes))
                throw new HttpError(409, 'Files mount version changed');
        }
        const staged = await this.versions.stage(file.collection_id, submitted);
        const result = await this.transactions.run('fuse-write', async (client) => {
            await lockStoredNamespace(client, file.collection_id, file.path);
            const current = await this.access.requireFile(request, file.id, 'edit', client);
            if (current.current_version_id !== match || current.path !== file.path || current.collection_id !== file.collection_id)
                throw new HttpError(409, 'Files mount version changed');
            const written = await this.versions.insert(client, { collectionId: file.collection_id, fileId: file.id, path: file.path, mime: file.mime,
                bytes: submitted, staged, actor, createdByType: actor.agentId ? 'agent' : 'agent-run', createdById: actor.agentId ?? actor.jobId ?? actor.userId,
                message: 'Updated through the Files mount', baseVersionId: match });
            await this.audit.record(request, 'fuse-write', written, { versionId: written.current_version_id, publicationStatus: written.publication_status }, client);
            return written;
        });
        return { result, sourceHash: staged.sourceHash };
    }
}
