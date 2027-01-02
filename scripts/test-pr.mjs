// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { AgentRelatedPlan } from './agent-related-plan.mjs';

const MAX_DIAGNOSTIC_BYTES = 32 * 1024;

function captureText(target, chunk) {
  const remaining = MAX_DIAGNOSTIC_BYTES - Buffer.byteLength(target.text);
  if (remaining <= 0) return { ...target, truncated: true };
  const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  if (bytes.length <= remaining) return { text: target.text + bytes.toString('utf8'), truncated: target.truncated };
  return { text: target.text + bytes.subarray(0, remaining).toString('utf8'), truncated: true };
}

function diagnosticFrom(error) {
  const parts = [error instanceof Error ? error.message : String(error)];
  for (const [label, text] of [['stdout', error?.stdout], ['stderr', error?.stderr]]) {
    if (text) parts.push(`${label}:\n${text}${error?.[`${label}Truncated`] ? '\n[output truncated]' : ''}`);
  }
  return parts.join('\n\n').slice(0, MAX_DIAGNOSTIC_BYTES);
}

function escapeWorkflowCommand(value) {
  return value.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A').replace(/:/g, '%3A').replace(/,/g, '%2C');
}

function escapeHtml(value) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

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
      const child = this.spawnProcess(command, args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = { text: '', truncated: false };
      let stderr = { text: '', truncated: false };
      child.stdout?.on('data', chunk => { process.stdout.write(chunk); stdout = captureText(stdout, chunk) });
      child.stderr?.on('data', chunk => { process.stderr.write(chunk); stderr = captureText(stderr, chunk) });
      const withOutput = error => Object.assign(error, {
        stdout: stdout.text,
        stderr: stderr.text,
        stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated,
      });
      let finished = false;
      const timer = setTimeout(() => {
        if (finished) return;
        try { process.kill(-child.pid, 'SIGTERM') } catch {}
        setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL') } catch {} }, 250).unref();
        reject(withOutput(new Error('TEST_BUDGET_EXCEEDED')));
      }, remaining);
      child.once('error', error => { finished = true; clearTimeout(timer); reject(withOutput(error)) });
      child.once('close', (code, signal) => {
        finished = true;
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(withOutput(new Error(`${ command } exited ${ code ?? signal }`)));
      });
    });
  }

  capture(command, args, deadline) {
    const remaining = deadline - this.clock.now();
    if (remaining <= 0) return Promise.reject(new Error('TEST_BUDGET_EXCEEDED'));
    return new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = { text: '', truncated: false };
      let finished = false;
      let killTimer;
      const child = this.spawnProcess(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      const withOutput = error => Object.assign(error, {
        stdout: stdout.slice(0, MAX_DIAGNOSTIC_BYTES),
        stderr: stderr.text,
        stdoutTruncated: Buffer.byteLength(stdout) > MAX_DIAGNOSTIC_BYTES,
        stderrTruncated: stderr.truncated,
      });
      const timer = setTimeout(() => {
        if (finished) return;
        finished = true;
        try { child.kill('SIGTERM') } catch {}
        killTimer = setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, 250);
        killTimer.unref();
        reject(withOutput(new Error('TEST_BUDGET_EXCEEDED')));
      }, remaining);
      child.stdout.on('data', chunk => { stdout += chunk });
      child.stderr?.on('data', chunk => { process.stderr.write(chunk); stderr = captureText(stderr, chunk) });
      child.once('error', error => {
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        if (finished) return;
        finished = true;
        reject(withOutput(error));
      });
      child.once('close', code => {
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        if (finished) return;
        finished = true;
        if (code === 0) resolve(stdout.trim());
        else reject(withOutput(new Error(`${ command } exited ${ code }`)));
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
  static budgetMs = 90_000;
  static heartbeatReplySpecs = [
    'pkg/sulla-desktop/pages/chat/services/PersonaAdapter.spec.ts',
    'pkg/sulla-desktop/pages/chat/components/transcript/TranscriptReporting.spec.ts',
    'pkg/sulla-desktop/agent/database/models/ConversationThreadStore.spec.ts',
    'pkg/sulla-desktop/agent/tests/Unit/Renderer/ChatInterfaceHeartbeatRemount.spec.ts',
  ];
  static smokeSpecs = [
    'pkg/sulla-desktop/agent/tests/Characterization/ModelRouting/modelRouting.spec.ts',
    'pkg/sulla-desktop/agent/tests/Characterization/Workflows/ExtensionHooks.spec.ts',
    'pkg/sulla-desktop/agent/tests/Unit/Repositories/AgentJobRepository.spec.ts',
  ];

  // vitestArgs: extra CLI args forwarded to vitest (e.g. CI's --reporter flags).
  constructor({ processRunner = new ProcessRunner(), selector, clock = performance, output = console, vitestArgs = process.argv.slice(2) } = {}) {
    this.processRunner = processRunner;
    this.vitestArgs = vitestArgs;
    this.shard = vitestArgs.find(argument => argument.startsWith('--shard='))?.slice('--shard='.length) ?? '1/1';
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
      const changedSpecs = files.filter(file => file.endsWith('.spec.ts'));
      // Every changed spec remains in the merge-gating PR lane. The fixed
      // smoke specs are unrelated extras, so add them only when this diff has
      // no changed test file to exercise the shared test infrastructure.
      let testFiles = changedSpecs.length > 0
        ? [...new Set(changedSpecs)]
        : PerPrTestRunner.smokeSpecs;
      // This allowlist is itself the gate that made the heartbeat regressions
      // runnable. Exercise every protected story whenever it changes so
      // passWithNoTests cannot turn another allowlist edit into a false green.
      if (files.includes('vitest.agent.config.mts')) {
        testFiles = [...new Set([...testFiles, ...PerPrTestRunner.heartbeatReplySpecs])];
      }
      return {
        mode: 'smoke',
        source: changedSpecs.length > 0 ? 'changed-specs' : 'fixed-smoke',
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
    this.output.log(`::notice title=PR-test-phase::shard=${ this.shard } phase=${ phase } status=${ status } phaseElapsedMs=${ phaseElapsedMs } elapsedMs=${ elapsedMs } remainingMs=${ remainingMs }`);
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
      let selection = this.createSelection(files);
      const planned = process.env.SULLA_AGENT_TEST_PLAN;
      if (planned) {
        const plan = AgentRelatedPlan.parse(planned, process.env.GITHUB_SHA);
        if (plan.route === 'overflow') {
          if (selection.mode !== 'related') throw new Error('Overflow plan does not match the PR selector');
          selection = {
            mode: 'direct',
            source: 'overflow-plan',
            testFiles: plan.direct,
            args: ['run', '--config', 'vitest.agent.config.mts', ...plan.direct],
          };
        } else if (Array.isArray(plan.related) && plan.related.length > 0 && selection.mode === 'related') {
          selection = {
            mode: 'related',
            source: 'related-plan',
            testFiles: plan.related,
            args: ['run', '--config', 'vitest.agent.config.mts', ...plan.related],
          };
        }
      }
      this.output.log(`::notice title=PR-test-selection::shard=${ this.shard } testFileCount=${ selection.testFiles.length } testFileListSizeBytes=${ Buffer.byteLength(selection.testFiles.join('\n')) } changedFileCount=${ files.length } changedFileListSizeBytes=${ Buffer.byteLength(files.join('\n')) } selectionMode=${ selection.mode } selectionSource=${ selection.source ?? 'related-files' }`);
      const proofDelay = Number.parseInt(process.env.TEST_PR_BUDGET_PROOF_DELAY_MS ?? '0', 10);
      if (proofDelay > 0) await this.runPhase('budget-proof-delay', () => this.processRunner.run(process.execPath, ['-e', `setTimeout(() => {}, ${ proofDelay })`], deadline), started, deadline);
      if (selection.mode === 'direct' && selection.testFiles.length === 0) {
        this.output.log(`::notice title=PR-test-overflow-empty-direct::shard=${this.shard} capped=0 fullRequired=true`);
      }
      if (files.length > 0 && (selection.mode !== 'direct' || selection.testFiles.length > 0)) {
        this.output.log(selection.mode === 'direct' ? 'Running changed and depth-one direct-importer specs.'
          : selection.mode === 'smoke'
          ? selection.source === 'changed-specs'
            ? 'Sensitive test infrastructure changed; running every changed spec.'
            : 'Sensitive test infrastructure changed; no spec changed, running the fixed smoke set.'
          : 'Running related specs only.');
        await this.runPhase('vitest', () => this.processRunner.run('yarn', ['vitest', ...selection.args, ...this.vitestArgs], deadline), started, deadline);
      }
      this.output.log(`Per-PR tests completed in ${ ((this.clock.now() - started) / 1_000).toFixed(2) }s (budget: 60s).`);
    } catch (error) {
      if (this.currentPhase !== 'vitest') {
        const diagnostic = diagnosticFrom(error);
        const errorMessage = error instanceof Error ? error.message : String(error);
        const outputDetail = [error?.stderr, error?.stdout].find(Boolean)?.split(/\r?\n/).filter(Boolean).join(' | ').slice(0, 500);
        const annotation = `${this.currentPhase}: ${errorMessage}${outputDetail ? ` — ${outputDetail}` : ''}`;
        this.output.error(`::error title=Agent-tests setup failed before Vitest::${escapeWorkflowCommand(annotation)}`);
        const summaryPath = process.env.GITHUB_STEP_SUMMARY;
        if (summaryPath) {
          appendFileSync(summaryPath,
            `### Agent-tests setup failed before Vitest\n\nPhase: \`${this.currentPhase}\`\n\n<pre>${escapeHtml(diagnostic)}</pre>\n`);
        }
      }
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
