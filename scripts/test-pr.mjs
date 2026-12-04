// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

class ProcessRunner {
  constructor({ spawnProcess = spawn, clock = performance, output = console } = {}) {
    this.spawnProcess = spawnProcess;
    this.clock = clock;
    this.output = output;
  }

  async run(command, args, deadline) {
    const remaining = deadline - this.clock.now();
    if (remaining <= 0) throw new Error('TEST_BUDGET_EXCEEDED');
    await new Promise((resolve, reject) => {
      const child = this.spawnProcess(command, args, { detached: true, stdio: 'inherit' });
      let finished = false;
      const timer = setTimeout(() => {
        if (finished) return;
        try { process.kill(-child.pid, 'SIGTERM') } catch {}
        setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL') } catch {} }, 250).unref();
        reject(new Error('TEST_BUDGET_EXCEEDED'));
      }, remaining);
      child.once('error', error => { finished = true; clearTimeout(timer); reject(error) });
      child.once('exit', (code, signal) => {
        finished = true;
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`${ command } exited ${ code ?? signal }`));
      });
    });
  }

  capture(command, args, deadline) {
    const remaining = deadline - this.clock.now();
    if (remaining <= 0) return Promise.reject(new Error('TEST_BUDGET_EXCEEDED'));
    return new Promise((resolve, reject) => {
      let stdout = '';
      let finished = false;
      let killTimer;
      const child = this.spawnProcess(command, args, { stdio: ['ignore', 'pipe', 'inherit'] });
      const timer = setTimeout(() => {
        if (finished) return;
        finished = true;
        try { child.kill('SIGTERM') } catch {}
        killTimer = setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, 250);
        killTimer.unref();
        reject(new Error('TEST_BUDGET_EXCEEDED'));
      }, remaining);
      child.stdout.on('data', chunk => { stdout += chunk });
      child.once('error', error => {
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        if (finished) return;
        finished = true;
        reject(error);
      });
      child.once('exit', code => {
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        if (finished) return;
        finished = true;
        if (code === 0) resolve(stdout.trim());
        else reject(new Error(`${ command } exited ${ code }`));
      });
    });
  }
}

class ChangedFileSelector {
  constructor(processRunner, baseRef = process.env.TEST_PR_BASE_REF ?? 'origin/main') {
    this.processRunner = processRunner;
    this.baseRef = baseRef;
  }

  async select(deadline) {
    const mergeBase = await this.processRunner.capture('git', ['merge-base', this.baseRef, 'HEAD'], deadline);
    const outputs = await Promise.all([
      this.processRunner.capture('git', ['diff', '--name-only', '--diff-filter=ACMR', mergeBase, '--'], deadline),
      this.processRunner.capture('git', ['diff', '--name-only', '--diff-filter=ACMR', '--'], deadline),
      this.processRunner.capture('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '--'], deadline),
    ]);
    return [...new Set(outputs.flatMap(value => value.split('\n')).filter(Boolean))].sort();
  }
}

export class PerPrTestRunner {
  static budgetMs = 60_000;
  static smokeSpecs = [
    'pkg/sulla-desktop/agent/tests/Characterization/ModelRouting/modelRouting.spec.ts',
    'pkg/sulla-desktop/agent/tests/Characterization/Workflows/ExtensionHooks.spec.ts',
    'pkg/sulla-desktop/agent/tests/Unit/Repositories/AgentJobRepository.spec.ts',
  ];

  // vitestArgs: extra CLI args forwarded to vitest (e.g. CI's --reporter flags).
  constructor({ processRunner = new ProcessRunner(), selector, clock = performance, output = console, vitestArgs = process.argv.slice(2) } = {}) {
    this.processRunner = processRunner;
    this.vitestArgs = vitestArgs;
    this.selector = selector ?? new ChangedFileSelector(processRunner);
    this.clock = clock;
    this.output = output;
    this.currentPhase = 'initialization';
  }

  requiresSmoke(files) {
    return files.some(file => /(^|\/)(package\.json|yarn\.lock|vitest[^/]*|test[^/]*config|scripts\/test-pr\.mjs)$/.test(file)
      || file.includes('/tests/Support/') || file.includes('/test-kit/') || file.includes('/test-utils/'));
  }

