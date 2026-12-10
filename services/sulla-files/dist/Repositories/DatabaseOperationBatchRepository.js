// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
/** files_database_operation_batches rows and the native journal rows that belong to a batch. */
export class DatabaseOperationBatchRepository {
    async find(client, id, lock) {
        return (await client.query('SELECT * FROM files_database_operation_batches WHERE id=$1' + (lock ? ' FOR UPDATE' : ''), [id])).rows[0];
    }
    /** The batch's collections, read before the transaction so access can be prepared. */
    async header(db, id) {
        return (await db.query('SELECT collection_id,request FROM files_database_operation_batches WHERE id=$1', [id])).rows[0];
    }
    async lockPrior(client, userId, scope, key, request) {
        return (await client.query('SELECT *,request=$4::jsonb AS same_request FROM files_database_operation_batches WHERE actor_user_id=$1 AND actor_scope=$2 AND idempotency_key=$3 FOR UPDATE', [userId, scope, key, request])).rows[0];
    }
    async insert(client, userId, scope, key, collectionId, request, itemKeys) {
        return (await client.query(`INSERT INTO files_database_operation_batches(actor_user_id,actor_scope,idempotency_key,collection_id,request,item_keys)
      VALUES($1,$2,$3,$4,$5,$6) RETURNING *`, [userId, scope, key, collectionId, request, itemKeys])).rows[0];
    }
    async touch(client, id) {
        await client.query('UPDATE files_database_operation_batches SET updated_at=NOW() WHERE id=$1', [id]);
    }
    async setItemError(client, id, itemId, error) {
        await client.query('UPDATE files_database_operation_batches SET errors=jsonb_set(errors,ARRAY[$2],$3::jsonb),updated_at=NOW() WHERE id=$1', [id, itemId, error]);
    }
    async clearItemError(client, id, itemId) {
        await client.query('UPDATE files_database_operation_batches SET errors=errors-$2,updated_at=NOW() WHERE id=$1', [id, itemId]);
    }
    async saveControl(client, id, cancelled, errors, overrides) {
        return (await client.query('UPDATE files_database_operation_batches SET cancelled=$2,errors=$3,overrides=$4,updated_at=NOW() WHERE id=$1 RETURNING *', [id, cancelled, errors, overrides])).rows[0];
    }
    /** Native journal rows (plan versions 2 and 3) that this batch's items started. */
    async nativeRows(client, id) {
        return (await client.query(`SELECT operation_id,state,plan,plan->>'itemId' AS item_id,last_error FROM files_path_operations
    WHERE plan->>'operationId'=$1 AND plan->>'version' IN('2','3')`, [id])).rows;
    }
}
