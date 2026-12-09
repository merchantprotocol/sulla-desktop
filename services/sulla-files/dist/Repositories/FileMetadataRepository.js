// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { LikePattern } from '../LikePattern.js';
/** Free-form metadata on files and folders, with its revision and per-key audit (SQL moved verbatim from app.ts). */
export class FileMetadataRepository {
    db;
    constructor(db) {
        this.db = db;
    }
    async liveFileAt(queryable, collectionId, path) {
        return (await queryable.query('SELECT * FROM files WHERE collection_id=$1 AND path=$2 AND deleted_at IS NULL', [collectionId, path])).rows[0];
    }
    async liveFolderAt(queryable, collectionId, path) {
        return (await queryable.query('SELECT * FROM file_folders WHERE collection_id=$1 AND path=$2 AND deleted_at IS NULL', [collectionId, path])).rows[0];
    }
    async setFolderMetadata(client, table, id, metadata, description, namingHint) {
        await client.query(`UPDATE ${table} SET metadata=$2,description=$3,naming_hint=$4,metadata_revision=metadata_revision+1,updated_at=NOW() WHERE id=$1`, [id, metadata, description, namingHint]);
    }
    async setMetadata(client, table, id, metadata) {
        await client.query(`UPDATE ${table} SET metadata=$2,metadata_revision=metadata_revision+1,updated_at=NOW() WHERE id=$1`, [id, metadata]);
    }
    async lockRow(client, table, id) {
        await client.query(`SELECT id FROM ${table} WHERE id=$1 FOR UPDATE`, [id]);
    }
    async row(client, table, id) {
        return (await client.query(`SELECT * FROM ${table} WHERE id=$1`, [id])).rows[0];
    }
    async auditChange(client, whoType, whoId, deviceOrRunId, fileId, details) {
        await client.query(`INSERT INTO audit_log(who_type,who_id,device_or_run_id,file_id,action,details) VALUES($1,$2,$3,$4,'metadata-set',$5)`, [whoType, whoId, deviceOrRunId, fileId, details]);
    }
    /** Metadata of the direct child files of one folder (only files that carry any). */
    async childFileMetadata(collectionId, prefix) {
        return (await this.db.query(`SELECT path,metadata,metadata_revision FROM files WHERE collection_id=$1 AND deleted_at IS NULL AND path LIKE $2 ESCAPE '\\' AND position('/' in substring(path from $3::int))=0 AND metadata<>'{}'::jsonb`, [collectionId, LikePattern.prefix(prefix), prefix.length + 1])).rows;
    }
}
