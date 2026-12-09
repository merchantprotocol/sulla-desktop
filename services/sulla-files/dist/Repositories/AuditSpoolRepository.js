// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
/**
 * The audit retry spool and the Logs-collection rows FileAuditWriter appends to. Reads before
 * the delivery transaction go through the pool given to the constructor; the re-checks inside
 * the transaction take the transaction's client.
 */
export class AuditSpoolRepository {
    db;
    constructor(db) {
        this.db = db;
    }
    /** Spools one validated service audit event for delivery. */
    async enqueue(event) {
        await this.db.query('INSERT INTO files_audit_spool(event) VALUES($1)', [event]);
    }
    /** The oldest pending audit event (delivery order is spool id order). */
    async nextPending() {
        return (await this.pendingBatch(1))[0];
    }
    /** A bounded, ordered snapshot for preparing audit-log appends outside a transaction. */
    async pendingBatch(limit = 100) {
        return (await this.db.query('SELECT * FROM files_audit_spool ORDER BY id LIMIT $1', [limit])).rows;
    }
    /** Locks only rows still pending; the caller checks that every selected ID is present. */
    async lockPendingBatch(client, ids) {
        if (!ids.length)
            return [];
        return (await client.query('SELECT * FROM files_audit_spool WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE', [ids])).rows;
    }
    async findLogsCollectionId() {
        return (await this.db.query("SELECT id FROM collections WHERE system_area='logs'")).rows[0]?.id;
    }
    async findLogFile(collectionId, path) {
        return (await this.db.query('SELECT id,current_version_id FROM files WHERE collection_id=$1 AND path=$2', [collectionId, path])).rows[0];
    }
    /** Records why delivery failed; the event stays queued for the next drain. */
    async recordFailure(eventId, message) {
        await this.db.query('UPDATE files_audit_spool SET last_error=$2 WHERE id=$1', [eventId, message]);
    }
    async recordFailureInTransaction(client, eventId, message) {
        await client.query('UPDATE files_audit_spool SET last_error=$2 WHERE id=$1', [eventId, message]);
    }
    /** One delivery lock preserves ordering, including across multiple service instances. */
    async tryDeliveryLock(client) {
        const lock = await client.query("SELECT pg_try_advisory_xact_lock(hashtextextended('files-audit-delivery',0)) locked");
        return Boolean(lock.rows[0]?.locked);
    }
    /** Locks the spool row; false when another delivery already removed it. */
    async lockPending(client, id) {
        return Boolean((await client.query('SELECT id FROM files_audit_spool WHERE id=$1 FOR UPDATE', [id])).rowCount);
    }
    async lockLogFile(client, collectionId, path) {
        return (await client.query('SELECT id,current_version_id FROM files WHERE collection_id=$1 AND path=$2 FOR UPDATE', [collectionId, path])).rows[0];
    }
    async deletePending(client, id) {
        await client.query('DELETE FROM files_audit_spool WHERE id=$1', [id]);
    }
    async deletePendingBatch(client, ids) {
        if (ids.length)
            await client.query('DELETE FROM files_audit_spool WHERE id=ANY($1::bigint[])', [ids]);
    }
}
