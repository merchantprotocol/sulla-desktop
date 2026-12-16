// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { BaseSequencer } from 'vitest/node';

import { AgentShardSequencer, AgentTestFailureSummary } from './pr-shard-telemetry.mjs';
import { PerPrTestRunner } from './test-pr.mjs';

test('telemetry returns the native shard partition in native order', async() => {
  // risk: dropping or duplicating PR coverage when recording inventory
  const root = process.cwd();
  const specs = Array.from({ length: 19 }, (_, i) => ({ moduleId: resolve(root, `test-${i}.spec.ts`) }));
  const selected = [];
  for (let index = 1; index <= 4; index++) {
    const context = { config: { root, shard: { index, count: 4 } } };
    const native = await new BaseSequencer(context).shard(specs);
    const instrumented = await new AgentShardSequencer(context).shard(specs);
    assert.deepEqual(instrumented, native);
    instrumented.forEach((spec, i) => assert.equal(spec, native[i]));
    selected.push(...instrumented);
  }
  assert.deepEqual(selected.map(spec => spec.moduleId).sort(), specs.map(spec => spec.moduleId).sort());
});

test('runner keeps selection, one deadline and exit 124 when an instrumented Vitest run times out', async() => {
  // risk: instrumentation silently reduces the test surface or weakens the time gate
  const priorExitCode = process.exitCode;
  let now = 100;
  const errors = [];
  const calls = [];
  const paths = ['pkg/sulla-desktop/agent/controllers/example.ts', 'pkg/sulla-desktop/agent/tests/example.spec.ts'];
  const reporter = '--reporter=./scripts/pr-shard-telemetry.mjs';
  const runner = new PerPrTestRunner({
    clock: { now: () => now },
    selector: { select: async() => paths },
    output: { log() {}, error: message => errors.push(message) },
    vitestArgs: ['--shard=2/4', reporter],
    processRunner: {
      async run(command, args, deadline) {
        calls.push({ command, args, deadline });
        if (command === 'yarn') {
          now = deadline;
          throw new Error('TEST_BUDGET_EXCEEDED');
        }
      },
    },
  });
  try {
    await runner.run();
    // The deadline follows the runner's own budget, so raising the budget (#3947) cannot desync this spec.
    const budget = PerPrTestRunner.budgetMs;
    const deadline = 100 + budget;
    assert.deepEqual(calls, [
      { command: 'node', args: ['scripts/architecture-guard/guard.mjs'], deadline },
      { command: 'yarn', args: ['vitest', 'related', ...paths, '--run', '--config', 'vitest.agent.config.mts', '--shard=2/4', reporter], deadline },
    ]);
    assert.equal(process.exitCode, 124);
    assert.match(errors[0], new RegExp(`timeout phase=vitest elapsedMs=${budget} remainingMs=0 budgetMs=${budget}`));
  } finally {
    process.exitCode = priorExitCode;
  }
});

// Story: Jonathon can see why an agent-tests shard failed before Vitest so CI failures can be fixed instead of hidden behind a generic exit code.
// Asked: 2026-12-08 · Source: published-agents CI task brief
// Catches: a setup failure that omits its diagnostic from the GitHub step summary and error annotation.
test('runner publishes pre-Vitest diagnostics to the step summary and error annotation', async() => {
  const priorExitCode = process.exitCode;
  const priorSummaryPath = process.env.GITHUB_STEP_SUMMARY;
  const directory = mkdtempSync(join(tmpdir(), 'sulla-pr-test-summary-'));
  const summaryPath = join(directory, 'summary.md');
  const errors = [];
  writeFileSync(summaryPath, '');
  process.env.GITHUB_STEP_SUMMARY = summaryPath;

  const runner = new PerPrTestRunner({
    clock: { now: () => 0 },
    selector: { select: async() => { throw new Error('Vitest must not start after setup fails') } },
    output: { log() {}, error: message => errors.push(message) },
    vitestArgs: ['--shard=1/4'],
    processRunner: {
      async run() {
        const error = new Error('node exited 1');
        error.stderr = 'architecture-guard: FAILED (1 problem).\n  ✗ agent test setup diagnostic';
        throw error;
      },
    },
  });

  try {
    await runner.run();
    const summary = readFileSync(summaryPath, 'utf8');
    assert.match(summary, /Agent-tests setup failed before Vitest/);
    assert.match(summary, /architecture-guard: FAILED/);
    assert.match(summary, /agent test setup diagnostic/);
    assert.ok(errors.some(message => String(message).includes('::error title=Agent-tests setup failed before Vitest::')));
    assert.ok(errors.some(message => String(message).includes('agent test setup diagnostic')));
    assert.equal(process.exitCode, 1);
  } finally {
    process.exitCode = priorExitCode;
    if (priorSummaryPath === undefined) delete process.env.GITHUB_STEP_SUMMARY;
    else process.env.GITHUB_STEP_SUMMARY = priorSummaryPath;
    rmSync(directory, { recursive: true, force: true });
  }
});

