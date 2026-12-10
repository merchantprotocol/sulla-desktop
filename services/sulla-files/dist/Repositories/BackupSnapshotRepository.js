// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
/** Verified snapshots per destination, including the tombstone saved before a snapshot is pruned. */
export class BackupSnapshotRepository {
    /** Snapshots are only recorded after manifest and isolated-restore verification. */
    async insertVerified(client, snapshot) {
        await client.query(`INSERT INTO files_backup_snapshots(id,destination_id,tier,manifest_key,manifest_sha256,created_at,verified_at,restore_verified_at)
      VALUES($1,$2,$3,$4,$5,$6,NOW(),NOW())`, [snapshot.id, snapshot.destinationId, snapshot.tier, snapshot.manifestKey, snapshot.manifestSha256, snapshot.createdAt]);
    }
    async hasRestoreVerifiedSince(client, destinationId, tier, since) {
        return Boolean((await client.query('SELECT 1 FROM files_backup_snapshots WHERE destination_id=$1 AND tier=$2 AND created_at >= $3 AND restore_verified_at IS NOT NULL LIMIT 1', [destinationId, tier, since])).rowCount);
    }
    async listForDestination(client, destinationId) {
        return (await client.query('SELECT id,manifest_key,verified_at,restore_verified_at,prune_manifest FROM files_backup_snapshots WHERE destination_id=$1', [destinationId])).rows;
    }
    async markPruning(client, snapshotId, manifest) {
        await client.query('UPDATE files_backup_snapshots SET prune_manifest=$2 WHERE id=$1', [snapshotId, manifest]);
    }
    async delete(client, snapshotId) {
        await client.query('DELETE FROM files_backup_snapshots WHERE id=$1', [snapshotId]);
    }
}
