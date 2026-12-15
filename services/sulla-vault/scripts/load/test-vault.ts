// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import express from 'express';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import https from 'node:https';
import v8 from 'node:v8';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { PoolClient, QueryResult } from 'pg';

import type { VaultConfig } from '../../src/config.js';
import type { Database } from '../../src/db.js';
import { connectDatabase, migrate } from '../../src/db.js';
import { LocalVaultAuthority } from '../../src/localAuthority.js';
import type { LocalAuthorityHost } from '../../src/localAuthority/LocalAuthorityHost.js';
import { VaultApplication } from '../../src/app.js';
import { VaultCallInstrumentation } from '../../src/observability/VaultCallInstrumentation.js';
import { VaultVitals } from '../../src/observability/VaultVitals.js';
import { VaultRepositories } from '../../src/repositories/VaultRepositories.js';
import { VaultProfileSessionFactory } from '../../src/profiles/VaultProfileSessionFactory.js';
import { TestOnlyUpstreamHttpClient } from './TestOnlyUpstreamHttpClient.js';
import { RequestTimingRegistry } from './RequestTimingRegistry.js';
import { AdmissionController } from '../../src/http/AdmissionController.js';

const TEST_VAULT_HOST = '127.0.0.1';
const TEST_VAULT_PORT = 40_135;

/** Minimal pg.Pool-compatible adapter used by the service's own PGlite test strategy. */
class PglitePool {
  constructor(private readonly pglite: PGlite) {}

  async query(text: string, values?: readonly unknown[]): Promise<QueryResult> {
    const result = values?.length
      ? await this.pglite.query(text, [...values])
      : (await this.pglite.exec(text)).at(-1) ?? { rows: [], affectedRows: 0 };
    return { ...result, rowCount: result.affectedRows ?? result.rows.length } as QueryResult;
  }

  async connect(): Promise<PoolClient> {
    const client = {
      query: (text: string, values?: readonly unknown[]) => this.query(text, values),
      release: () => undefined,
    };
    return client as unknown as PoolClient;
  }

  async end(): Promise<void> { await this.pglite.close(); }
}

/** Boots the actual Express vault API over a new PGlite database and test-only egress policy. */
class TestVaultProcess {
  constructor(private readonly environment: NodeJS.ProcessEnv = process.env) {}

