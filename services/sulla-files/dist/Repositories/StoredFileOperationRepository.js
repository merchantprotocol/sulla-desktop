// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
/** SQL for legacy (receipt-less) stored move/copy: file rows, copied versions, folders, grants and journal. */
export class StoredFileOperationRepository {
    async copySource(client, versionId) {
        return (await client.query(`SELECT v.*,m.chunk_ids FROM file_versions v JOIN manifests m ON m.hash=v.manifest_hash
    WHERE v.id=$1 AND NOT v.deleted`, [versionId])).rows[0];
    }
    async insertCopy(client, source, targetPath, actor) {
        return (await client.query(`INSERT INTO files(collection_id,path,created_by_type,created_by_id,mime,size,extraction_status)
    VALUES($1,$2,'user',$3,$4,$5,'pending') RETURNING *`, [source.collection_id, targetPath, actor.userId, source.mime, source.size])).rows[0];
    }
    async insertCopyVersion(client, fileId, version, actor, sourcePath) {
        return (await client.query(`INSERT INTO file_versions(file_id,chunk_collection_id,manifest_hash,size,created_by_type,created_by_id,message,device_id)
    VALUES($1,$2,$3,$4,'user',$5,$6,$7) RETURNING id`, [fileId, version.chunk_collection_id, version.manifest_hash, version.size, actor.userId, `Copied from ${sourcePath}`, actor.deviceId || 'server-web'])).rows[0];
    }
    /** Points the copy at its version, references its chunks, journals it and queues indexing. */
    async finishCopy(client, collectionId, fileId, versionId, version) {
        await client.query('UPDATE files SET current_version_id=$2 WHERE id=$1', [fileId, versionId]);
        await client.query('UPDATE chunks SET refcount=refcount+1 WHERE collection_id=$1 AND id=ANY($2::text[])', [version.chunk_collection_id, version.chunk_ids]);
        await client.query("INSERT INTO journal(collection_id,file_id,version_id,op) VALUES($1,$2,$3,'put')", [collectionId, fileId, versionId]);
        await client.query("INSERT INTO file_index_jobs(file_id,version_id,status) VALUES($1,$2,'pending') ON CONFLICT(version_id) DO NOTHING", [fileId, versionId]);
    }
    async lockLive(client, id) {
        return (await client.query('SELECT * FROM files WHERE id=$1 AND deleted_at IS NULL FOR UPDATE', [id])).rows[0];
    }
    /** The folder and every stored folder under it, locked in path order (bounded by the moved subtree). */
    async lockFolderPaths(client, collectionId, path) {
        const rows = await client.query(`SELECT path FROM file_folders WHERE collection_id=$1 AND (path=$2 OR starts_with(path,$2||'/')) ORDER BY path FOR UPDATE`, [collectionId, path]);
        return { rowCount: rows.rowCount ?? 0, rows: rows.rows };
    }
    async folderExists(client, collectionId, path) {
        return Boolean((await client.query('SELECT 1 FROM file_folders WHERE collection_id=$1 AND path=$2 LIMIT 1', [collectionId, path])).rowCount);
    }
    /** Moves the file and its watched custody row to `path`. */
    async move(client, id, path) {
        const result = (await client.query('UPDATE files SET path=$2,updated_at=NOW() WHERE id=$1 RETURNING *', [id, path])).rows[0];
        await client.query('UPDATE watched_folder_state SET path=$2 WHERE file_id=$1', [id, path]);
        return result;
    }
    async journalRename(client, collectionId, fileId, versionId) {
        await client.query("INSERT INTO journal(collection_id,file_id,version_id,op) VALUES($1,$2,$3,'rename')", [collectionId, fileId, versionId]);
    }
    async audit(client, actor, result, action, details) {
        await client.query(`INSERT INTO audit_log(who_type,who_id,device_or_run_id,file_id,version_id,action,details)
        VALUES($1,$2,$3,$4,$5,$6,$7)`, [actor.kind === 'capability' ? 'agent-or-device' : 'user', actor.userId, actor.deviceId || null, result.id, result.current_version_id, action, details]);
    }
    async renameFolder(client, collectionId, from, to) {
        await client.query('UPDATE file_folders SET path=$3,updated_at=NOW() WHERE collection_id=$1 AND path=$2', [collectionId, from, to]);
    }
    /** Re-roots stars, folder grants and folder public links under a moved folder. */
    async moveFolderReferences(client, collectionId, from, to) {
        for (const table of ['file_stars', 'folder_shares', 'file_share_links'])
            await client.query(`UPDATE ${table} SET folder_path=$3||substr(folder_path,length($2)+1) WHERE collection_id=$1 AND folder_path IS NOT NULL AND (folder_path=$2 OR starts_with(folder_path,$2||'/'))`, [collectionId, from, to]);
    }
}
