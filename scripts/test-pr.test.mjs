// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import { CiFailureReporter, CommandFailedError, OutputTail, PerPrTestRunner, ProcessRunner } from './test-pr.mjs';

class RecordingReporter extends CiFailureReporter {
  constructor() {
    super({ write: text => this.lines.push(text) });
    this.lines = [];
  }
}

class SilentOutput {
  log() {}
  error() {}
}

class ScriptedProcessRunner {
  constructor(failures = {}) {
    this.failures = failures;
  }

  async run(command, args) {
    const failure = this.failures[args[0] === 'vitest' ? 'vitest' : args[0]];
    if (failure) throw failure;
  }
}

class FixedSelector {
  constructor(files) {
    this.files = files;
  }

  async select() {
    if (this.files instanceof Error) throw this.files;
    return this.files;
  }
}

async function runWith(processRunner, selector = new FixedSelector(['pkg/sulla-desktop/agent/services/Example.ts'])) {
  const reporter = new RecordingReporter();
  const previous = process.exitCode;
  const runner = new PerPrTestRunner({ processRunner, selector, output: new SilentOutput(), vitestArgs: [], reporter });
  await runner.run();
  const exitCode = process.exitCode;
  process.exitCode = previous;
  return { exitCode, annotations: reporter.lines };
}

test('annotation data escapes %, CR and LF so a multi-line cause stays one workflow command', () => { // risk: CI diagnosis — an unescaped newline truncates the annotation
  const line = new CiFailureReporter().format('vitest failed', 'Error: 100% broken\r\nat import x.spec.ts');
  assert.equal(line, '::error title=test-pr::vitest failed: Error: 100%25 broken%0D%0Aat import x.spec.ts\n');
  assert.equal(line.split('\n').length, 2);
});

test('annotation property values also escape : and ,', () => { // risk: CI diagnosis — malformed title property drops the annotation
  assert.equal(CiFailureReporter.escapeProperty('a:b,c%\n'), 'a%3Ab%2Cc%25%0A');
});

test('ANSI colour codes are stripped from the annotation', () => { // risk: CI diagnosis — escape codes make the cause unreadable via the API
  const line = new CiFailureReporter().format('vitest failed', '\u001b[31mFAIL\u001b[39m x.spec.ts');
  assert.equal(line, '::error title=test-pr::vitest failed: FAIL x.spec.ts\n');
});

test('a failed command is described with its command line, exit code and output tail', () => { // risk: CI diagnosis
  const error = new CommandFailedError('yarn', ['vitest', 'run'], 1, 'No test files found, exiting with code 1');
  assert.equal(new CiFailureReporter().describe('vitest failed', error),
    '::error title=test-pr::vitest failed: yarn vitest run exited 1:%0ANo test files found, exiting with code 1\n');
});

test('the output tail keeps only the last N non-blank lines, including an unterminated final line', () => { // risk: CI diagnosis — the real cause is at the end of the output
  const tail = new OutputTail(3);
  tail.push('one\n\ntwo\nthr');
  tail.push('ee\nfour\nfive');
  assert.equal(tail.text(), 'three\nfour\nfive');
});

test('a failing architecture guard is annotated and still exits 1', async () => { // risk: CI diagnosis + unchanged pass/fail
  const guardFailure = new CommandFailedError('node', ['scripts/architecture-guard/guard.mjs'], 1, 'long-file  pkg/x.ts (512 lines)');
  const { exitCode, annotations } = await runWith(new ScriptedProcessRunner({ 'scripts/architecture-guard/guard.mjs': guardFailure }));
  assert.equal(exitCode, 1);
  assert.deepEqual(annotations, ['::error title=test-pr::architecture guard failed: node scripts/architecture-guard/guard.mjs exited 1:%0Along-file  pkg/x.ts (512 lines)\n']);
});

test('a failing git selection is annotated as a selection failure', async () => { // risk: CI diagnosis
  const gitFailure = new CommandFailedError('git', ['merge-base', 'origin/main', 'HEAD'], 128, 'fatal: Not a valid object name origin/main');
  const { exitCode, annotations } = await runWith(new ScriptedProcessRunner(), new FixedSelector(gitFailure));
  assert.equal(exitCode, 1);
  assert.match(annotations[0], /^::error title=test-pr::changed-file selection failed: git merge-base origin\/main HEAD exited 128:%0Afatal: Not a valid object name origin\/main\n$/);
});

test('a vitest failure before any test runs is annotated with its output', async () => { // risk: CI diagnosis — collection errors had no annotation
  const vitestFailure = new CommandFailedError('yarn', ['vitest', 'related'], 1, 'Error: Cannot find module ./Missing');
  const { exitCode, annotations } = await runWith(new ScriptedProcessRunner({ vitest: vitestFailure }));
  assert.equal(exitCode, 1);
  assert.match(annotations[0], /^::error title=test-pr::vitest failed: yarn vitest related exited 1:%0AError: Cannot find module .\/Missing\n$/);
});

test('a budget overrun still exits 124 and names the stage that was running', async () => { // risk: unchanged exit codes
  const overrun = Object.assign(new Error('TEST_BUDGET_EXCEEDED'), { commandLine: 'yarn vitest related', tail: 'still running' });
  const { exitCode, annotations } = await runWith(new ScriptedProcessRunner({ vitest: overrun }));
  assert.equal(exitCode, 124);
  assert.match(annotations[0], /^::error title=test-pr::TEST BUDGET EXCEEDED \(>60s\) during: vitest: yarn vitest related:%0Astill running\n$/);
});

test('a passing run emits no annotation and leaves the exit code alone', async () => { // risk: unchanged pass/fail
  const { exitCode, annotations } = await runWith(new ScriptedProcessRunner());
  assert.equal(exitCode, undefined);
  assert.deepEqual(annotations, []);
});

test('the real process runner captures a failing child\'s stderr in the error', async () => { // risk: CI diagnosis — tail must come from the real child output
  const runner = new ProcessRunner({ output: new SilentOutput() });
  const deadline = performance.now() + 10_000;
  const failure = await runner.run(process.execPath, ['-e', 'console.error("boom from child"); process.exit(3)'], deadline).catch(error => error);
  assert.ok(failure instanceof CommandFailedError);
  assert.equal(failure.code, 3);
  assert.match(failure.tail, /boom from child/);
});

test('uncaught exceptions and unhandled rejections are annotated and fail the run', () => { // risk: CI diagnosis — a crash in the script itself
  const reporter = new RecordingReporter();
  const proc = Object.assign(new EventEmitter(), { exitCode: undefined });
  const originalError = console.error;
  console.error = () => {};
  try {
    reporter.installProcessHandlers(proc);
    proc.emit('unhandledRejection', new Error('selector exploded'));
  } finally {
    console.error = originalError;
  }
  assert.equal(proc.exitCode, 1);
  assert.match(reporter.lines[0], /^::error title=test-pr::test-pr.mjs crashed \(unhandled rejection\): Error: selector exploded%0A/);
});
