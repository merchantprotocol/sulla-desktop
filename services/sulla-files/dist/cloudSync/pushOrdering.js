// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
/**
 * Guarantees the uploader never publishes a manifest whose parentFolderId Cloud has
 * not committed. Other devices fail a whole pull on an unknown parent
 * ("namespace parent folder is unavailable"), and web shows such items as orphans.
 *
 * - Parent known locally but not in Cloud: upload the top-most uncommitted ancestor
 *   first. Its journalSeq is pinned to the current cursor so committing it can never
 *   move the cursor past the child that is still waiting.
 * - Parent unknown (a nested path with no folder identity): hold the child. It is
 *   never silently re-parented to the collection root.
 */
export class CloudPushOrdering {
    store;
    static maxSteps = 64;
    constructor(store) {
        this.store = store;
    }
    async next(collectionId, cursor) {
        for (let step = 0; step < CloudPushOrdering.maxSteps; step++) {
            const first = await this.store.nextPushCandidate(collectionId, cursor);
            if (!first)
                return null;
            const ready = await this.resolve(collectionId, cursor, first);
            if (ready)
                return ready;
        }
        return null;
    }
    /** The candidate to upload now for `first`, or null after holding it. */
    async resolve(collectionId, cursor, first) {
        let current = first;
        const seen = new Set([first.fileId]);
        for (let depth = 0; depth < CloudPushOrdering.maxSteps; depth++) {
            if (current.deleted || !current.namespace || !current.path.includes('/'))
                return current;
            const parentId = current.namespace.parentFolderId;
            if (!parentId)
                return this.holdChain(collectionId, first, current, 'parent-unavailable');
            if (await this.store.isFolderCommitted(collectionId, parentId))
                return current;
            if (seen.has(parentId))
                return this.holdChain(collectionId, first, current, 'parent-cycle');
            seen.add(parentId);
            const parent = await this.store.folderCandidate(collectionId, parentId);
            if (!parent)
                return this.holdChain(collectionId, first, current, 'parent-unavailable');
            current = { ...parent, journalSeq: Math.min(parent.journalSeq, cursor) };
        }
        return this.holdChain(collectionId, first, current, 'parent-too-deep');
    }
    async holdChain(collectionId, first, current, reason) {
        await this.store.hold(collectionId, first, reason);
        if (current.versionId !== first.versionId)
            await this.store.hold(collectionId, current, reason);
        return null;
    }
}
