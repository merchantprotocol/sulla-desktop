// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// Mounted read-only into a disposable container; imports release-image dist modules only.

import { createRequire } from 'node:module';
import { readdir, readFile, readlink } from 'node:fs/promises';
import dgram from 'node:dgram';
import https from 'node:https';
import net from 'node:net';
import v8 from 'node:v8';
import { TestOnlyEgressBoundary } from './TestOnlyEgressBoundary.mjs';
import { TestOnlyUpstreamPolicy } from './TestOnlyUpstreamPolicy.mjs';
import { VaultImagePreflight } from './VaultImagePreflight.mjs';
import { VaultTelemetryCollector } from './VaultTelemetryCollector.mjs';

const VAULT_ROOT = '/app/services/sulla-vault';
const VAULT_DIST = `${ VAULT_ROOT }/dist`;
const VAULT_HOST = '127.0.0.1';
const VAULT_PORT = 40_135;
const require = createRequire(`${ VAULT_ROOT }/package.json`);

class ImageVaultProcess {
  constructor(environment = process.env) {
    this.environment = environment;
    this.requestTimings = new Map();
    this.telemetry = new VaultTelemetryCollector();
  }

  async run() {
    const environment = this.environment;
    const expectedCommitSha = this.required('SULLA_LOAD_EXPECTED_COMMIT_SHA');
    const imageRef = this.required('SULLA_LOAD_IMAGE_REF');
    const upstreamOrigin = VaultImagePreflight.validateSyntheticOrigin(this.required('SULLA_LOAD_UPSTREAM_ORIGIN'));
    const databaseUrl = this.required('SULLA_LOAD_DATABASE_URL');
    VaultImagePreflight.validateSyntheticDatabaseUrl(databaseUrl);
    this.egressBoundary = new TestOnlyEgressBoundary(upstreamOrigin, databaseUrl, net.Socket.prototype, dgram.Socket.prototype).install();
    const identities = this.identities();
    VaultImagePreflight.validateSyntheticIdentities(identities);
    const cgroupMemoryLimitBytes = await VaultImagePreflight.readCgroupMemoryLimitBytes();
    const runtime = VaultImagePreflight.validateRuntime({
      nodeVersion: process.version,
      nodeOptions: environment.NODE_OPTIONS ?? '',
      uvThreadpoolSize: environment.UV_THREADPOOL_SIZE ?? '',
      cgroupMemoryLimitBytes,
    });
    const bakedCommitSha = environment.SULLA_VAULT_COMMIT_SHA ?? '';
    const artifact = VaultImagePreflight.validateArtifact({ imageRef, expectedCommitSha, bakedCommitSha });
    const expectedNamespace = this.required('SULLA_LOAD_EXPECTED_NETWORK_NAMESPACE');
    const networkNamespace = await readlink('/proc/self/ns/net');
    VaultImagePreflight.validateNamespace(expectedNamespace, networkNamespace);

    // Every check above is before opening PostgreSQL, running migrations, or constructing the vault API.
    const [configModule, dbModule, authorityModule, appModule, repositoriesModule, profilesModule, instrumentationModule, vitalsModule, upstreamModule] = await Promise.all([
      import(`${ VAULT_DIST }/config.js`),
      import(`${ VAULT_DIST }/db.js`),
      import(`${ VAULT_DIST }/localAuthority.js`),
      import(`${ VAULT_DIST }/app.js`),
      import(`${ VAULT_DIST }/repositories/VaultRepositories.js`),
      import(`${ VAULT_DIST }/profiles/VaultProfileSessionFactory.js`),
      import(`${ VAULT_DIST }/observability/VaultCallInstrumentation.js`),
      import(`${ VAULT_DIST }/observability/VaultVitals.js`),
      import(`${ VAULT_DIST }/localAuthority/UpstreamHttpClient.js`),
    ]);
    const { connectDatabase, migrate } = dbModule;
    const { LocalVaultAuthority, LocalVaultError } = authorityModule;
    const { VaultApplication } = appModule;
    const { VaultRepositories } = repositoriesModule;
    const { VaultProfileSessionFactory } = profilesModule;
    const { VaultCallInstrumentation } = instrumentationModule;
    const { VaultVitals } = vitalsModule;
    const { UpstreamHttpClient } = upstreamModule;
    const config = this.config(configModule, databaseUrl);
    const database = await connectDatabase(config);
    await migrate(database);
    const repositories = new VaultRepositories(new VaultProfileSessionFactory(database, false).legacy());
    const upstreamCa = await readFile(this.required('SULLA_LOAD_UPSTREAM_CA'));
    const upstreamPolicy = new TestOnlyUpstreamPolicy(upstreamOrigin, LocalVaultError);
    const testUpstreamFactory = host => new class extends UpstreamHttpClient {
      constructor() { super(host, undefined, upstreamCa); }
      validateTarget(raw, timeline) { return upstreamPolicy.validateTarget(raw, timeline); }
      resolvePinnedAddresses(hostname) { return upstreamPolicy.resolvePinnedAddresses(hostname); }
    }();
    const authority = new LocalVaultAuthority(database, config, undefined, repositories, undefined, undefined, undefined, testUpstreamFactory);
    const captureTelemetry = line => {
      this.telemetry.record(line);
      process.stdout.write(`${ line }\n`);
    };
    const callInstrumentation = new VaultCallInstrumentation(captureTelemetry);
    const routes = new VaultApplication(database, config, { localAuthority: authority, callInstrumentation }).build();
    const express = require('express');
    const app = express();
    let serverMaxConnections = 'unlimited';
    app.use((request, _response, next) => {
      const requestId = request.header('x-sulla-load-id');
      if (typeof requestId === 'string' && requestId.length <= 128) this.recordArrival(requestId);
      next();
    });
    app.get('/_load/metrics', async(_request, response) => {
      response.json({
        memory: process.memoryUsage(),
        processHandles: await this.readProcessHandles(),
        nodeVersion: runtime.nodeVersion,
        nodeOptions: runtime.nodeOptions,
        nodeOptionsVerified: true,
        heapSizeLimitBytes: v8.getHeapStatistics().heap_size_limit,
        uvThreadpoolSize: runtime.uvThreadpoolSize,
        cgroupMemoryLimitBytes: runtime.cgroupMemoryLimitBytes,
        cgroupOomKillCount: await this.readCgroupOomKillCount(),
        networkNamespace,
        egressPolicy: 'deny-by-default Node sockets: generated loopback upstream plus synthetic PostgreSQL TCP only; UDP disabled',
        imageRef: artifact.imageRef,
        registryDigest: artifact.imageRef.split('@')[1],
        bakedCommitSha,
        databaseAdapter: 'PostgreSQL pg.Pool via VaultDatabaseConnector',
        pgPoolTotal: database.totalCount,
        pgPoolIdle: database.idleCount,
        pgPoolWaiting: database.waitingCount,
        outboundAgentMaxSockets: String(https.globalAgent.maxSockets),
        outboundAgentKeepAlive: https.globalAgent.options.keepAlive || false,
        httpsServerMaxConnections: serverMaxConnections,
        testOnlyComposition: true,
      });
    });
    app.get('/_load/timings', (_request, response) => response.json({ receivedAtNs: Object.fromEntries(this.requestTimings) }));
    app.get('/_load/telemetry', (_request, response) => response.json(this.telemetry.snapshot()));
    app.use(routes);
    const tlsCertificatePath = this.required('SULLA_LOAD_VAULT_CERT');
    const tlsPrivateKeyPath = this.required('SULLA_LOAD_VAULT_KEY');
    const server = https.createServer({ cert: await readFile(tlsCertificatePath), key: await readFile(tlsPrivateKeyPath) }, app);
    callInstrumentation.attach(server);
    const vitals = new VaultVitals(database, callInstrumentation.metrics, captureTelemetry).start();
    serverMaxConnections = server.maxConnections ?? 'unlimited';

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(VAULT_PORT, VAULT_HOST, () => { server.removeListener('error', reject); resolve(); });
    });
    process.stdout.write(`${ JSON.stringify({ event: 'ready', imageRef: artifact.imageRef, commitSha: bakedCommitSha, cgroupMemoryLimitBytes }) }\n`);

    const close = async() => {
      vitals.stop();
      server.closeIdleConnections();
      await new Promise(resolve => server.close(() => resolve()));
      await authority.outboundAuditSink.close();
      await database.end();
      this.egressBoundary.close();
    };
    process.once('SIGTERM', () => { void close().then(() => process.exit(0), () => process.exit(1)); });
    process.once('SIGINT', () => { void close().then(() => process.exit(0), () => process.exit(1)); });
  }

  /**
   * Start from the image's own loadConfig() so every setting the image under test reads from its
   * environment (pool size, admission budget, body limits, passed with --vault-env) takes effect, then
   * overlay only the harness-owned identity, TLS, port, audit and database fields.
   */
  config(configModule, databaseUrl) {
    process.env.SULLA_VAULT_DATABASE_URL = databaseUrl;
    const imageConfig = typeof configModule.loadConfig === 'function' ? configModule.loadConfig() : {};
    return {
      ...imageConfig,
      // Same as Part 1: no Files API, legacy or admin database is reachable from the disposable test Vault.
      filesApiUrl: undefined,
      legacyDatabaseUrl: undefined,
      adminDatabaseUrl: undefined,
      ...this.harnessConfig(databaseUrl),
    };
  }

  harnessConfig(databaseUrl) {
    return {
      mode: 'desktop',
      port: VAULT_PORT,
      databaseUrl,
      extensionOrigins: [],
      brokerServiceId: 'sulla-tools',
      brokerServiceToken: this.required('SULLA_LOAD_BROKER_TOKEN'),
      controlServiceId: 'sulla-desktop-control',
      controlServiceToken: this.required('SULLA_LOAD_CONTROL_TOKEN'),
      approvalServiceId: 'sulla-desktop-approval',
      approvalServiceToken: this.required('SULLA_LOAD_APPROVAL_TOKEN'),
      filesServiceId: 'sulla-files',
      filesServiceToken: this.required('SULLA_LOAD_FILES_TOKEN'),
      bootstrapServiceId: 'sulla-desktop-bootstrap',
      bootstrapServiceToken: this.required('SULLA_LOAD_BOOTSTRAP_TOKEN'),
      tlsCertificatePath: this.required('SULLA_LOAD_VAULT_CERT'),
      tlsPrivateKeyPath: this.required('SULLA_LOAD_VAULT_KEY'),
      humanUiOrigin: `https://${ VAULT_HOST }:${ VAULT_PORT }`,
      auditSpoolDir: this.required('SULLA_LOAD_AUDIT_DIR'),
      profileProvisioningEnabled: false,
    };
  }

  identities() {
    return {
      broker: this.required('SULLA_LOAD_BROKER_TOKEN'),
      control: this.required('SULLA_LOAD_CONTROL_TOKEN'),
      approval: this.required('SULLA_LOAD_APPROVAL_TOKEN'),
      files: this.required('SULLA_LOAD_FILES_TOKEN'),
      bootstrap: this.required('SULLA_LOAD_BOOTSTRAP_TOKEN'),
    };
  }

  required(name) {
    const value = this.environment[name]?.trim();
    if (!value) throw new Error('T1 test launcher configuration is incomplete');
    return value;
  }

  recordArrival(requestId) {
    if (this.requestTimings.size >= 10_000) {
      const oldest = this.requestTimings.keys().next().value;
      if (oldest) this.requestTimings.delete(oldest);
    }
    this.requestTimings.set(requestId, process.hrtime.bigint().toString());
  }

  async readCgroupOomKillCount() {
    try {
      const events = await readFile('/sys/fs/cgroup/memory.events', 'utf8');
      const count = Number(/^oom_kill\s+(\d+)$/m.exec(events)?.[1] ?? NaN);
      return Number.isSafeInteger(count) ? count : null;
    } catch { return null; }
  }

  async readProcessHandles() {
    const names = await readdir('/proc/self/fd');
    const targets = await Promise.all(names.map(async name => {
      try { return await readlink(`/proc/self/fd/${ name }`); }
      catch { return ''; }
    }));
    return { fdCount: names.length, socketCount: targets.filter(target => target.startsWith('socket:[')).length };
  }
}

try {
  await new ImageVaultProcess().run();
} catch {
  // Do not print environment, connection details, synthetic tokens, or raw module errors to Docker logs.
  process.stderr.write('T1 test-only image launcher failed closed; diagnostic details were withheld.\n');
  process.exitCode = 1;
}
