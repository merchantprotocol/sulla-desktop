// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { RollingTimingWindow } from './RollingTimingWindow.js';
/**
 * Process-local Files timings for diagnosing EIOs: where a write waited (pool, staging, fsync).
 * Holds only numbers. Never record file names, paths or any user data here.
 */
export class FilesMetrics {
    poolWait;
    stage;
    chunkWrite;
    txn;
    audit;
    fuseRoute;
    slowWaitMs;
    warn;
    constructor(options = {}) {
        this.slowWaitMs = options.slowWaitMs ?? 500;
        this.warn = options.warn ?? ((message, fields) => console.warn(message, fields));
        const window = options.window ?? 512;
        this.poolWait = new RollingTimingWindow(window);
        this.stage = new RollingTimingWindow(window);
        this.chunkWrite = new RollingTimingWindow(window);
        this.txn = new RollingTimingWindow(window);
        this.audit = new RollingTimingWindow(window);
        this.fuseRoute = new RollingTimingWindow(window);
    }
    observePoolWait(ms) { this.observe('pool-wait', this.poolWait, ms); }
    observeStage(ms) { this.observe('stage', this.stage, ms); }
    observeChunkWrite(ms) { this.observe('chunk-write', this.chunkWrite, ms); }
    /** Timing only: no slow-wait line, TransactionRunner already logs slow transactions. */
    observeTxn(ms) { this.txn.record(ms); }
    observeAudit(ms) { this.audit.record(ms); }
    observeFuseRoute(ms) { this.fuseRoute.record(ms); }
    snapshot() {
        return {
            slowWaitThresholdMs: this.slowWaitMs,
            poolWait: this.poolWait.snapshot(),
            stage: this.stage.snapshot(),
            chunkWrite: this.chunkWrite.snapshot(),
            txn: this.txn.snapshot(),
            audit: this.audit.snapshot(),
            fuseRoute: this.fuseRoute.snapshot(),
        };
    }
    observe(name, timings, ms) {
        timings.record(ms);
        if (ms > this.slowWaitMs)
            this.warn(`[SullaFiles] slow ${name}`, { name, waitMs: Math.round(ms), thresholdMs: this.slowWaitMs });
    }
}