  async run(): Promise<void> {
    const eventLoopDelay = monitorEventLoopDelay({ resolution: 10 });
    eventLoopDelay.enable();
    const externalDatabaseUrl = this.environment.SULLA_LOAD_DATABASE_URL?.trim();
    const dbPath = externalDatabaseUrl ? null : this.required('SULLA_LOAD_DB_DIR');
    const vaultCertificatePath = this.required('SULLA_LOAD_VAULT_CERT');
    const vaultPrivateKeyPath = this.required('SULLA_LOAD_VAULT_KEY');
    const upstreamCaPath = this.required('SULLA_LOAD_UPSTREAM_CA');
    const upstreamOrigin = this.required('SULLA_LOAD_UPSTREAM_ORIGIN');
    const requestTimings = new RequestTimingRegistry();
    const config = this.testConfig(vaultCertificatePath, vaultPrivateKeyPath);
    const database = externalDatabaseUrl
      ? await connectDatabase(config)
      : new PglitePool(new PGlite(dbPath!, { extensions: { pgcrypto } }));
    await migrate(database as unknown as Database);

    const repositories = new VaultRepositories(new VaultProfileSessionFactory(database as unknown as Database, false).legacy());
    const upstreamCa = await readFile(upstreamCaPath);
    const authority = new LocalVaultAuthority(
      database as unknown as Database,
      config,
      undefined,
      repositories,
      undefined,
      undefined,
      undefined,
      host => new TestOnlyUpstreamHttpClient(host as LocalAuthorityHost, upstreamOrigin, upstreamCa),
    );
    const callInstrumentation = new VaultCallInstrumentation();
    const configuredBudgetBytes = Number(this.required('SULLA_VAULT_MEMORY_BUDGET_BYTES'));
    if (!Number.isSafeInteger(configuredBudgetBytes) || configuredBudgetBytes <= 0) {
      throw new Error('SULLA_VAULT_MEMORY_BUDGET_BYTES must be a positive integer for the synthetic child');
    }
    const admissionController = new AdmissionController({ budgetBytes: configuredBudgetBytes });
    const routes = new VaultApplication(database as unknown as Database, config, {
      localAuthority: authority,
      callInstrumentation,
      admissionController,
    }).build();
    const app = express();
    let serverMaxConnections: number | 'unlimited' = 'unlimited';
    app.use((request, _response, next) => {
      const requestId = request.header('x-sulla-load-id');
      if (requestId) requestTimings.recordRequestReceived(requestId);
      next();
    });
    app.get('/_load/metrics', (_request, response) => {
      const admission = admissionController.snapshot();
      response.json({
      memory: process.memoryUsage(),
      nodeVersion: process.version,
      heapSizeLimitBytes: v8.getHeapStatistics().heap_size_limit,
      nodeOptions: process.env.NODE_OPTIONS ?? '',
      outboundAgentMaxSockets: String(https.globalAgent.maxSockets),
      outboundAgentKeepAlive: https.globalAgent.options.keepAlive || false,
      uvThreadpoolSize: Number(process.env.UV_THREADPOOL_SIZE ?? 4),
      httpsServerMaxConnections: serverMaxConnections,
      eventLoopLagP99Ms: Number(eventLoopDelay.percentile(99)) / 1_000_000,
      admission: {
        ...admission,
        configuredBudgetBytes,
        availableHeadroomBytes: admission.memoryBudgetBytes - admission.rssBytes - admission.reservedBytes,
        cgroupMemoryLimitBytes: this.cgroupMemoryLimitBytes(),
        requestReservationRule: 'content-length + 131072 response bytes',
        rejectionSource: 'services/sulla-vault/src/http/AdmissionController.ts:151-156',
      },
      });
    });
    app.get('/_load/timings', (_request, response) => response.json({ receivedAtNs: requestTimings.snapshot() }));
    app.use(routes);
    const server = https.createServer({
      cert: await readFile(vaultCertificatePath),
      key: await readFile(vaultPrivateKeyPath),
    }, app);
    callInstrumentation.attach(server);
    const vitals = new VaultVitals(database as unknown as Database, callInstrumentation.metrics).start();
    serverMaxConnections = server.maxConnections ?? 'unlimited';

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(TEST_VAULT_PORT, TEST_VAULT_HOST, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    process.stdout.write(`${ JSON.stringify({ event: 'ready', pid: process.pid, host: TEST_VAULT_HOST, port: TEST_VAULT_PORT }) }\n`);
    process.on('message', message => {
      const command = message as { command?: string; milliseconds?: number };
      if (command.command !== 'load-stall') return;
      const milliseconds = Math.min(3_000, Math.max(1, Number(command.milliseconds ?? 0)));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
      process.send?.({ event: 'load-stall-complete', milliseconds });
    });

    const close = async() => {
      vitals.stop();
      eventLoopDelay.disable();
      server.closeIdleConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      await authority.outboundAuditSink.close();
      await database.end();
    };
    process.once('SIGTERM', () => { void close().then(() => process.exit(0), () => process.exit(1)); });
    process.once('SIGINT', () => { void close().then(() => process.exit(0), () => process.exit(1)); });
  }

  private testConfig(certificatePath: string, privateKeyPath: string): VaultConfig {
    const brokerToken = this.required('SULLA_LOAD_BROKER_TOKEN');
    const controlToken = this.required('SULLA_LOAD_CONTROL_TOKEN');
    const approvalToken = this.required('SULLA_LOAD_APPROVAL_TOKEN');
    const filesToken = this.required('SULLA_LOAD_FILES_TOKEN');
    const bootstrapToken = this.required('SULLA_LOAD_BOOTSTRAP_TOKEN');
    const tokens = [brokerToken, controlToken, approvalToken, filesToken, bootstrapToken];
    if (new Set(tokens).size !== tokens.length || tokens.some(token => Buffer.byteLength(token) < 32)) {
      throw new Error('Harness service identities must be unique synthetic tokens of at least 32 bytes');
    }
    return {
      mode: 'desktop',
      port: TEST_VAULT_PORT,
      databaseUrl: this.environment.SULLA_LOAD_DATABASE_URL?.trim() || 'postgres://synthetic-only@127.0.0.1/test-vault',
      extensionOrigins: [],
      brokerServiceId: 'sulla-tools',
      brokerServiceToken: brokerToken,
      controlServiceId: 'sulla-desktop-control',
      controlServiceToken: controlToken,
      approvalServiceId: 'sulla-desktop-approval',
      approvalServiceToken: approvalToken,
      filesServiceId: 'sulla-files',
      filesServiceToken: filesToken,
      bootstrapServiceId: 'sulla-desktop-bootstrap',
      bootstrapServiceToken: bootstrapToken,
      tlsCertificatePath: certificatePath,
      tlsPrivateKeyPath: privateKeyPath,
      humanUiOrigin: `https://${ TEST_VAULT_HOST }:${ TEST_VAULT_PORT }`,
      auditSpoolDir: this.required('SULLA_LOAD_AUDIT_DIR'),
      profileProvisioningEnabled: false,
    };
  }

  private required(name: string): string {
    const value = this.environment[name]?.trim();
    if (!value) throw new Error(`Missing synthetic harness setting: ${ name }`);
    return value;
  }

  private cgroupMemoryLimitBytes(): number | null {
    for (const path of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
      try {
        const raw = readFileSync(path, 'utf8').trim();
        if (raw === 'max') continue;
        const value = Number(raw);
        if (Number.isSafeInteger(value) && value > 0 && value < Number.MAX_SAFE_INTEGER / 2) return value;
      } catch { /* try the other cgroup layout */ }
    }
    return null;
  }
}

await new TestVaultProcess().run();
