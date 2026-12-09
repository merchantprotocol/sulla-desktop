// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { SearchCleanupRepository } from '../Repositories/SearchCleanupRepository.js';
const BATCH_SIZE = 1_000;
const PAUSE_MS = 50;
const LOCK_KEY = 8_795_143;
const START_DELAY_MS = 5_000;
/** Removes obsolete derived search rows in small, resumable batches. Never throws. */
export class SearchCleanupService {
    db;
    log;
    pause;
    repositoryFor;
    constructor(db, options = {}) {
        this.db = db;
        this.log = options.log ?? console.log;
        this.pause = options.pause ?? (ms => new Promise(resolve => setTimeout(resolve, ms).unref?.()));
        this.repositoryFor = options.repositoryFor ?? (session => new SearchCleanupRepository(session));
    }
    start() {
        setTimeout(() => { void this.run(); }, START_DELAY_MS).unref?.();
    }
    async run() {
        const lock = await this.db.connect();
        const cleanup = this.repositoryFor(lock);
        try {
            if (!await cleanup.tryLock(LOCK_KEY))
                return;
            let total = 0;
            const deletes = [
                (batch) => cleanup.deleteObsoleteChunks(batch),
                (batch) => cleanup.deleteLogsSearchText(batch),
                (batch) => cleanup.deleteObsoleteJobs(batch),
            ];
            for (const remove of deletes)
                for (;;) {
                    const rows = await remove(BATCH_SIZE);
                    if (!rows)
                        break;
                    total += rows;
                    await this.pause(PAUSE_MS);
                }
            this.log(`[FilesSearchCleanup] complete (${total} derived rows removed)`);
        }
        catch (error) {
            this.log(`[FilesSearchCleanup] paused: ${error instanceof Error ? error.message : String(error)}`);
        }
        finally {
            await cleanup.unlock(LOCK_KEY).catch(() => undefined);
            lock.release();
        }
    }
}
