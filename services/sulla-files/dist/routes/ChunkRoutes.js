// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import express from 'express';
import { decryptAndVerifyChunk } from '../crypto.js';
import { HttpError } from '../Http/HttpError.js';
import { protectedPathError } from '../protectedFiles.js';
/** /v1/chunks/:collection/:id: encrypted chunk reads and writes behind file/collection authorization. */
export class ChunkRoutes {
    config;
    store;
    access;
    chunks;
    actorScope;
    constructor(config, store, access, chunks, actorScope) {
        this.config = config;
        this.store = store;
        this.access = access;
        this.chunks = chunks;
        this.actorScope = actorScope;
    }
    register(app) {
        app.use('/v1/chunks/:collection/:id', async (request, _response, next) => {
            try {
                if (await this.chunks.isProtected(request.params.collection, request.params.id))
                    throw protectedPathError();
                next();
            }
            catch (error) {
                next(error);
            }
        });
        app.get('/v1/chunks/:collection/:id', async (request, response, next) => { try {
            await this.requireRead(request, request.params.collection, request.params.id);
            response.type('application/octet-stream').send(await this.store.get(request.params.collection, request.params.id));
        }
        catch (error) {
            next(error);
        } });
        app.put('/v1/chunks/:collection/:id', express.raw({ type: 'application/octet-stream', limit: '8mb' }), async (request, response, next) => { try {
            const authorization = await this.requireWrite(request, request.params.collection, request.params.id);
            if (authorization.scoped) {
                const keys = await this.config.keyring.keys(request.params.collection);
                await decryptAndVerifyChunk(request.body, keys.data, keys.dedup, request.params.id, authorization.plainSize);
            }
            await this.store.put(request.params.collection, request.params.id, request.body);
            if (authorization.scoped) {
                const actor = this.access.identity(request);
                await this.chunks.markUploaded(authorization.versionIds, request.params.id, actor.userId, this.actorScope(actor));
            }
            response.sendStatus(204);
        }
        catch (error) {
            next(error);
        } });
    }
    async requireRead(request, collectionId, chunkId) {
        const files = await this.chunks.referencingFiles(collectionId, chunkId);
        for (const file of files) {
            try {
                const authorized = await this.access.requireFile(request, file.id, 'view');
                await this.access.visibleVersion(request, authorized, file.version_id);
                return;
            }
            catch { /* Check every file/version that references this deduplicated chunk. */ }
        }
        throw new HttpError(403, 'access denied');
    }
    async requireWrite(request, collectionId, chunkId) {
        try {
            await this.access.requireCollection(request, collectionId, 'edit');
            return { scoped: false };
        }
        catch (error) {
            if (error.status !== 403)
                throw error;
        }
        const actor = this.access.identity(request);
        const scope = this.actorScope(actor);
        const upload = await this.chunks.uploadIntents(collectionId, chunkId, actor.userId, scope);
        const authorized = [];
        for (const intent of upload) {
            try {
                const file = await this.access.requireFile(request, intent.file_id, 'edit');
                if (file.collection_id !== intent.target_collection_id || file.path !== intent.file_path)
                    throw new HttpError(409, 'upload intent no longer matches its file');
            }
            catch (error) {
                if (error.status !== 404) {
                    if (error.status === 403)
                        continue;
                    throw error;
                }
                try {
                    await this.access.requirePath(request, intent.target_collection_id, intent.file_path, 'edit');
                }
                catch (pathError) {
                    if (pathError.status === 403)
                        continue;
                    throw pathError;
                }
            }
            authorized.push({ plainSize: Number(intent.plain_size), versionId: intent.version_id });
        }
        if (!authorized.length)
            throw new HttpError(403, 'access denied');
        if (authorized.some(intent => intent.plainSize !== authorized[0].plainSize))
            throw new HttpError(409, 'concurrent upload intents disagree on chunk geometry');
        return { scoped: true, plainSize: authorized[0].plainSize, versionIds: authorized.map(intent => intent.versionId) };
    }
}
