// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { ChunkCacheRepository } from '../Repositories/ChunkCacheRepository.js';
export class ChunkAccessTracker {
    flushMs;
    maxPending;
    cache;
    pending = new Map();
    timer;
    constructor(db, flushMs = 1_000, maxPending = 1_000, cache = new ChunkCacheRepository(db)) {
        this.flushMs = flushMs;
        this.maxPending = maxPending;
        this.cache = cache;
    }
    get pendingSize() { return this.pending.size; }
    record(collectionId, chunkId) {
        const key = `${collectionId}:${chunkId}`;
        if (!this.pending.has(key) && this.pending.size >= this.maxPending)
            void this.flush().catch(() => undefined);
        if (this.pending.size < this.maxPending || this.pending.has(key))
            this.pending.set(key, { collectionId, chunkId });
        this.timer ??= setTimeout(() => void this.flush().catch(() => undefined), this.flushMs);
        this.timer.unref();
    }
    async flush() {
        if (this.timer)
            clearTimeout(this.timer);
        this.timer = undefined;
        const entries = [...this.pending.values()];
        this.pending.clear();
        if (!entries.length)
            return;
        await this.cache.recordAccess(entries);
    }
    stop() { return this.flush(); }
}