  createSelection(files) {
    if (this.requiresSmoke(files)) {
      // The PR lane stays fast on shared test infrastructure changes. All
      // changed characterization, feature, and non-agent specs still run in
      // the full suite (`yarn test:agent`); only changed agent unit specs join
      // the fixed smoke set here.
      const changedUnitSpecs = files.filter(file => file.startsWith('pkg/sulla-desktop/agent/tests/Unit/') && file.endsWith('.spec.ts'));
      const testFiles = [...new Set([...PerPrTestRunner.smokeSpecs, ...changedUnitSpecs])];
      return {
        mode: 'smoke',
        testFiles,
        args: ['run', '--config', 'vitest.agent.config.mts', ...testFiles],
      };
    }

    const testFiles = files.filter(file => file.endsWith('.spec.ts'));
    return {
      mode: 'related',
      testFiles,
      args: ['related', ...files, '--run', '--config', 'vitest.agent.config.mts'],
    };
  }

  reportPhase(phase, status, started, phaseStarted, deadline) {
    const now = this.clock.now();
    const elapsedMs = Math.max(0, Math.floor(now - started));
    const phaseElapsedMs = Math.max(0, Math.floor(now - phaseStarted));
    const remainingMs = Math.max(0, Math.floor(deadline - now));
    this.output.log(`::notice title=PR-test-phase::phase=${ phase } status=${ status } phaseElapsedMs=${ phaseElapsedMs } elapsedMs=${ elapsedMs } remainingMs=${ remainingMs }`);
  }

  async runPhase(phase, operation, started, deadline) {
    const phaseStarted = this.clock.now();
    this.currentPhase = phase;
    this.reportPhase(phase, 'start', started, phaseStarted, deadline);
    let reported = false;
    try {
      const result = await operation();
      if (this.clock.now() >= deadline) {
        this.reportPhase(phase, 'timeout', started, phaseStarted, deadline);
        reported = true;
        throw new Error('TEST_BUDGET_EXCEEDED');
      }
      this.reportPhase(phase, 'complete', started, phaseStarted, deadline);
      reported = true;
      return result;
    } catch (error) {
      if (!reported) {
        const status = error instanceof Error && error.message === 'TEST_BUDGET_EXCEEDED' ? 'timeout' : 'failed';
        this.reportPhase(phase, status, started, phaseStarted, deadline);
      }
      throw error;
    }
  }

  async run() {
    const started = this.clock.now();
    const deadline = started + PerPrTestRunner.budgetMs;
    try {
      await this.runPhase('architecture-guard', () => this.processRunner.run('node', ['scripts/architecture-guard/guard.mjs'], deadline), started, deadline);
      const files = await this.runPhase('changed-file-selection', () => this.selector.select(deadline), started, deadline);
      this.output.log(`Changed files (${ files.length }): ${ files.join(', ') || '(none)' }`);
      const selection = this.createSelection(files);
      this.output.log(`::notice title=PR-test-selection::testFileCount=${ selection.testFiles.length } testFileListSizeBytes=${ Buffer.byteLength(selection.testFiles.join('\n')) } changedFileCount=${ files.length } changedFileListSizeBytes=${ Buffer.byteLength(files.join('\n')) } selectionMode=${ selection.mode }`);
      const proofDelay = Number.parseInt(process.env.TEST_PR_BUDGET_PROOF_DELAY_MS ?? '0', 10);
      if (proofDelay > 0) await this.runPhase('budget-proof-delay', () => this.processRunner.run(process.execPath, ['-e', `setTimeout(() => {}, ${ proofDelay })`], deadline), started, deadline);
      if (files.length > 0) {
        this.output.log(selection.mode === 'smoke' ? 'Sensitive test infrastructure changed; running the fast smoke set and changed agent unit specs.' : 'Running related specs only.');
        await this.runPhase('vitest', () => this.processRunner.run('yarn', ['vitest', ...selection.args, ...this.vitestArgs], deadline), started, deadline);
      }
      this.output.log(`Per-PR tests completed in ${ ((this.clock.now() - started) / 1_000).toFixed(2) }s (budget: 60s).`);
    } catch (error) {
      if (error instanceof Error && error.message === 'TEST_BUDGET_EXCEEDED') {
        const elapsedMs = Math.max(0, Math.floor(this.clock.now() - started));
        const remainingMs = Math.max(0, Math.floor(deadline - this.clock.now()));
        this.output.error(`::error title=PR-test-budget-exceeded::timeout phase=${ this.currentPhase } elapsedMs=${ elapsedMs } remainingMs=${ remainingMs } budgetMs=${ PerPrTestRunner.budgetMs }`);
      } else this.output.error(error);
      process.exitCode = error instanceof Error && error.message === 'TEST_BUDGET_EXCEEDED' ? 124 : 1;
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await new PerPrTestRunner().run();
