// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { CoherentSnapshotService } from './CoherentSnapshotService.js';
import { DatabasePublisher } from './DatabasePublisher.js';
import { IsolatedRestoreService } from './IsolatedRestoreService.js';
export { EPHEMERAL_TABLE_DATA } from './SchemaEvidence.js';
export { PublicationOutcomeUnknownError } from './DatabasePublisher.js';
/** Composition of the snapshot, isolated-restore and publication services. */
export class BackupDatabase {
    snapshots;
    isolated;
    publisher;
    constructor(snapshots = new CoherentSnapshotService(), isolated = new IsolatedRestoreService(), publisher = new DatabasePublisher()) {
        this.snapshots = snapshots;
        this.isolated = isolated;
        this.publisher = publisher;
    }
    createSnapshot(databaseUrl, chunkRoot, chunkStageRoot, rowsPath) {
        return this.snapshots.create(databaseUrl, chunkRoot, chunkStageRoot, rowsPath);
    }
    restoreIsolated(databaseUrl, rowsPath, expected) {
        return this.isolated.restore(databaseUrl, rowsPath, expected);
    }
    acquireRestoreLock(databaseUrl, chunkRoot) { return this.publisher.acquireRestoreLock(databaseUrl, chunkRoot); }
    publish(databaseUrl, rowsPath, expected, publication, publishChunks) {
        return this.publisher.publish(databaseUrl, rowsPath, expected, publication, publishChunks);
    }
    publicationCommitted(databaseUrl, publication) { return this.publisher.publicationCommitted(databaseUrl, publication); }
}
