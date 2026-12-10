// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
/** Single-row lookups every Files access check starts from. Pass a transaction client to read inside it. */
export class FileAccessRepository {
    db;
    constructor(db) {
        this.db = db;
    }
    /** A published, non-legacy collection, or undefined. */
    async publishedCollection(collectionId, queryable = this.db) {
        return (await queryable.query('SELECT * FROM collections WHERE id=$1 AND published=TRUE AND legacy_source=FALSE', [collectionId])).rows[0];
    }
    async file(fileId, queryable = this.db) {
        return (await queryable.query('SELECT * FROM files WHERE id=$1', [fileId])).rows[0];
    }
}
