// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
/** In-process authority only: Symbol keys cannot arrive over JSON or persist in receipt JSONB. */
export const folderGrantMigration = Symbol('folderGrantMigration');
/** Maps file rows and receipt rows to the API's receipt shapes. */
export class OperationRecords {
    static snapshot(file) {
        return {
            collectionId: file.collection_id,
            fileId: file.id, path: file.path, versionId: file.current_version_id,
            revision: String(file.operation_revision), deleted: Boolean(file.deleted_at),
        };
    }
    static receipt(row) {
        return {
            operationId: row.id, collectionId: row.collection_id, action: row.action, state: row.state,
            undoSupported: row.state === 'completed', before: row.before_state, after: row.after_state,
            createdAt: row.created_at.toISOString(), undoneAt: row.undone_at?.toISOString() ?? null,
            ...(row.displaced_before ? { displacedBefore: row.displaced_before, displacedAfter: row.displaced_after } : {}),
        };
    }
    /** The state recorded as a receipt's `after`, normalized to compare with a live snapshot. */
    static expected(state, collectionId) {
        return { collectionId: state.collectionId ?? collectionId, fileId: state.fileId, path: state.path, versionId: state.versionId, revision: state.revision, deleted: state.deleted };
    }
}
