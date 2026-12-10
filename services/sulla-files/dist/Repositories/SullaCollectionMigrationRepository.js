// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
/**
 * SQL for the one-time Sulla-collection merge and the stray bundled-Docs cleanup. Pool reads take
 * the constructor's pool; per-row moves run on the transaction's client.
 */
export class SullaCollectionMigrationRepository {
    db;
    // The home collection backs the default Files root. A folder tracked from the Mac is never home,
    // even when it happens to have an empty explorer path or no collection is flagged default yet.
    static homeQuery = `SELECT c.* FROM collections c LEFT JOIN file_roots r ON r.collection_id=c.id
  WHERE c.owner_user_id=$1 AND c.published=TRUE AND c.legacy_source=FALSE AND c.system_area IS NULL
    AND (r.id IS NULL OR r.id='default')
  ORDER BY (r.id='default') DESC NULLS LAST,EXISTS(SELECT 1 FROM collection_acl a WHERE a.collection_id=c.id AND a.principal_type='user' AND a.principal_id=$1 AND a.role='manage') DESC,c.is_default DESC,c.created_at LIMIT 1`;
    constructor(db) {
        this.db = db;
    }
    async findSullaCollection() {
        return (await this.db.query("SELECT * FROM collections WHERE system_area='sulla' LIMIT 1")).rows[0];
    }
    async findHome(ownerUserId) {
        return (await this.db.query(SullaCollectionMigrationRepository.homeQuery, [ownerUserId])).rows[0];
    }
    /** Records where each migrated folder went, so a resumed run keeps files under the same (renamed) parent. */
    async ensurePathTable() {
        await this.db.query(`CREATE TABLE IF NOT EXISTS sulla_collection_migration_paths(source_collection_id UUID NOT NULL,source_path TEXT NOT NULL,target_path TEXT NOT NULL,PRIMARY KEY(source_collection_id,source_path))`);
    }
    /** Parents first. Unbounded by design: one-time migration of the retired Sulla collection, moved row by row. */
    async folderIds(collectionId) {
        return (await this.db.query('SELECT id FROM file_folders WHERE collection_id=$1 ORDER BY length(path),path', [collectionId])).rows;
    }
    async fileIds(collectionId) {
        return (await this.db.query('SELECT id FROM files WHERE collection_id=$1 ORDER BY created_at,id', [collectionId])).rows;
    }
    async remainingRows(collectionId) {
        return Number((await this.db.query(`SELECT (SELECT count(*) FROM files WHERE collection_id=$1)+(SELECT count(*) FROM file_folders WHERE collection_id=$1) AS n`, [collectionId])).rows[0].n);
    }
    async retire(collectionId) {
        await this.db.query("UPDATE collections SET explorer_path='.sulla-retired' WHERE id=$1", [collectionId]);
    }
    /** Both collections' namespace gates, in id order so concurrent moves cannot deadlock. */
    async lockNamespaces(client, collectionIds) {
        for (const id of [...collectionIds].sort())
            await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['stored-namespace:' + id]);
    }
    async lockRow(client, kind, id) {
        const table = kind === 'folder' ? 'file_folders' : 'files';
        return (await client.query(`SELECT * FROM ${table} WHERE id=$1 FOR UPDATE`, [id])).rows[0];
    }
    async recordedTarget(client, sourceCollectionId, sourcePath) {
        return (await client.query('SELECT target_path FROM sulla_collection_migration_paths WHERE source_collection_id=$1 AND source_path=$2', [sourceCollectionId, sourcePath])).rows[0]?.target_path;
    }
    /** The deepest already-migrated folder above `path`. */
    async nearestMigratedParent(client, sourceCollectionId, path) {
        return (await client.query(`SELECT source_path,target_path FROM sulla_collection_migration_paths WHERE source_collection_id=$1
        AND starts_with($2,source_path||'/') ORDER BY length(source_path) DESC LIMIT 1`, [sourceCollectionId, path])).rows[0];
    }
    async isOccupied(client, collectionId, path) {
        return Boolean((await client.query(`SELECT 1 FROM files WHERE collection_id=$1 AND path=$2
    UNION ALL SELECT 1 FROM file_folders WHERE collection_id=$1 AND path=$2 LIMIT 1`, [collectionId, path])).rowCount);
    }
    async recordTarget(client, sourceCollectionId, sourcePath, targetPath) {
        await client.query('INSERT INTO sulla_collection_migration_paths(source_collection_id,source_path,target_path) VALUES($1,$2,$3) ON CONFLICT(source_collection_id,source_path) DO UPDATE SET target_path=EXCLUDED.target_path', [sourceCollectionId, sourcePath, targetPath]);
    }
    /** Drop stale routes below a remapped source folder; never modify the old destination rows. */
    async clearDescendantTargets(client, sourceCollectionId, sourcePath) {
        await client.query("DELETE FROM sulla_collection_migration_paths WHERE source_collection_id=$1 AND starts_with(source_path,$2||'/')", [sourceCollectionId, sourcePath]);
    }
    async moveRow(client, kind, id, collectionId, path) {
        const table = kind === 'folder' ? 'file_folders' : 'files';
        await client.query(`UPDATE ${table} SET collection_id=$2,path=$3 WHERE id=$1`, [id, collectionId, path]);
    }
    async journalRename(client, collectionId, fileId, versionId) {
        await client.query('INSERT INTO journal(collection_id,file_id,version_id,op) VALUES($1,$2,$3,$4)', [collectionId, fileId, versionId, 'rename']);
    }
    async auditMove(client, userId, fileId, versionId, details) {
        await client.query(`INSERT INTO audit_log(who_type,who_id,device_or_run_id,file_id,version_id,action,details) VALUES('user',$1,'sulla-files-migration',$2,$3,'sulla-collection-migration',$4)`, [userId, fileId, versionId, details]);
    }
    /** Docs/ files in tracked (non-default) roots that never came from the Mac. Unbounded by design: one-time cleanup, trashed row by row. */
    async strayDocs() {
        return (await this.db.query(`SELECT f.id,f.collection_id,f.path,f.current_version_id FROM files f
    JOIN file_roots r ON r.collection_id=f.collection_id AND r.id<>'default'
    WHERE f.deleted_at IS NULL AND f.created_by_type='user' AND starts_with(f.path,'Docs/')
      AND NOT EXISTS(SELECT 1 FROM watched_folder_state w WHERE w.file_id=f.id)`)).rows;
    }
    async lockFileState(client, fileId) {
        return (await client.query('SELECT current_version_id,deleted_at FROM files WHERE id=$1 FOR UPDATE', [fileId])).rows[0];
    }
    /** Writes the delete version, makes it current, journals and audits it. */
    async trashStrayDoc(client, row, currentVersionId, userId, deviceId) {
        const version = (await client.query(`INSERT INTO file_versions(file_id,chunk_collection_id,parent_version_id,manifest_hash,size,deleted,created_by_type,created_by_id,message,device_id,base_server_version_id)
        VALUES($1,$2,$3,NULL,0,TRUE,'user',$4,'Moved to Trash: bundled Docs do not belong in a tracked folder',$5,$3) RETURNING id`, [row.id, row.collection_id, currentVersionId, userId, deviceId])).rows[0];
        await client.query('UPDATE files SET current_version_id=$2,deleted_at=NOW(),updated_at=NOW() WHERE id=$1', [row.id, version.id]);
        await client.query("INSERT INTO journal(collection_id,file_id,version_id,op) VALUES($1,$2,$3,'delete')", [row.collection_id, row.id, version.id]);
        await client.query(`INSERT INTO audit_log(who_type,who_id,device_or_run_id,file_id,version_id,action,details) VALUES('user',$1,'sulla-files-migration',$2,$3,'stray-docs-trashed',$4)`, [userId, row.id, version.id, { path: row.path, collectionId: row.collection_id }]);
    }
}
