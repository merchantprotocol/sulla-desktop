// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
/**
 * The identity cloud sync writes as (pulled files, folders and delete tombstones).
 *
 * Every field is read from the live Files config on each access. CloudSyncService is built before
 * Vault unlocks; VaultPrincipalAdoption then moves config.userId from the "desktop-user" sentinel to
 * the Vault principal. An identity copied at construction kept the sentinel and stamped pulled
 * versions and folders with an owner that no longer owned anything.
 */
export class CloudSyncActor {
    config;
    kind = 'capability';
    constructor(config) {
        this.config = config;
    }
    get userId() { return this.config.userId; }
    get deviceId() { return this.config.deviceId; }
    get orgId() { return this.config.orgId; }
}
