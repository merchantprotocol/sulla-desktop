// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createApp } from './app.js';
import { LegacyOutboundAuditPruner } from './auditRetention.js';
import { LocalVaultAuthority } from './localAuthority.js';
import { readFile } from 'node:fs/promises';
import https from 'node:https';
import { ensureDesktopAccount } from './auth.js';
import { loadConfig } from './config.js';
import { connectDatabase, migrate, untilDatabaseReady } from './db.js';
import { ProcessGuard } from './ProcessGuard.js';
import { StartupFailureReporter } from './StartupFailureReporter.js';
import type { StartupFailureStage } from './StartupFailureReporter.js';
import { VaultRepositories } from './repositories/VaultRepositories.js';
import { VaultProfileSessionFactory } from './profiles/VaultProfileSessionFactory.js';
import { VaultCallInstrumentation } from './observability/VaultCallInstrumentation.js';
import { VaultVitals } from './observability/VaultVitals.js';
import { EventLoopLagMonitor } from './observability/EventLoopLagMonitor.js';
import { AdmissionController } from './http/AdmissionController.js';
import { DatabaseHealthMonitor } from './health/DatabaseHealthMonitor.js';
import { PostgresVaultHealthRepository } from './repositories/PostgresVaultHealthRepository.js';

class VaultStartup {
  private readonly failureReporter = new StartupFailureReporter();

  async start(): Promise<void> {
    const guard = new ProcessGuard({
      name: 'sulla-vault',
      // Startup stage codes until listen succeeds, then VAULT_RUNTIME_FATAL with name + stack frames.
      onFatal: (reason, error) => this.failureReporter.reportFatal(reason, error),
    }).catchCrashes();
    let startupStage: StartupFailureStage = 'config';
    let healthMonitor: DatabaseHealthMonitor | undefined;
    let vitals: VaultVitals | undefined;

    try {
      const config = loadConfig();
      startupStage = 'database';
      const db = await connectDatabase(config);
      startupStage = 'migrations';
      await untilDatabaseReady('migrations', () => migrate(db));

      // Desktop account bootstrap is a database operation; TLS files below are the key material.
      startupStage = 'database';
      const profileSessions = new VaultProfileSessionFactory(db, config.profileProvisioningEnabled ?? false);
      const repositories = new VaultRepositories(profileSessions.legacy());
      await untilDatabaseReady('desktop account', () => ensureDesktopAccount(db, config, repositories));

      startupStage = 'startup';
      const localAuthority = new LocalVaultAuthority(db, config, undefined, repositories);
      const buildCommitSha = process.env.SULLA_VAULT_COMMIT_SHA ?? 'unknown';
      const callInstrumentation = new VaultCallInstrumentation();
      const eventLoopLag = new EventLoopLagMonitor();
      const admissionController = new AdmissionController({
        budgetBytes: config.brokerMemoryBudgetBytes,
        eventLoopLagP99Ms: () => eventLoopLag.p99Ms(),
        eventLoopLagThresholdMs: config.brokerEventLoopLagThresholdMs,
      });

      // Probe in the background so /healthz never waits for a pool client under CPU starvation.
      healthMonitor = new DatabaseHealthMonitor(new PostgresVaultHealthRepository(db));
      await healthMonitor.start();
      const app = createApp(db, config, { localAuthority, callInstrumentation, admissionController, buildCommitSha, healthCheck: healthMonitor });
      // Background, batched, lock-free sweep of legacy agent-use rows; failures retry on next start.
      void new LegacyOutboundAuditPruner(repositories.legacyAudit).prune().catch((error) => console.warn(`sulla-vault: audit row cleanup stopped (${ (error as Error).message }); it resumes on next start`));

      startupStage = 'key-material';
      if (!config.tlsCertificatePath || !config.tlsPrivateKeyPath) {
        throw new Error('Desktop vault TLS identity is required');
      }
      const certificate = await readFile(config.tlsCertificatePath);
      const privateKey = await readFile(config.tlsPrivateKeyPath);

      startupStage = 'startup';
      const server = https.createServer({ cert: certificate, key: privateKey }, app);
      callInstrumentation.attach(server);
      vitals = new VaultVitals(db, callInstrumentation.metrics, undefined, 10_000, admissionController, eventLoopLag).start();
      console.info(`[VaultBuildIdentity] ${ JSON.stringify({ commitSha: buildCommitSha }) }`);

      startupStage = 'listen';
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
          server.removeListener('error', onError);
          reject(error);
        };
        server.once('error', onError);
        server.listen(config.port, '0.0.0.0', () => {
          server.removeListener('error', onError);
          resolve();
        });
      });
      this.failureReporter.markStarted();
      console.log(`sulla-vault listening on :${ config.port } (${ config.mode } mode)`);

      // Always exits: before, an open keep-alive connection kept the process up until Docker killed it.
      guard.handleSignals(async() => {
        healthMonitor?.stop();
        vitals?.stop();
        server.closeIdleConnections();
        server.close();
        await localAuthority.outboundAuditSink.close();
        await db.end();
      });
    } catch (error) {
      healthMonitor?.stop();
      vitals?.stop();
      this.failureReporter.report(error, startupStage);
    }
  }
}

void new VaultStartup().start();
