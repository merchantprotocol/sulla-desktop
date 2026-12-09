// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { CoherentBackupService } from './backup/CoherentBackupService.js';
import { CoherentRestoreService } from './backup/CoherentRestoreService.js';
import { NightlyBackupSchedule } from './backup/NightlyBackupSchedule.js';
/** The `backup` / `restore` CLI commands, composed from the coherent backup services. */
export class CoherentBackupCommands {
    config;
    backups;
    restores;
    constructor(config, backups = new CoherentBackupService(), restores = new CoherentRestoreService()) {
        this.config = config;
        this.backups = backups;
        this.restores = restores;
    }
    backup() { return this.backups.backup(this.config); }
    restore(archive) { return this.restores.restore(this.config, archive); }
    nightly() { return new NightlyBackupSchedule(() => this.backup()).forever(); }
}
// Entry points index.ts calls; they compose fresh services per command.
export function backup(config) { return new CoherentBackupCommands(config).backup(); }
export function restore(config, archive) { return new CoherentBackupCommands(config).restore(archive); }
export function nightlyBackups(config) { return new CoherentBackupCommands(config).nightly(); }
