// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { healthPayload } from '../health.js';
/**
 * /healthz: 503 while Postgres is unreachable (Desktop treats that as temporarily unavailable and
 * retries); the body keeps the unlock-handshake fields either way.
 */
export class HealthRoutes {
    config;
    ready;
    databaseHealth;
    filesLifecycle;
    metrics;
    constructor(config, ready, databaseHealth, filesLifecycle, metrics) {
        this.config = config;
        this.ready = ready;
        this.databaseHealth = databaseHealth;
        this.filesLifecycle = filesLifecycle;
        this.metrics = metrics;
    }
    register(app) {
        app.get('/healthz', async (_request, response) => {
            const payload = healthPayload(this.config, this.ready(), this.filesLifecycle?.status());
            if (await this.databaseHealth.reachable())
                response.json(payload);
            else
                response.status(503).json({ ...payload, ok: false, error: 'database_unavailable' });
        });
        // Under /v1/local/*, so the local service token guard in FilesRequestPipeline.authenticate applies.
        // Numbers only: counts, sums, maxima and percentiles. No file names, paths or user data.
        const metrics = this.metrics;
        if (metrics)
            app.get('/v1/local/files-metrics', (_request, response) => response.json(metrics.snapshot()));
    }
}
