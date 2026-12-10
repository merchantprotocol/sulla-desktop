// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
/**
 * Owner-visible, read-only preview of Cloud folder coverage plus the additive backfill.
 * The preview logs counts only (no names or paths). The backfill only queues folders
 * that were never uploaded; it never rewrites local ids, paths or version history.
 */
export class CloudFolderCoverage {
    store;
    log;
    constructor(store, log) {
        this.store = store;
        this.log = log;
    }
    async preview(collectionIds) {
        const ids = collectionIds ?? await this.store.enabledCollectionIds();
        const counts = { collections: ids.length, ...await this.store.counts(ids) };
        this.log(`[SullaFiles] cloud folder coverage preview: collections=${counts.collections} liveFolders=${counts.liveFolders} `
            + `foldersMissingFromCloud=${counts.foldersMissingFromCloud} childrenOfUncommittedParents=${counts.childrenOfUncommittedParents}`);
        return counts;
    }
    async backfill(collectionIds) {
        const ids = collectionIds ?? await this.store.enabledCollectionIds();
        let journaled = 0;
        for (const id of ids)
            journaled += await this.store.journalMissingFolders(id);
        if (journaled)
            this.log(`[SullaFiles] cloud folder backfill queued ${journaled} folder(s) Cloud never received`);
        return journaled;
    }
    /** Startup: report what is missing, then queue only what was never uploaded. */
    async previewAndBackfill(collectionIds) {
        const ids = collectionIds ?? await this.store.enabledCollectionIds();
        const preview = await this.preview(ids);
        const journaled = preview.foldersMissingFromCloud ? await this.backfill(ids) : 0;
        return { preview, journaled };
    }
}