// Story: A maintainer can see every failing test file and name from agent-tests so GitHub's annotation cap cannot hide epic regressions.
// Asked: 2026-12-08 · Source: published-agents CI task brief
// Catches: failure annotations being truncated at GitHub's per-step limit before the full test list is visible.
test('failure summary lists every unique test while keeping the annotation count under GitHub’s cap', () => {
  const summary = new AgentTestFailureSummary();
  const emitted = [];
  const annotation = index => `::error file=pkg/agent/Failure${index}.spec.ts,line=${index},title=Vitest failure::pkg/agent/Failure${index}.spec.ts > suite > test ${index}: assertion failed\n`;

  for (let index = 1; index <= 12; index++) summary.capture(annotation(index));
  summary.capture(annotation(1));
  const failures = summary.flush(line => emitted.push(line));

  assert.equal(failures.length, 12);
  assert.ok(failures.some(failure => failure.includes('Failure12.spec.ts') && failure.includes('test 12')));
  assert.ok(emitted[0].includes('Agent-tests failure summary'));
  assert.ok(emitted[0].includes('test 12'));
  assert.equal(emitted.length, 10);
  assert.ok(emitted.slice(1).every(line => line.startsWith('::error')));
});

// Story: A maintainer can tell which tests caused an unhandled Vitest error so the correct regression is fixed.
// Asked: 2026-12-08 · Source: published-agents CI task brief
// Catches: annotations for repeated errors in one file collapsing distinct failing test names into one entry.
test('failure summary keeps distinct test names from multiline unhandled-error annotations', () => {
  const summary = new AgentTestFailureSummary();
  const emitted = [];
  const annotation = name => `::error file=pkg/sulla-desktop/agent/services/PublishApprovalSettlement.ts,line=79,title=Unhandled error::Unhandled error: TypeError: this.lookup.openPublishApprovalsForFile is not a function%0AThis error originated in "pkg/sulla-desktop/agent/tests/Unit/Chat/RequestCardMatrix.spec.ts" test file.%0AThe latest test that might've caused it is "${name}".%0A`;

  summary.capture(annotation('shows a publish card in Detailed'));
  summary.capture(annotation('shows a publish card in Standard'));
  summary.capture(annotation('shows a publish card in Detailed'));
  const failures = summary.flush(line => emitted.push(line));

  assert.equal(failures.length, 2);
  assert.ok(failures.every(failure => failure.startsWith('pkg/sulla-desktop/agent/tests/Unit/Chat/RequestCardMatrix.spec.ts —')));
  assert.ok(failures.some(failure => failure.includes('shows a publish card in Detailed')));
  assert.ok(failures.some(failure => failure.includes('shows a publish card in Standard')));
  assert.ok(emitted[0].includes('shows a publish card in Detailed'));
  assert.ok(emitted[0].includes('shows a publish card in Standard'));
});

// Story: A developer can read full assertion diffs and app failure context for the affected Use Case specs in CI.
// Asked: 2026-12-08 · Source: PR #3569 full-diagnostics task
// Catches: the job summary reducing a failing Use Case assertion to its truncated first line.
test('failure summary preserves full Use Case diffs and app context in the step summary', () => {
  const priorSummaryPath = process.env.GITHUB_STEP_SUMMARY;
  const directory = mkdtempSync(join(tmpdir(), 'sulla-use-case-failure-summary-'));
  const summaryPath = join(directory, 'summary.md');
  const reporter = new AgentTestFailureSummary();
  const emitted = [];
  writeFileSync(summaryPath, '');
  process.env.GITHUB_STEP_SUMMARY = summaryPath;

  try {
    reporter.capture('::error file=pkg/sulla-desktop/agent/tests/Unit/Services/UseCaseFilesPendingRestart.spec.ts,line=334,title=Vitest failure::AssertionError: expected promise to reject%0A- Expected%3A rejection%0A+ Received%3A undefined%0A    at SullaUseCaseFiles.scan (/home/runner/pkg/sulla-desktop/main/sullaUseCaseFiles.ts:702:9)%0ACaused by: Error: conflicting publication');
    reporter.capture('::error file=pkg/sulla-desktop/agent/tests/Unit/Chat/RequestCardMatrix.spec.ts,line=61,title=Unrelated::unrelated failure');
    reporter.flush(line => emitted.push(line));

    const summary = readFileSync(summaryPath, 'utf8');
    assert.match(summary, /Full Vitest details for Use Case specs/);
    assert.match(summary, /UseCaseFilesPendingRestart\.spec\.ts/);
    assert.match(summary, /- Expected: rejection/);
    assert.match(summary, /\+ Received: undefined/);
    assert.match(summary, /First app stack frame:.*sullaUseCaseFiles\.ts:702:9/);
    assert.match(summary, /Error cause: Caused by: Error: conflicting publication/);
    assert.doesNotMatch(summary, /RequestCardMatrix\.spec\.ts/);
    assert.ok(emitted.some(line => line.includes('- Expected%3A rejection')));
  } finally {
    if (priorSummaryPath === undefined) delete process.env.GITHUB_STEP_SUMMARY;
    else process.env.GITHUB_STEP_SUMMARY = priorSummaryPath;
    rmSync(directory, { recursive: true, force: true });
  }
});
