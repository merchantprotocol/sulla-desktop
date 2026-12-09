// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
/** Coalesces committed version notifications per collection before waking Cloud sync. */
export class CloudSyncCommitWakeup {
    wake;
    debounceMs;
    timers = new Map();
    committedAt = new Map();
    constructor(wake, debounceMs = 350) {
        this.wake = wake;
        this.debounceMs = debounceMs;
    }
    notify(collectionId) {
        const timestamp = Date.now();
        this.committedAt.set(collectionId, timestamp);
        const pending = this.timers.get(collectionId);
        if (pending)
            clearTimeout(pending);
        const timer = setTimeout(() => {
            this.timers.delete(collectionId);
            const committedAt = this.committedAt.get(collectionId);
            this.committedAt.delete(collectionId);
            if (committedAt !== undefined)
                this.wake(collectionId, committedAt);
        }, this.debounceMs);
        timer.unref();
        this.timers.set(collectionId, timer);
    }
    close() {
        for (const timer of this.timers.values())
            clearTimeout(timer);
        this.timers.clear();
        this.committedAt.clear();
    }
}
