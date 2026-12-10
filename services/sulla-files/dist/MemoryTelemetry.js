// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { readFile } from 'node:fs/promises';
/** Emits bounded, greppable process/cgroup memory snapshots for native-memory diagnosis. */
export class MemoryTelemetry {
    activity;
    timer;
    aboveThreshold = false;
    constructor(activity) {
        this.activity = activity;
    }
    start() {
        if (this.timer)
            return;
        void this.sample();
        this.timer = setInterval(() => void this.sample(), 60_000);
        this.timer.unref();
    }
    close() { if (this.timer)
        clearInterval(this.timer); this.timer = undefined; }
    async sample() {
        const memory = process.memoryUsage();
        let limit = null;
        try {
            const value = (await readFile('/sys/fs/cgroup/memory.max', 'utf8')).trim();
            if (value !== 'max')
                limit = Number(value);
        }
        catch { /* cgroup v2 may not be mounted in every deployment */ }
        const threshold = limit !== null && Number.isFinite(limit) && memory.rss >= limit * 0.75;
        const crossedThreshold = threshold && !this.aboveThreshold;
        if (!threshold && this.aboveThreshold)
            this.aboveThreshold = false;
        if (crossedThreshold)
            this.aboveThreshold = true;
        this.aboveThreshold = threshold;
        const activity = this.activity();
        const mib = (value) => Math.round(value / 1024 / 1024);
        console.log(`[SullaFiles] memory rss=${mib(memory.rss)}MiB heapUsed=${mib(memory.heapUsed)}MiB heapTotal=${mib(memory.heapTotal)}MiB external=${mib(memory.external)}MiB arrayBuffers=${mib(memory.arrayBuffers)}MiB limit=${limit === null ? 'unknown' : `${mib(limit)}MiB`} threshold=${crossedThreshold ? 'crossed' : threshold ? 'high' : 'normal'} requests=${JSON.stringify(activity.requests)} indexer=${JSON.stringify(activity.indexer)} enrichment=${JSON.stringify(activity.enrichment)}`);
    }
}
