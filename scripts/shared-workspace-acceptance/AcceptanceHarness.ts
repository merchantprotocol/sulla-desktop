// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';

import { AcceptanceReport } from './AcceptanceReport';
import { AgentLoadDriver } from './AgentLoadDriver';
import { CleanupLedger, SignalCleanupTrap } from './CleanupLedger';
import { DiskFloorError, DiskFloorGuard } from './DiskFloorGuard';
import type { HarnessOptions } from './HarnessOptions';
import { JoinEvidenceProbe } from './JoinEvidenceProbe';
import type { LocalGuestCommands } from './LocalGuestCommands';
import { PerfLogTurnSource } from './PerfLogTurnSource';
import { ReferenceChatProbe } from './ReferenceChatProbe';
import type { HarnessClock } from './SampleStats';
import { SharedWorkspaceSessions } from './SharedWorkspaceSessions';
import { SullaCliClient } from './SullaCliClient';
import { W1LatencyScenario } from './W1LatencyScenario';
import { W2JoinScenario } from './W2JoinScenario';
import { W3DiskScenario } from './W3DiskScenario';
import { W8CoexistenceScenario } from './W8CoexistenceScenario';
import { WorkspaceDiskProbe } from './WorkspaceDiskProbe';
import { WorkspaceHarnessServices } from './WorkspaceHarnessServices';
import { WorkspaceWarmer } from './WorkspaceWarmer';

export interface HarnessRun { report: AcceptanceReport | null; exitCode: number; message?: string }

/**
 * Runs the selected acceptance checks in a fixed order (W2, W3, W8, W1, W7),
 * each isolated so one failure is reported without skipping cleanup or the
 * others. Everything it starts is in one CleanupLedger, drained in `finally`
 * and on SIGINT/SIGTERM. It never starts a container of its own (only
 * `--warm` asks the real registry to, with no restart policy) and refuses to
 * start below the disk floor.
 */
export class AcceptanceHarness {
  private readonly ledger = new CleanupLedger();

  constructor(
    private readonly options: HarnessOptions,
    private readonly guest: LocalGuestCommands,
    private readonly clock: HarnessClock,
    private readonly log: (line: string) => void,
    private readonly proc: NodeJS.Process = process,
  ) {}

