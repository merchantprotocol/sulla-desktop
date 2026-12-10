// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
/** Physical chunk garbage collection: the file_chunk_gc queue and chunk reference accounting. */
export class ChunkGcRepository {
    db;
    constructor(db) {
        this.db = db;
    }
    async pendingBatch() {
        return this.db.query('SELECT collection_id,chunk_id,audit_id FROM file_chunk_gc ORDER BY requested_at LIMIT 500');
    }
    /** Blocks concurrent version writes so a reference count cannot change under the caller. */
    async lockVersionsTable(client) {
        await client.query('LOCK TABLE file_versions IN SHARE ROW EXCLUSIVE MODE');
    }
    async lockQueued(client, collectionId, chunkId) {
        return (await client.query('SELECT audit_id FROM file_chunk_gc WHERE collection_id=$1 AND chunk_id=$2 FOR UPDATE', [collectionId, chunkId])).rows[0];
    }
    /** Number of distinct versions whose manifest still lists the chunk. */
    async countReferences(client, collectionId, chunkId) {
        return Number((await client.query(`SELECT COUNT(DISTINCT v.id)::int refs FROM file_versions v JOIN manifests m ON m.hash=v.manifest_hash
        WHERE v.chunk_collection_id=$1 AND m.chunk_ids ? $2`, [collectionId, chunkId])).rows[0].refs);
    }
    async setRefcount(client, collectionId, chunkId, refs) {
        await client.query('UPDATE chunks SET refcount=$3 WHERE collection_id=$1 AND id=$2', [collectionId, chunkId, refs]);
    }
    async deleteChunkRow(client, collectionId, chunkId) {
        await client.query('DELETE FROM chunks WHERE collection_id=$1 AND id=$2', [collectionId, chunkId]);
    }
    async dequeue(client, collectionId, chunkId) {
        await client.query('DELETE FROM file_chunk_gc WHERE collection_id=$1 AND chunk_id=$2', [collectionId, chunkId]);
    }
    async queue(client, collectionId, chunkId, auditId) {
        await client.query(`INSERT INTO file_chunk_gc(collection_id,chunk_id,audit_id) VALUES($1,$2,$3) ON CONFLICT(collection_id,chunk_id) DO UPDATE SET audit_id=EXCLUDED.audit_id,requested_at=NOW(),last_error=NULL`, [collectionId, chunkId, auditId]);
    }
    async hasPendingForAudit(queryable, auditId) {
        return Boolean((await queryable.query('SELECT 1 FROM file_chunk_gc WHERE audit_id=$1 LIMIT 1', [auditId])).rowCount);
    }
    /** Sets audit_log.details.physicalChunkGc ('complete' | 'not-required'). */
    async markAuditChunkGc(queryable, auditId, state) {
        await queryable.query(`UPDATE audit_log SET details=jsonb_set(details,'{physicalChunkGc}',to_jsonb($2::text),TRUE) WHERE id=$1`, [auditId, state]);
    }
    async recordError(queryable, collectionId, chunkId, message) {
        await queryable.query('UPDATE file_chunk_gc SET last_error=$3 WHERE collection_id=$1 AND chunk_id=$2', [collectionId, chunkId, message]);
    }
}
