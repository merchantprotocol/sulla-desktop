// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

  capture(command, args) {
    return new Promise((resolve, reject) => {
      let stdout = '';
      const child = this.spawnProcess(command, args, { stdio: ['ignore', 'pipe', 'inherit'] });
      child.stdout.on('data', chunk => { stdout += chunk });
      child.once('error', reject);
      child.once('exit', code => code === 0 ? resolve(stdout.trim()) : reject(new Error(`${ command } exited ${ code }`)));
    });
  }
}

export class ChangedFileSelector {
  constructor(
    processRunner,
    baseRef = process.env.TEST_PR_BASE_REF ?? 'origin/main',
    headRef = process.env.TEST_PR_HEAD_REF ?? 'HEAD',
  ) {
    this.processRunner = processRunner;
    this.baseRef = baseRef;
    this.headRef = headRef;
  }

  async select() {
    const mergeBase = await this.processRunner.capture('git', ['merge-base', this.baseRef, this.headRef]);
    const diffBase = await this.resolveDiffBase(mergeBase);
    const outputs = await Promise.all([
      this.processRunner.capture('git', ['diff', '--name-only', '--diff-filter=ACMR', diffBase, this.headRef, '--']),
      this.processRunner.capture('git', ['diff', '--name-only', '--diff-filter=ACMR', '--']),
      this.processRunner.capture('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '--']),
    ]);
    return [...new Set(outputs.flatMap(value => value.split('\n')).filter(Boolean))].sort();
  }

  async resolveDiffBase(mergeBase) {
    const mergeCommits = await this.processRunner.capture('git', [
      'rev-list', '--first-parent', '--merges', `${mergeBase}..${this.headRef}`,
    ]);
    for (const mergeCommit of mergeCommits.split('\n').filter(Boolean)) {
      const parents = (await this.processRunner.capture('git', ['rev-list', '--parents', '-n', '1', mergeCommit])).split(' ');
      const [, firstParent, secondParent] = parents;
      // A sync PR's head is a merge commit whose first parent is the PR base. Its second parent
      // is already tested on main, so select the branch-side delta and avoid replaying main's suite.
      if (firstParent === mergeBase && secondParent) return secondParent;
    }
    return mergeBase;
  }
}

class PerPrTestRunner {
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
  }

  requiresSmoke(files) {
    return files.some(file => /(^|\/)(package\.json|yarn\.lock|vitest[^/]*|test[^/]*config|scripts\/test-pr\.mjs)$/.test(file)
      || file.includes('/tests/Support/') || file.includes('/test-kit/') || file.includes('/test-utils/'));
  }

  async run() {
    const started = this.clock.now();
    const deadline = started + PerPrTestRunner.budgetMs;
    try {
      await this.processRunner.run('node', ['scripts/architecture-guard/guard.mjs'], deadline);
      const files = await this.selector.select();
      this.output.log(`Changed files (${ files.length }): ${ files.join(', ') || '(none)' }`);
      const proofDelay = Number.parseInt(process.env.TEST_PR_BUDGET_PROOF_DELAY_MS ?? '0', 10);
      if (proofDelay > 0) await this.processRunner.run(process.execPath, ['-e', `setTimeout(() => {}, ${ proofDelay })`], deadline);
      if (files.length > 0) {
        const changedSpecs = files.filter(file => file.endsWith('.spec.ts'));
        const selection = this.requiresSmoke(files)
          ? ['run', '--config', 'vitest.agent.config.mts', ...new Set([...PerPrTestRunner.smokeSpecs, ...changedSpecs])]
          : ['related', ...files, '--run', '--config', 'vitest.agent.config.mts'];
        this.output.log(this.requiresSmoke(files) ? 'Sensitive test infrastructure changed; running the fast smoke set.' : 'Running related specs only.');
        await this.processRunner.run('yarn', ['vitest', ...selection, ...this.vitestArgs], deadline);
      }
      this.output.log(`Per-PR tests completed in ${ ((this.clock.now() - started) / 1_000).toFixed(2) }s (budget: 60s).`);
    } catch (error) {
      if (error instanceof Error && error.message === 'TEST_BUDGET_EXCEEDED') {
        this.output.error("TEST BUDGET EXCEEDED: per-PR tests took >60s — make them faster, don't raise the budget (see ARCHITECTURE-GUARD.md)");
      } else this.output.error(error);
      process.exitCode = error instanceof Error && error.message === 'TEST_BUDGET_EXCEEDED' ? 124 : 1;
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await new PerPrTestRunner().run();
}
