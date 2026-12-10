// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
/**
 * Drops a retired system collection once nothing of it is left: no files (a retained file keeps
 * it), no pending chunk cleanup and no version elsewhere that reads its chunks. Its remaining
 * chunk blobs are deleted first, then the row (keys, ACL, chunk rows and the rest cascade).
 * Only rows of the named retired areas are ever touched. Safe to run on every start.
 */
export class RetiredSystemAreaCleaner {
    repository;
    transactions;
    deleteChunk;
    drainChunkGc;
    log;
    /** System areas Files no longer has. Migration 053 purged their files; this drops the empty collection rows. */
    static retiredAreas = Object.freeze(['training-data']);
    static maxDrainRounds = 40;
    constructor(repository, transactions, deleteChunk, drainChunkGc, log = console.log) {
        this.repository = repository;
        this.transactions = transactions;
        this.deleteChunk = deleteChunk;
        this.drainChunkGc = drainChunkGc;
        this.log = log;
    }
    async retire() {
        for (const area of RetiredSystemAreaCleaner.retiredAreas) {
            const id = await this.repository.findCollectionId(area);
            if (id === undefined)
                continue;
            await this.drainPendingChunks(id);
            try {
                const outcome = await this.transactions.run('retired-system-area', client => this.dropIfEmpty(client, id, area));
                if (outcome.kind === 'kept') {
                    const { blockers } = outcome;
                    this.log(`[SullaFiles] retired ${area} collection kept for now (files=${blockers.files} pendingChunks=${blockers.gc} versions=${blockers.versions})`);
                }
                else if (outcome.kind === 'removed') {
                    this.log(`[SullaFiles] removed the retired ${area} collection (${outcome.chunks} chunk blobs deleted)`);
                }
            }
            catch (error) {
                this.log(`[SullaFiles] retired ${area} collection cleanup paused: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
    }
    /** Runs `retire` once, ten seconds after start, without holding the process open. */
    schedule(delayMs = 10_000) {
        setTimeout(() => { void this.retire(); }, delayMs).unref?.();
    }
    async drainPendingChunks(id) {
        for (let round = 0, before = await this.repository.pendingChunkGc(id); before > 0 && round < RetiredSystemAreaCleaner.maxDrainRounds; round++) {
            await this.drainChunkGc();
            const after = await this.repository.pendingChunkGc(id);
            if (after >= before)
                break; // failing deletes; retried on the next start
            before = after;
        }
    }
    async dropIfEmpty(client, id, area) {
        await this.repository.lockVersions(client);
        if (!await this.repository.lockCollection(client, id, area))
            return { kind: 'gone' };
        const blockers = await this.repository.blockers(client, id);
        if (blockers.files || blockers.gc || blockers.versions)
            return { kind: 'kept', blockers };
        const chunks = await this.repository.chunkIds(client, id);
        for (const chunk of chunks)
            await this.deleteChunk(id, chunk);
        await this.repository.deleteCollection(client, id, area);
        return { kind: 'removed', chunks: chunks.length };
    }
}
