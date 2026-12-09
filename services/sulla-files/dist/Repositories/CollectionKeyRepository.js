// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
/**
 * files_collection_keys: the device-master-wrapped data/dedup keys and the key
 * context (origin, version, epoch) of each collection. Every method takes an
 * optional client so transactional callers run on their checked-out client.
 */
export class CollectionKeyRepository {
    db;
    constructor(db) {
        this.db = db;
    }
    /** Wrapped keys of every published, non-legacy-source collection (unlock verification). */
    async publishedWrappedKeys(client = this.db) {
        return (await client.query(`SELECT k.collection_id,k.data_key,k.dedup_key FROM files_collection_keys k
          JOIN collections c ON c.id=k.collection_id WHERE c.published=TRUE AND c.legacy_source=FALSE`)).rows;
    }
    /** Native published collections and any key row, locked, for the first-unlock legacy key migration. */
    async lockNativeCollectionsForLegacyMigration(client = this.db) {
        return (await client.query(`SELECT c.id,k.data_key,k.dedup_key,k.key_origin
          FROM collections c LEFT JOIN files_collection_keys k ON k.collection_id=c.id
          WHERE c.compatibility_state='native' AND c.published=TRUE AND c.legacy_source=FALSE
          ORDER BY c.id FOR UPDATE OF c`)).rows;
    }
    async insertLegacySigningKeys(client, collectionId, data, dedup) {
        await client.query("INSERT INTO files_collection_keys(collection_id,data_key,dedup_key,key_origin) VALUES($1,$2,$3,'legacy-signing-v1')", [collectionId, data, dedup]);
    }
    /** New random keys; key_origin takes the table default ('random'). */
    async insertRandomKeys(client, collectionId, data, dedup) {
        await client.query('INSERT INTO files_collection_keys(collection_id,data_key,dedup_key) VALUES($1,$2,$3)', [collectionId, data, dedup]);
    }
    async findWrappedKeys(collectionId, client = this.db) {
        return (await client.query('SELECT data_key,dedup_key FROM files_collection_keys WHERE collection_id=$1', [collectionId])).rows[0];
    }
    async findKeyOrigin(collectionId, client = this.db) {
        const row = (await client.query('SELECT key_origin FROM files_collection_keys WHERE collection_id=$1', [collectionId])).rows[0];
        return row?.key_origin;
    }
    /** Origins of every published, non-legacy-source key row, ordered by collection (device recovery). */
    async publishedKeyOrigins(client = this.db) {
        return (await client.query(`SELECT k.collection_id,k.key_origin FROM files_collection_keys k
        JOIN collections c ON c.id=k.collection_id
        WHERE c.published=TRUE AND c.legacy_source=FALSE ORDER BY k.collection_id`)).rows;
    }
    async replaceWrappedKeys(client, collectionId, data, dedup) {
        await client.query('UPDATE files_collection_keys SET data_key=$2,dedup_key=$3 WHERE collection_id=$1', [collectionId, data, dedup]);
    }
    /** Current key context of one collection. */
    async findKeyContext(collectionId, client = this.db) {
        return (await client.query(`SELECT k.collection_id,c.owner_user_id,c.compatibility_state,k.key_origin,k.key_version,k.key_epoch
         FROM files_collection_keys k JOIN collections c ON c.id=k.collection_id
        WHERE k.collection_id=$1`, [collectionId])).rows[0];
    }
    /** Current key context of one collection, row-locked on both the key and the collection. */
    async lockKeyContext(collectionId, client = this.db) {
        return (await client.query(`SELECT k.collection_id,c.owner_user_id,k.key_version,k.key_epoch,k.key_origin,c.compatibility_state
         FROM files_collection_keys k JOIN collections c ON c.id=k.collection_id
        WHERE k.collection_id=$1 FOR UPDATE OF k,c`, [collectionId])).rows[0];
    }
    /** Native published random-key collections owned by `principalId`, ordered by id (custody enrollment). */
    async ownedRandomCollectionIds(principalId, client = this.db) {
        return (await client.query(`SELECT k.collection_id FROM files_collection_keys k JOIN collections c ON c.id=k.collection_id
        WHERE c.owner_user_id=$1 AND c.compatibility_state='native' AND c.published=TRUE AND c.legacy_source=FALSE
          AND k.key_origin='random'
        ORDER BY k.collection_id`, [principalId])).rows.map(row => row.collection_id);
    }
    /** Owner and compatibility of every published, non-legacy-source key row, ordered by collection. */
    async publishedCollectionStates(client = this.db) {
        return (await client.query(`SELECT k.collection_id,k.key_origin,c.owner_user_id,c.compatibility_state
         FROM files_collection_keys k JOIN collections c ON c.id=k.collection_id
        WHERE c.published=TRUE AND c.legacy_source=FALSE ORDER BY k.collection_id`)).rows;
    }
}
