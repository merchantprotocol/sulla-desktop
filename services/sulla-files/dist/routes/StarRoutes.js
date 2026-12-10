// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { FilesRequestInput } from '../Http/FilesRequestInput.js';
import { HttpError } from '../Http/HttpError.js';
/** /v1/stars: per-principal stars. Agents star as themselves; humans as their user. */
export class StarRoutes {
    access;
    stars;
    constructor(access, stars) {
        this.access = access;
        this.stars = stars;
    }
    register(app) {
        app.get('/v1/stars', async (request, response, next) => {
            try {
                const collectionId = String(request.query.collectionId ?? '');
                await this.access.requireCollection(request, collectionId, 'view', true, true);
                const principal = this.principal(request);
                const rows = await this.stars.list(principal, collectionId);
                const visible = [];
                for (const row of rows) {
                    try {
                        if (row.file_id)
                            await this.access.requireFile(request, row.file_id, 'view');
                        else
                            await this.access.requirePath(request, collectionId, row.folder_path, 'view');
                        visible.push({ collectionId, fileId: row.file_id ?? undefined, folderPath: row.folder_path ?? undefined });
                    }
                    catch { /* inaccessible stars are hidden */ }
                }
                response.json(visible);
            }
            catch (error) {
                next(error);
            }
        });
        app.put('/v1/stars', async (request, response, next) => {
            try {
                const { collectionId, fileId, folderPath } = this.target(request);
                const file = fileId ? await this.access.requireFile(request, fileId, 'view') : undefined;
                if (file && file.collection_id !== collectionId)
                    throw new HttpError(400, 'file belongs to another collection');
                if (!file)
                    await this.access.requirePath(request, collectionId, folderPath, 'view');
                const principal = this.principal(request);
                if (fileId)
                    await this.stars.starFile(principal, collectionId, fileId);
                else
                    await this.stars.starFolder(principal, collectionId, folderPath);
                response.status(204).end();
            }
            catch (error) {
                next(error);
            }
        });
        app.delete('/v1/stars', async (request, response, next) => {
            try {
                const { collectionId, fileId, folderPath } = this.target(request);
                await this.access.requireCollection(request, collectionId, 'view', true, true);
                const principal = this.principal(request);
                await this.stars.unstar(principal, collectionId, fileId, folderPath);
                response.status(204).end();
            }
            catch (error) {
                next(error);
            }
        });
    }
    principal(request) {
        const actor = this.access.identity(request);
        return actor.agentId || actor.jobId ? { type: 'agent', id: actor.agentId || actor.jobId } : { type: 'user', id: actor.userId };
    }
    target(request) {
        // Express 5 leaves body undefined when a request carries none; that is a 400, not a TypeError 500.
        const body = request.body ?? {};
        const collectionId = String(body.collectionId ?? '');
        const fileId = typeof body.fileId === 'string' ? body.fileId : undefined;
        const folderPath = typeof body.folderPath === 'string' ? FilesRequestInput.cleanPath(body.folderPath, false) : undefined;
        if (Boolean(fileId) === Boolean(folderPath))
            throw new HttpError(400, 'provide exactly one fileId or folderPath');
        return { collectionId, fileId, folderPath };
    }
}
