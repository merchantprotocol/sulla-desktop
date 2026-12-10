// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
export const EPHEMERAL_TABLE_DATA = {
    file_share_chunk_uploads: 'Short-lived upload authorizations are never restored because replay would revive a capability in a different runtime.',
    file_upload_intents: 'Incomplete unpublished uploads are not Files state; only chunks committed to the chunks table are included.',
    files_restore_publications: 'Restore publication markers are local crash-recovery state and are regenerated when a snapshot is published.',
    generated_previews: 'Generated thumbnails are a disposable cache and are regenerated from authenticated file content.',
};
/** Same schema, ignoring row counts. */
export class SchemaEvidenceComparison {
    static sameSchema(actual, expected) {
        return JSON.stringify({ migrations: actual.migrations, migrationHashes: actual.migrationHashes, tables: actual.tables.map(({ rows: _rows, ...table }) => table), extensions: actual.extensions }) ===
            JSON.stringify({ migrations: expected.migrations, migrationHashes: expected.migrationHashes, tables: expected.tables.map(({ rows: _rows, ...table }) => table), extensions: expected.extensions });
    }
    static truncatableTables(expected) {
        return expected.tables.map(table => table.name).filter(name => name !== 'files_schema_migrations');
    }
    static restorableTables(names) {
        return names.filter(name => name !== 'files_schema_migrations' && !(name in EPHEMERAL_TABLE_DATA));
    }
}
