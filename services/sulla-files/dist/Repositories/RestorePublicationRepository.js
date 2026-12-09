// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { SqlIdentifier } from '../backup/SqlIdentifier.js';
/** Restore serialization, isolated staging databases and the durable publication marker. */
export class RestorePublicationRepository {
    async lock(client, key) { await client.query('SELECT pg_advisory_lock(hashtextextended($1,0))', [key]); }
    async unlock(client, key) { await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [key]); }
    async currentRole(client) {
        return (await client.query('SELECT rolcreatedb,rolsuper FROM pg_roles WHERE rolname=current_user')).rows[0];
    }
    async createDatabase(admin, name) {
        await admin.query(`CREATE DATABASE ${SqlIdentifier.quote(name)} TEMPLATE template0`);
    }
    async dropDatabase(admin, name) {
        await admin.query(`DROP DATABASE IF EXISTS ${SqlIdentifier.quote(name)}`);
    }
    async record(client, snapshotId, archiveSha256) {
        await client.query('INSERT INTO files_restore_publications(snapshot_id,archive_sha256) VALUES($1,$2)', [snapshotId, archiveSha256]);
    }
    /** The archive digest published for this snapshot, or undefined when it was never committed. */
    async publishedArchive(client, snapshotId) {
        const result = await client.query('SELECT archive_sha256 FROM files_restore_publications WHERE snapshot_id=$1', [snapshotId]);
        if (!result.rowCount)
            return undefined;
        return result.rows[0].archive_sha256;
    }
}