  async run(): Promise<HarnessRun> {
    const options = this.options;
    const runToken = `${ Date.now().toString(36) }${ Math.random().toString(36).slice(2, 6) }`;
    const guard = new DiskFloorGuard(this.guest, options.minFreeBytes);
    let diskAtStart;
    try {
      diskAtStart = await guard.assertRoom('run the acceptance harness');
    } catch (error) {
      if (error instanceof DiskFloorError) return { report: null, exitCode: 2, message: error.message };
      throw error;
    }
    const factory = new WorkspaceHarnessServices(this.guest, options.repo, options.image);
    const sessions = new SharedWorkspaceSessions(factory, this.guest, this.ledger, runToken);
    const evidence = new JoinEvidenceProbe(this.guest, this.clock);
    const disk = new WorkspaceDiskProbe(this.guest);
    const cli = new SullaCliClient(this.guest);
    const load = new AgentLoadDriver(cli, this.ledger, this.clock, { agentId: options.loadAgent, taskExtra: options.taskExtra, runToken }, this.log);
    const w2 = new W2JoinScenario(factory, sessions, evidence, guard, this.ledger, this.clock);
    const w3 = new W3DiskScenario(factory, sessions, disk, guard, this.ledger);
    const report = new AcceptanceReport({
      schemaVersion: 1, runToken, startedAt: new Date().toISOString(), repo: factory.layout.repo, mode: options.mode,
      options: { ...options, minFreeGb: options.minFreeBytes / 1e9 }, diskAtStart, results: {}, errors: {}, cleanup: [], pass: false,
    });

    if (options.dryRun) return this.dryRun(report, factory, cli);

    const trap = new SignalCleanupTrap(this.ledger, this.proc, this.log);
    trap.install();
    try {
      // Every scenario touches the workspace (W1/W7 measure W2 joins under load), so warm it first when asked.
      const warm = await new WorkspaceWarmer(factory, this.guest, guard, this.ledger, this.log).ensure(options.warm, options.keepWarmed);
      this.log(`[acceptance] workspace ${ factory.layout.containerName }: ${ warm.detail }${ warm.created ? ' (created by --warm)' : '' }`);
      const deadline = (extraMs: number) => () => Math.round((this.clock.epochNow() + options.rampTimeoutMs + extraMs) / 1000);
      const probeBudgetMs = options.samples * 10 * 60_000 + 15 * 60_000;
      await this.step(report, 'w2', options, async() => { report.data.results.w2 = await w2.run(options.joins, options.sparse) });
      await this.step(report, 'w3', options, async() => {
        report.data.results.w3 = options.mode === 'sandboxed'
          ? await w3.runSandboxed(options.extraAgents, load, deadline(15 * 60_000)(), options.rampTimeoutMs)
          : await w3.runShared(options.extraAgents, options.sparse);
      });
      await this.step(report, 'w8', options, async() => {
        report.data.results.w8 = await new W8CoexistenceScenario(this.guest, factory, load, w2)
          .run(options.w8Sandboxed, Math.min(3, options.joins), options.sparse, deadline(30 * 60_000)(), options.rampTimeoutMs);
      });
      const wantsLatency = options.scenarios.includes('w1') || options.scenarios.includes('w7');
      const perfLog = wantsLatency ? PerfLogTurnSource.discover(options.perfLog) : null;
      const probe = perfLog ? new ReferenceChatProbe(options.reference, cli, perfLog, this.ledger, this.clock, options.referenceAgent, options.taskExtra, this.log) : null;
      const underLoad = (agents: number) => w2.run(Math.min(3, options.joins), options.sparse, `w2-at-${ agents }`);
      await this.step(report, 'w1', options, async() => {
        report.data.results.w1 = await new W1LatencyScenario(load, probe!, guard, this.log)
          .run(options.levels, options.samples, options.mode, deadline(probeBudgetMs), options.rampTimeoutMs, underLoad);
      });
      await this.step(report, 'w7', options, async() => {
        report.data.results.w7 = await new W1LatencyScenario(load, probe!, guard, this.log)
          .run([options.levels[0], options.w7Agents], options.samples, options.mode, deadline(probeBudgetMs), options.rampTimeoutMs, underLoad);
      });
    } finally {
      const cleanup = await this.ledger.runAll();
      trap.uninstall();
      report.finish(cleanup);
    }
    if (options.jsonOut) fs.writeFileSync(options.jsonOut, report.json());
    return { report, exitCode: report.data.pass ? 0 : 1 };
  }

  private async step(report: AcceptanceReport, name: 'w1' | 'w2' | 'w3' | 'w7' | 'w8', options: HarnessOptions, body: () => Promise<void>): Promise<void> {
    if (!options.scenarios.includes(name)) return;
    this.log(`[acceptance] ${ name.toUpperCase() } starting`);
    try {
      await body();
    } catch (error) {
      report.data.errors[name] = error instanceof Error ? error.message : String(error);
      if (error instanceof DiskFloorError) this.log(`[acceptance] ${ error.message }`);
    }
  }

  private async dryRun(report: AcceptanceReport, factory: WorkspaceHarnessServices, cli: SullaCliClient): Promise<HarnessRun> {
    const checks: Record<string, string> = {};
    checks.workspace = await factory.isWarm().then(state => `${ state.warm ? 'warm' : 'NOT warm' } (${ state.detail })`, error => `error: ${ error.message }`);
    if (this.options.scenarios.some(name => name === 'w1' || name === 'w7')) {
      checks.perfLog = (() => {
        try { return PerfLogTurnSource.discover(this.options.perfLog).filePath } catch (error) { return `error: ${ (error as Error).message }` }
      })();
    }
    const spawnsAgents = this.options.scenarios.some(name => name === 'w1' || name === 'w7' || name === 'w8' || (name === 'w3' && this.options.mode === 'sandboxed'));
    if (spawnsAgents) {
      checks.sullaCli = await cli.call('agents/check_agent_jobs', { limit: 1 }).then(() => 'reachable', error => `error: ${ error.message }`);
    }
    report.data.errors = {};
    (report.data.options as Record<string, unknown>).dryRunChecks = checks;
    report.finish([]);
    report.data.pass = !Object.values(checks).some(value => value.startsWith('error') || value.startsWith('NOT'));
    return { report, exitCode: report.data.pass ? 0 : 1 };
  }
}
