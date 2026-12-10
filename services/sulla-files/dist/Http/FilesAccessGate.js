// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { CollectionRoleGate, resolveCollectionAccess } from '../acl.js';
import { authorizedVersionId } from '../documentLifecycle.js';
import { assertUnprotectedFile, isAuditLogPath, isProtectedPath, protectedPathError } from '../protectedFiles.js';
import { FileAccessRepository } from '../Repositories/FileAccessRepository.js';
import { assertSystemAreaWritable } from '../systemAreas.js';
import { HttpError } from './HttpError.js';
/**
 * Every Files route's authorization: who is calling, and whether their collection role allows
 * the right on a collection, path or file. Members are arrow properties so routes can take them
 * as plain callbacks. Pass a transaction client to check inside a write transaction.
 */
export class FilesAccessGate {
    db;
    records;
    roleGate;
    constructor(db, records = new FileAccessRepository(db), roleGate = new CollectionRoleGate()) {
        this.db = db;
        this.records = records;
        this.roleGate = roleGate;
    }
    identity = (request) => { if (!request.filesIdentity)
        throw new HttpError(401, 'identity required'); return request.filesIdentity; };
    collectionRow = async (collectionId, queryable = this.db) => {
        const row = await this.records.publishedCollection(collectionId, queryable);
        if (!row)
            throw new HttpError(404, 'collection not found');
        return row;
    };
    collectionAccess = async (request, collectionId, queryable = this.db) => {
        return resolveCollectionAccess(queryable, this.identity(request), collectionId);
    };
    requireCollection = async (request, collectionId, right, _allowShared = false, _allowExactFiles = false, queryable = this.db) => {
        const access = await this.collectionAccess(request, collectionId, queryable);
        if (!this.roleGate.allows(access.role, right))
            throw new HttpError(403, 'access denied');
        if (right !== 'view')
            assertSystemAreaWritable(access.collection.system_area);
        return access;
    };
    requirePath = async (request, collectionId, path, right, queryable = this.db) => {
        this.identity(request);
        const access = await this.collectionAccess(request, collectionId, queryable);
        // Every edit/move/delete/upload path funnels through here (requireFile too), so the level is checked here.
        if (!this.roleGate.allows(access.role, right))
            throw new HttpError(403, 'access denied');
        if (isProtectedPath(path) && !(access.collection.system_area === 'logs' && (isAuditLogPath(path) || path === 'audit/vault')))
            throw protectedPathError();
        if (right !== 'view')
            assertSystemAreaWritable(access.collection.system_area);
        return access;
    };
    fileRow = async (fileId, queryable = this.db) => {
        const row = await this.records.file(fileId, queryable);
        if (!row)
            throw new HttpError(404, 'file not found');
        await assertUnprotectedFile(queryable, row);
        return row;
    };
    /** A live share link is an explicit grant, so sharing checks collection rights without the path policy. */
    requireShareFile = async (request, fileId, right, queryable = this.db) => {
        this.identity(request);
        const file = await this.records.file(fileId, queryable);
        if (!file)
            throw new HttpError(404, 'file not found');
        await this.requireCollection(request, file.collection_id, right, false, false, queryable);
        return file;
    };
    requireFile = async (request, fileId, right, queryable = this.db) => {
        const file = await this.fileRow(fileId, queryable);
        await this.requirePath(request, file.collection_id, file.path, right, queryable);
        return file;
    };
    visibleVersion = async (_request, file, requested) => {
        return authorizedVersionId(this.db, file, true, requested);
    };
}
