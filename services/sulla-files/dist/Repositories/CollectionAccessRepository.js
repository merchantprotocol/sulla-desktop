// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
/** Collection rows a caller may be granted access to. */
export class CollectionAccessRepository {
    db;
    constructor(db) {
        this.db = db;
    }
    /** A published, non-legacy collection by id. */
    async findAccessible(collectionId) {
        const result = await this.db.query('SELECT * FROM collections WHERE id=$1 AND published=TRUE AND legacy_source=FALSE', [collectionId]);
        return result.rows[0];
    }
}
