// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
/**
 * Records who did what to which file for a request. A failed write is logged, never thrown:
 * the file-change event is already in the durable audit spool.
 */
export class RequestAuditLog {
    access;
    rows;
    metrics;
    constructor(access, rows, metrics) {
        this.access = access;
        this.rows = rows;
        this.metrics = metrics;
    }
    record = async (request, action, file, details = {}, client) => {
        const started = performance.now();
        try {
            await this.write(request, action, file, details, client);
        }
        finally {
            this.metrics?.observeAudit(performance.now() - started);
        }
    };
    async write(request, action, file, details, client) {
        const actor = this.access.identity(request);
        const row = {
            whoType: actor.agentId ? 'agent' : actor.kind === 'capability' ? 'agent-or-device' : 'user',
            whoId: actor.agentId ?? actor.userId,
            deviceOrRunId: actor.jobId ?? actor.deviceId ?? null,
            fileId: file?.id ?? null,
            versionId: file?.current_version_id ?? null,
            action,
            orgId: details.orgId ?? null,
            details,
        };
        const pending = client
            ? this.rows.insertWithinSavepoint(row, client)
            : this.rows.insert(row);
        await pending.catch(error => console.error('[SullaFiles] PostgreSQL audit dual-write failed; file-change event remains in durable spool', error));
    }
}
