// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
/** Read-only desktop status projection, separated from the CloudSync orchestration loop. */
export class CloudSyncDesktopStatus {
    cryptoModule;
    catalog;
    constructor(cryptoModule, catalog) {
        this.cryptoModule = cryptoModule;
        this.catalog = catalog;
    }
    finderBadges(collectionId) { return this.catalog.finderBadges(collectionId); }
    async status() {
        const rows = await this.catalog.statusRows();
        return { cryptoModule: this.cryptoModule, collections: rows.map(row => ({
                collectionId: row.collection_id, name: row.name, enabled: Boolean(row.enabled), status: row.status, lastSyncAt: row.last_sync_at ?? null,
                pendingBytes: Number(row.pending_bytes), conflicts: Number(row.conflicts), lastError: row.last_error ?? null,
            })) };
    }
}
