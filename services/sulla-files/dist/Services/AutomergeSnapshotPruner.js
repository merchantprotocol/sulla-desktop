// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
/** Runs snapshot retention once a minute in the background: started once, stoppable, never keeps the process alive. */
export class AutomergeSnapshotPruner {
    retention;
    intervalMs;
    warn;
    timer;
    constructor(retention, intervalMs = 60_000, warn = (message, error) => console.warn(message, error)) {
        this.retention = retention;
        this.intervalMs = intervalMs;
        this.warn = warn;
    }
    get running() { return Boolean(this.timer); }
    start() {
        if (this.timer)
            return;
        this.timer = setInterval(() => { void this.retention.prune().catch(error => this.warn('[SullaFiles] Automerge snapshot retention failed:', error)); }, this.intervalMs);
        this.timer.unref();
    }
    stop() {
        if (this.timer)
            clearInterval(this.timer);
        this.timer = undefined;
    }
}
