// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
/** Files-mount write statements (moved verbatim from app.ts); transactional ones take the caller's client. */
export class FuseWriteRepository {
    db;
    constructor(db) {
        this.db = db;
    }
    /** A trashed file still holding (collection, path), locked so a create can revive it. */
    async lockTrashedAt(client, collectionId, path) {
        return (await client.query('SELECT id,current_version_id FROM files WHERE collection_id=$1 AND path=$2 AND deleted_at IS NOT NULL FOR UPDATE', [collectionId, path])).rows[0];
    }
    async describeNewFolders(client, collectionId, paths, description) {
        await client.query(`UPDATE file_folders SET description=$3,metadata_revision=metadata_revision+1,updated_at=NOW() WHERE collection_id=$1 AND path=ANY($2::text[]) AND description IS NULL AND deleted_at IS NULL`, [collectionId, paths, description]);
    }
    async folderHasLiveFiles(client, collectionId, folderPath) {
        return Boolean((await client.query(`SELECT 1 FROM files WHERE collection_id=$1 AND deleted_at IS NULL AND (path=$2 OR starts_with(path,$2||'/')) LIMIT 1`, [collectionId, folderPath])).rowCount);
    }
    async deleteFolderTree(client, collectionId, folderPath) {
        await client.query(`DELETE FROM file_folders WHERE collection_id=$1 AND (path=$2 OR starts_with(path,$2||'/'))`, [collectionId, folderPath]);
    }
    /** A live version of the file, read before a mount write (outside any transaction). */
    async liveVersion(versionId, fileId) {
        return (await this.db.query('SELECT id,parent_version_id FROM file_versions WHERE id=$1 AND file_id=$2 AND NOT deleted', [versionId, fileId])).rows[0];
    }
    async lockReplacementFiles(client, fileIds) {
        await client.query('SELECT id FROM files WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [fileIds]);
    }
    async trash(client, fileId) {
        await client.query('UPDATE files SET deleted_at=NOW(),updated_at=NOW() WHERE id=$1', [fileId]);
    }
}
