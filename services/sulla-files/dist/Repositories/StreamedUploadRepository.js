// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
/**
 * The metadata a streamed upload commits: manifest, chunk rows, the file and its new version,
 * refcounts, journal and audit. Every method runs on the caller's transaction client, which
 * holds BEGIN and the namespace lock.
 */
export class StreamedUploadRepository {
    /** Inserts the manifest; false when one with this hash already exists. */
    async insertManifest(client, hash, chunkIds, totalSize) {
        return Boolean((await client.query('INSERT INTO manifests(hash,chunk_ids,total_size) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING hash', [hash, JSON.stringify(chunkIds), totalSize])).rowCount);
    }
    async findManifest(client, hash) {
        return (await client.query('SELECT chunk_ids,total_size FROM manifests WHERE hash=$1', [hash])).rows[0];
    }
    /** Inserts the chunk row with refcount 0; false when the row already exists. */
    async insertChunk(client, collectionId, chunk, location) {
        return Boolean((await client.query(`INSERT INTO chunks(collection_id,id,size,stored_size,location,refcount)
    VALUES($1,$2,$3,$4,$5,0) ON CONFLICT DO NOTHING RETURNING id`, [collectionId, chunk.id, chunk.size, chunk.storedSize, location])).rowCount);
    }
    async findChunk(client, collectionId, id) {
        return (await client.query('SELECT size,stored_size,location FROM chunks WHERE collection_id=$1 AND id=$2', [collectionId, id])).rows[0];
    }
    async updateFile(client, fileId, collectionId, path, expectedVersionId, mime, size) {
        return (await client.query(`UPDATE files SET mime=$5,size=$6,updated_at=NOW() WHERE id=$1 AND collection_id=$2 AND path=$3 AND current_version_id=$4 AND deleted_at IS NULL RETURNING *`, [fileId, collectionId, path, expectedVersionId, mime, size])).rows[0];
    }
    async insertFile(client, row) {
        return (await client.query(`INSERT INTO files(collection_id,path,created_by_type,created_by_id,mime,size)
      VALUES($1,$2,$3,$4,$5,$6) RETURNING *`, [row.collectionId, row.path, row.createdByType, row.createdById, row.mime, row.size])).rows[0];
    }
    async insertVersion(client, row) {
        return (await client.query(`INSERT INTO file_versions(file_id,chunk_collection_id,parent_version_id,manifest_hash,size,created_by_type,created_by_id,message,device_id,base_server_version_id,publication_status)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$3,$10) RETURNING *`, [row.fileId, row.collectionId, row.parentVersionId, row.manifestHash, row.size, row.createdByType, row.createdById, row.message, row.deviceId, row.publicationStatus])).rows[0];
    }
    async setCurrentVersion(client, fileId, versionId) {
        await client.query('UPDATE files SET current_version_id=$2 WHERE id=$1', [fileId, versionId]);
    }
    async incrementRefcounts(client, collectionId, chunkIds) {
        await client.query('UPDATE chunks SET refcount=refcount+1 WHERE collection_id=$1 AND id=ANY($2::text[])', [collectionId, chunkIds]);
    }
    async journalPut(client, collectionId, fileId, versionId) {
        await client.query("INSERT INTO journal(collection_id,file_id,version_id,op) VALUES($1,$2,$3,'put')", [collectionId, fileId, versionId]);
    }
    async audit(client, row) {
        await client.query(`INSERT INTO audit_log(who_type,who_id,device_or_run_id,file_id,version_id,action,details)
    VALUES($1,$2,$3,$4,$5,$6,$7)`, [row.whoType, row.whoId, row.deviceId, row.fileId, row.versionId, row.action, { path: row.path }]);
    }
}
