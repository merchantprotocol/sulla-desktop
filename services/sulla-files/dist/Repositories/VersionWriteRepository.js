// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
/**
 * The metadata statements of one version write (moved verbatim from app.ts insertVersion).
 * Every method runs on the caller's transaction client; chunk content is staged before it opens.
 */
export class VersionWriteRepository {
    async recordManifest(client, hash, chunkIds, totalSize) {
        await client.query('INSERT INTO manifests(hash,chunk_ids,total_size) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [hash, JSON.stringify(chunkIds), totalSize]);
    }
    async recordChunk(client, collectionId, chunk) {
        await client.query(`INSERT INTO chunks(collection_id,id,size,stored_size,location,refcount) VALUES($1,$2,$3,$4,$5,0) ON CONFLICT(collection_id,id) DO UPDATE SET size=EXCLUDED.size,stored_size=EXCLUDED.stored_size`, [collectionId, chunk.id, chunk.size, chunk.storedSize, `chunks/${collectionId}/${chunk.id}`]);
    }
    async lockFile(client, fileId) {
        return (await client.query('SELECT * FROM files WHERE id=$1 FOR UPDATE', [fileId])).rows[0];
    }
    async createFileWithId(client, fileId, collectionId, path, createdByType, createdById, mime, size) {
        return (await client.query(`INSERT INTO files(id,collection_id,path,created_by_type,created_by_id,mime,size)
          VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`, [fileId, collectionId, path, createdByType, createdById, mime, size])).rows[0];
    }
    async reviveFile(client, fileId, path, mime, size) {
        await client.query('UPDATE files SET path=$2,mime=$3,size=$4,deleted_at=NULL,updated_at=NOW() WHERE id=$1', [fileId, path, mime, size]);
    }
    async createFile(client, collectionId, path, createdByType, createdById, mime, size) {
        return (await client.query(`INSERT INTO files(collection_id,path,created_by_type,created_by_id,mime,size) VALUES($1,$2,$3,$4,$5,$6) RETURNING *`, [collectionId, path, createdByType, createdById, mime, size])).rows[0];
    }
    async insertVersion(client, row) {
        return (await client.query(`INSERT INTO file_versions(id,file_id,chunk_collection_id,parent_version_id,manifest_hash,size,created_by_type,created_by_id,message,device_id,base_server_version_id,publication_status)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$4,$11) RETURNING *`, [row.id, row.fileId, row.collectionId, row.parentVersionId, row.manifestHash, row.size, row.createdByType, row.createdById, row.message, row.deviceId, row.publicationStatus])).rows[0];
    }
    async setCurrentVersion(client, fileId, versionId) {
        await client.query('UPDATE files SET current_version_id=$2 WHERE id=$1', [fileId, versionId]);
    }
    async auditDraftWrite(client, whoType, whoId, deviceId, fileId, versionId, details) {
        await client.query(`INSERT INTO audit_log(who_type,who_id,device_or_run_id,file_id,version_id,action,details) VALUES($1,$2,$3,$4,$5,'draft-write',$6)`, [whoType, whoId, deviceId, fileId, versionId, details]);
    }
    async referenceChunks(client, collectionId, chunkIds) {
        await client.query('UPDATE chunks SET refcount=refcount+1 WHERE collection_id=$1 AND id=ANY($2::text[])', [collectionId, chunkIds]);
    }
    async journalPut(client, collectionId, fileId, versionId) {
        await client.query("INSERT INTO journal(collection_id,file_id,version_id,op) VALUES($1,$2,$3,'put')", [collectionId, fileId, versionId]);
    }
}
