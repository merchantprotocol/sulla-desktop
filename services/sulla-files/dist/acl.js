// Copyright © 2026 Merchant Protocol, LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
import { CollectionAccessRepository } from './Repositories/CollectionAccessRepository.js';
export const ROLE_LEVEL = { view: 1, edit: 2, manage: 3 };
/** Compares a caller's collection role with the level an action needs; an unknown role or right is refused. */
export class CollectionRoleGate {
    allows(role, right) {
        if (!role || !Object.hasOwn(ROLE_LEVEL, role) || !Object.hasOwn(ROLE_LEVEL, right))
            return false;
        return ROLE_LEVEL[role] >= ROLE_LEVEL[right];
    }
}
/** Resolves what a caller may do in a collection. Today every published, non-legacy collection is the owner's: manage. */
export class CollectionAccessResolver {
    collections;
    constructor(collections) {
        this.collections = collections;
    }
    async resolve(actor, collectionId) {
        const collection = await this.collections.findAccessible(collectionId);
        if (!collection)
            throw Object.assign(new Error('collection not found'), { status: 404 });
        if (collection.workspace_scope === 'organization') {
            if (!collection.org_collection_enrolled || collection.owner_user_id !== actor.userId || collection.org_collection_level === 'none')
                throw Object.assign(new Error('access denied'), { status: 403 });
            if (actor.agentId || actor.jobId) {
                if (actor.collectionId && actor.collectionId !== collectionId)
                    throw Object.assign(new Error('agent collection policy denied access'), { status: 403 });
                const role = collection.org_collection_level === 'manage' ? 'edit' : collection.org_collection_level;
                return { role, paths: [], files: [], collection };
            }
            return { role: collection.org_collection_level, paths: [], files: [], collection };
        }
        return { role: 'manage', paths: [], files: [], collection };
    }
}
/** Delegating shim for app.ts: builds the resolver from the passed-in pool or transaction client. */
export function resolveCollectionAccess(db, actor, collectionId) {
    return new CollectionAccessResolver(new CollectionAccessRepository(db)).resolve(actor, collectionId);
}
