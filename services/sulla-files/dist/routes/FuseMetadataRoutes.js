// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { FilesRequestInput } from '../Http/FilesRequestInput.js';
import { HttpError } from '../Http/HttpError.js';
const { cleanPath } = FilesRequestInput;
/** Files-mount metadata (moved from app.ts): read and revision-checked write of file/folder metadata, and a folder's child metadata. */
export class FuseMetadataRoutes {
    db;
    access;
    transactions;
    metadata;
    constructor(db, access, transactions, metadata) {
        this.db = db;
        this.access = access;
        this.transactions = transactions;
        this.metadata = metadata;
    }
    register(app) {
        app.get('/v1/fuse/metadata', async (request, response, next) => {
            try {
                const collectionId = String(request.query.collectionId ?? '');
                const path = cleanPath(request.query.path);
                const target = await this.metadataTarget(request, collectionId, path, 'view');
                response.json({ path, id: target.row.id, kind: target.kind, metadata: this.metadataValue(target.row, target.kind === 'folder'), revision: Number(target.row.metadata_revision) });
            }
            catch (error) {
                next(error);
            }
        });
        app.put(['/v1/fuse/metadata', '/v1/fuse/metadata/cas'], async (request, response, next) => {
            try {
                const collectionId = String(request.body.collectionId ?? '');
                const path = cleanPath(request.body.path);
                const actor = this.access.identity(request);
                const set = request.body.set ?? {}, unset = request.body.unset ?? [];
                if (!set || typeof set !== 'object' || Array.isArray(set) || !Array.isArray(unset) || unset.some((key) => typeof key !== 'string'))
                    throw new HttpError(400, 'set must be an object and unset must be a string array');
                const keys = [...Object.keys(set), ...unset];
                if (keys.some(key => !key || key.length > 128 || key.includes('\0')))
                    throw new HttpError(400, 'invalid metadata key');
                if (keys.some(key => !this.canWriteMetadata(actor, key)))
                    throw new HttpError(403, 'metadata field is not writable by this actor');
                const { baseRevision, targetId } = request.body;
                if (!Number.isSafeInteger(baseRevision) || baseRevision < 0 || typeof targetId !== 'string' || !FilesRequestInput.UUID.test(targetId))
                    throw new HttpError(428, 'Metadata write requires its original targetId and revision');
                const updatedTarget = await this.transactions.run('metadata-write', async (client) => {
                    const observed = await this.metadataTarget(request, collectionId, path, 'edit', client);
                    const table = observed.kind === 'file' ? 'files' : 'file_folders';
                    if (observed.row.id !== targetId)
                        throw new HttpError(409, 'metadata target changed');
                    await this.metadata.lockRow(client, table, targetId);
                    const target = await this.metadataTarget(request, collectionId, path, 'edit', client);
                    if (target.row.id !== targetId || target.kind !== observed.kind || baseRevision !== Number(target.row.metadata_revision))
                        throw new HttpError(409, 'metadata revision changed');
                    const old = this.metadataValue(target.row, target.kind === 'folder');
                    const next = { ...old, ...set };
                    for (const key of unset)
                        delete next[key];
                    if (target.kind === 'folder') {
                        const description = Object.hasOwn(next, 'description') ? next.description : null, namingHint = Object.hasOwn(next, 'naming_hint') ? next.naming_hint : null;
                        if (description !== null && typeof description !== 'string' || namingHint !== null && typeof namingHint !== 'string')
                            throw new HttpError(400, 'folder description and naming_hint must be strings');
                        delete next.description;
                        delete next.naming_hint;
                        await this.metadata.setFolderMetadata(client, table, target.row.id, next, description, namingHint);
                    }
                    else
                        await this.metadata.setMetadata(client, table, target.row.id, next);
                    const updated = await this.metadata.row(client, table, target.row.id);
                    for (const key of keys)
                        if (JSON.stringify(old[key]) !== JSON.stringify(this.metadataValue(updated, target.kind === 'folder')[key]))
                            await this.metadata.auditChange(client, actor.agentId ? 'agent' : actor.kind === 'capability' ? 'agent-or-device' : 'user', actor.agentId ?? actor.userId, actor.jobId ?? actor.deviceId ?? null, target.kind === 'file' ? target.row.id : null, { key, old: old[key] ?? null, new: this.metadataValue(updated, target.kind === 'folder')[key] ?? null, collectionId, path });
                    return { updated, kind: target.kind };
                });
                response.json({ revision: Number(updatedTarget.updated.metadata_revision), metadata: this.metadataValue(updatedTarget.updated, updatedTarget.kind === 'folder') });
            }
            catch (error) {
                next(error);
            }
        });
        app.get('/v1/fuse/folder-metadata', async (request, response, next) => {
            try {
                const collectionId = String(request.query.collectionId ?? '');
                const path = cleanPath(request.query.path);
                const target = await this.metadataTarget(request, collectionId, path, 'view');
                if (target.kind !== 'folder')
                    throw new HttpError(400, 'path is not a folder');
                const prefix = path ? `${path}/` : '';
                const rows = await this.metadata.childFileMetadata(collectionId, prefix);
                const files = {};
                for (const row of rows)
                    files[row.path.slice(prefix.length)] = row.metadata;
                response.json({ folder: this.metadataValue(target.row, true), files, revision: Math.max(Number(target.row.metadata_revision), ...rows.map(row => Number(row.metadata_revision))) });
            }
            catch (error) {
                next(error);
            }
        });
    }
    metadataValue(row, folder) {
        const value = { ...(row.metadata ?? {}) };
        if (folder && row.description !== null)
            value.description = row.description;
        if (folder && row.naming_hint !== null)
            value.naming_hint = row.naming_hint;
        return value;
    }
    async metadataTarget(request, collectionId, path, right, queryable = this.db) {
        const file = await this.metadata.liveFileAt(queryable, collectionId, path);
        if (file) {
            await this.access.requireFile(request, file.id, right, queryable);
            return { kind: 'file', row: file };
        }
        const folder = await this.metadata.liveFolderAt(queryable, collectionId, path);
        if (!folder)
            throw new HttpError(404, 'Files path not found');
        await this.access.requirePath(request, collectionId, path, right, queryable);
        return { kind: 'folder', row: folder };
    }
    canWriteMetadata(actor, key) { return !(actor.agentId && key.startsWith('approved')); }
}
