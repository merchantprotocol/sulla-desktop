// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { ChunkAccessTracker } from './access.js';
import { ChunkCacheEvictor } from './evictor.js';
import { ChunkHydrator } from './hydrator.js';
import { Store } from '../store.js';
import { ChunkCacheRepository } from '../Repositories/ChunkCacheRepository.js';
export class CachingStore extends Store {
    options;
    access;
    hydrator;
    evictor;
    cache;
    timer;
    lastWriteEviction = 0;
    constructor(options) {
        super(options.root);
        this.options = options;
        this.cache = new ChunkCacheRepository(options.db);
        this.access = new ChunkAccessTracker(options.db, undefined, undefined, this.cache);
        this.hydrator = new ChunkHydrator(this.cache, this, options.keyring, options.source);
        this.evictor = new ChunkCacheEvictor(this.cache, this, options.root, options.source);
    }
    async start() {
        await this.recover();
        this.timer = setInterval(() => void this.evictor.run().catch(() => undefined), this.options.intervalMs ?? 60_000);
        this.timer.unref();
        void this.evictor.run().catch(() => undefined);
    }
    async recover() {
        for (const row of await this.cache.interruptedEvictions()) {
            const state = await super.has(row.collection_id, row.chunk_id) ? 'resident' : 'evicted';
            await this.cache.settleInterrupted(row.collection_id, row.chunk_id, state);
        }
    }
    async get(collectionId, id) {
        let value;
        try {
            value = await super.get(collectionId, id);
        }
        catch (error) {
            if (error?.code !== 'ENOENT')
                throw error;
            value = await this.hydrator.hydrate(collectionId, id);
        }
        this.access.record(collectionId, id);
        return value;
    }
    async getBounded(collectionId, id, maxBytes, expectedBytes) {
        try {
            const value = await super.getBounded(collectionId, id, maxBytes, expectedBytes);
            this.access.record(collectionId, id);
            return value;
        }
        catch (error) {
            if (error?.code !== 'ENOENT')
                throw error;
            await this.hydrator.hydrate(collectionId, id);
            const value = await super.getBounded(collectionId, id, maxBytes, expectedBytes);
            this.access.record(collectionId, id);
            return value;
        }
    }
    async put(collectionId, id, bytes) {
        const created = await super.put(collectionId, id, bytes);
        await this.cache.upsertResident(collectionId, id, bytes.byteLength);
        // The eviction pass sums the whole cache table, so running it on every write made each
        // write O(cached chunks). The 60s timer still bounds the cache; writes only nudge it at most every 30s.
        if (Date.now() - this.lastWriteEviction >= 30_000) {
            this.lastWriteEviction = Date.now();
            void this.evictor.run().catch(() => undefined);
        }
        return created;
    }
    async recordResident(client, collectionId, id, storedBytes) {
        await this.cache.upsertResidentIn(client, collectionId, id, storedBytes);
    }
    async putStaged(collectionId, id, bytes) { return super.put(collectionId, id, bytes); }
    async stop() { if (this.timer)
        clearInterval(this.timer); await this.access.stop(); }
}
export function createChunkStore(options) {
    return options.source ? new CachingStore(options) : new Store(options.root);
}
