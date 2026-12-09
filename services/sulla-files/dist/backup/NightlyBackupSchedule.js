// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
/** `backup --watch`: one coherent backup every night at 02:00 local time. */
export class NightlyBackupSchedule {
    runBackup;
    clock;
    sleep;
    constructor(runBackup, clock = () => new Date(), sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))) {
        this.runBackup = runBackup;
        this.clock = clock;
        this.sleep = sleep;
    }
    /** The next 02:00 local strictly after `now`. */
    static nextRun(now) {
        const next = new Date(now);
        next.setHours(2, 0, 0, 0);
        if (next <= now)
            next.setDate(next.getDate() + 1);
        return next;
    }
    async forever() {
        for (;;) {
            const now = this.clock();
            const next = NightlyBackupSchedule.nextRun(now);
            await this.sleep(next.getTime() - now.getTime());
            await this.runBackup();
        }
    }
}
