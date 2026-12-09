// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
/** Finds live files and folders by collection path: mounted-path resolution and move/copy selections. */
export class FileLocatorRepository {
    db;
    constructor(db) {
        this.db = db;
    }
    /** Every published native collection, the default first. */
    async publishedCollections() {
        return (await this.db.query(`SELECT id,name,explorer_path,is_default FROM collections WHERE published=TRUE AND legacy_source=FALSE ORDER BY is_default DESC`)).rows;
    }
    async liveFileId(collectionId, path) {
        return (await this.db.query('SELECT id FROM files WHERE collection_id=$1 AND path=$2 AND deleted_at IS NULL', [collectionId, path])).rows[0]?.id;
    }
    async liveFolderExists(collectionId, path) {
        return ((await this.db.query('SELECT 1 FROM file_folders WHERE collection_id=$1 AND path=$2 AND deleted_at IS NULL', [collectionId, path])).rowCount ?? 0) > 0;
    }
    /** The live files at or under a folder path, in path order (a move/copy selection). */
    async liveSubtreeFiles(collectionId, folderPath) {
        return (await this.db.query(`SELECT * FROM files WHERE collection_id=$1 AND deleted_at IS NULL AND (path=$2 OR starts_with(path,$2||'/')) ORDER BY path`, [collectionId, folderPath])).rows;
    }
}
