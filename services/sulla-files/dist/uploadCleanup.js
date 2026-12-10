// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { UploadIntentRepository } from './Repositories/UploadIntentRepository.js';
const STALE_UPLOAD_AGE = '1 hour';
/** An upload's lifecycle: begin an intent, record each chunk before publishing its blob, complete. */
export class UploadIntentService {
    intents;
    constructor(intents) {
        this.intents = intents;
    }
    begin(id, collectionId) { return this.intents.begin(id, collectionId); }
    async publishChunk(uploadId, chunkId, publish) {
        if (!await this.intents.addChunk(uploadId, chunkId))
            throw new Error('Upload cleanup intent is unavailable');
        await publish();
    }
    complete(id) { return this.intents.complete(id); }
}
/**
 * Deletes chunk blobs left by uploads that never completed.
 *
 * This is destructive only at service startup, before createApp().listen(), keyring
 * initialization, LocalFilesManager construction, or indexing. It must not be scheduled
 * while any Store publisher can be active. Stale work is claimed durably before blobs are
 * deleted: a crashed cleanup remains resumable, while a request that resumes after the
 * deadline cannot publish.
 */
export class StaleUploadCleaner {
    intents;
    store;
    log;
    staleAge;
    constructor(intents, store, log = console, staleAge = STALE_UPLOAD_AGE) {
        this.intents = intents;
        this.store = store;
        this.log = log;
        this.staleAge = staleAge;
    }
    async run() {
        let cleaned = 0;
        for (const intent of await this.intents.claimStale(this.staleAge)) {
            const chunkIds = Array.isArray(intent.chunk_ids) ? [...new Set(intent.chunk_ids.filter((id) => typeof id === 'string'))] : [];
            for (const chunkId of chunkIds) {
                const state = await this.intents.chunkState(intent.collection_id, chunkId, this.staleAge);
                if (state?.registered || state?.active)
                    continue;
                // A blob some version's manifest names is user content even without its `chunks` row (a write
                // whose row was lost on retry, repairable by files_fsck). Deleting it would make that loss permanent.
                if (await this.intents.referencedByVersion(intent.collection_id, chunkId)) {
                    this.log.warn(`[SullaFiles] kept chunk ${chunkId} of a stale upload: a version references it but its chunks row is missing (run files_fsck)`);
                    continue;
                }
                await this.store.delete(intent.collection_id, chunkId);
            }
            await this.intents.deleteClaimed(intent.id);
            cleaned++;
        }
        return cleaned;
    }
}
// Function exports kept for app.ts and index.ts (outside this slice); they build the classes per call.
export function beginUploadIntent(db, id, collectionId) {
    return new UploadIntentService(new UploadIntentRepository(db)).begin(id, collectionId);
}
export function completeUploadIntent(db, id) {
    return new UploadIntentService(new UploadIntentRepository(db)).complete(id);
}
export function cleanupStaleUploads(db, store) {
    return new StaleUploadCleaner(new UploadIntentRepository(db), store).run();
}
