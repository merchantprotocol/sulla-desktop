// SPDX-License-Identifier: GPL-2.0-or-later

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ChangedFiles, GitHubAnnotationReporter, TypecheckBaselineGate, TypeScriptDiagnostic } from './typecheck-gate.mjs';

test('reports only supplied new diagnostics as annotations and a step summary', () => {
  // risk: CI failures become unactionable when new diagnostics are hidden by baseline annotations.
  const commands = [];
  const summaries = [];
  const reporter = new GitHubAnnotationReporter({
    githubActions: true,
    summaryPath: '/github/step-summary.md',
    commandWriter: (value) => commands.push(value),
    summaryAppender: (path, value) => summaries.push([path, value]),
  });
  const diagnostics = [
    new TypeScriptDiagnostic('agent/services/Rate%Limiter.ts', 17, 'TS2322', 'bad 100% value\r\nuse a string'),
  ];

  reporter.beforeTypecheck();
  reporter.report('tsconfig.agent.json', diagnostics, ['agent/old.ts\tTS2307\tmissing module']);

  assert.deepEqual(commands, [
    '::remove-matcher owner=tsc::\n',
    '::error title=typecheck-gate 1 new error(s) in tsconfig.agent.json::agent/services/Rate%25Limiter.ts:17 TS2322 bad 100%25 value%0D%0Ause a string\n',
    '::error file=agent/services/Rate%25Limiter.ts,line=17,title=typecheck-gate new error TS2322::bad 100%25 value%0D%0Ause a string\n',
  ]);
  assert.deepEqual(summaries, [[
    '/github/step-summary.md',
    '## Typecheck gate: `tsconfig.agent.json`\n\n**New TypeScript errors: 1**\n\n- `agent/services/Rate%Limiter.ts:17 TS2322` bad 100% value\r\nuse a string\n\n**Stale baseline fingerprints: 1**\n\n- `agent/old.ts\tTS2307\tmissing module`\n\n',
  ]]);
});

test('lists every new diagnostic in one leading annotation, bounded in size', () => {
  // risk: CI failures become unactionable when GitHub drops annotations past the per-step cap.
  const commands = [];
  const reporter = new GitHubAnnotationReporter({ githubActions: true, commandWriter: (value) => commands.push(value) });
  const diagnostics = Array.from({ length: 12 }, (_, index) => new TypeScriptDiagnostic(`src/file${index}.ts`, index + 1, 'TS2345', 'bad argument'));

  reporter.report('tsconfig.typecheck.json', diagnostics, []);

  assert.equal(commands.length, 13);
  assert.match(commands[0], /^::error title=typecheck-gate 12 new error\(s\) in tsconfig.typecheck.json::/);
  for (const diagnostic of diagnostics) assert.ok(commands[0].includes(`${diagnostic.file}%3A`) || commands[0].includes(`${diagnostic.file}:${diagnostic.line} TS2345`));
  assert.match(reporter.listAnnotationFor('p', diagnostics, 60), /\.\.\. and \d+ more \(see the step summary\)$/);
});

class FakeTscGate extends TypecheckBaselineGate {
  constructor(options, tscOutput) {
    super(options);
    this.tscOutput = tscOutput;
  }

  runTsc() {
    return { status: 2, stdout: this.tscOutput, stderr: '' };
  }
}

class FakeGit {
  constructor({ mergeBase = 'abc123', changed = [], fail = false } = {}) {
    this.mergeBase = mergeBase;
    this.changed = changed;
    this.fail = fail;
    this.calls = [];
  }

  run(args) {
    this.calls.push(args);
    if (this.fail) throw new Error('spawn git ENOENT');
    if (args[0] === 'merge-base') return { status: 0, stdout: `${this.mergeBase}\n` };
    if (args[0] === 'diff') return { status: 0, stdout: `${this.changed.join('\n')}\n` };
    return { status: 1, stdout: '' };
  }
}

// Baseline-external errors that sort first (agent/tests/...) plus one error in the PR's own file.
const TSC_OUTPUT = [
  ...Array.from({ length: 12 }, (_, index) => `agent/tests/spec${String(index).padStart(2, '0')}.test.ts(${index + 1},5): error TS2339: Property 'x' does not exist.`),
  "pages/chat/ChatView.vue.ts(40,3): error TS2322: Type 'number' is not assignable to type 'string'.",
].join('\n');

function runGate(git) {
  const commands = [];
  const reporter = new GitHubAnnotationReporter({ githubActions: true, commandWriter: (value) => commands.push(value) });
  const changedFiles = new ChangedFiles({ baseRef: 'origin/main', gitRunner: (args) => git.run(args) });
  const gate = new FakeTscGate(
    { project: 'tsconfig.renderer-check.json', baselinePath: '/nonexistent/baseline.txt', extraArgs: [], writeBaseline: false, reporter, changedFiles },
    TSC_OUTPUT,
  );
  const exitCode = gate.run();
  return { exitCode, commands, annotations: commands.filter((command) => command.startsWith('::error file=')) };
}

test('emits diagnostics in files changed by the PR before pre-existing errors elsewhere', () => {
  // risk: a PR's own type error is hidden behind GitHub's 10-annotation cap by alphabetically earlier errors.
  const git = new FakeGit({ changed: ['pages/chat/ChatView.vue', 'pages/chat/ChatView.vue.ts', 'README.md'] });
  const { exitCode, commands, annotations } = runGate(git);

  assert.equal(exitCode, 1);
  assert.deepEqual(git.calls, [['merge-base', 'origin/main', 'HEAD'], ['diff', '--name-only', 'abc123', 'HEAD']]);
  assert.match(annotations[0], /^::error file=pages\/chat\/ChatView\.vue\.ts,line=40,/);
  assert.match(annotations[1], /^::error file=agent\/tests\/spec00\.test\.ts,line=1,/);
  const list = commands.find((command) => command.startsWith('::error title='));
  assert.match(list, /::1 in files changed by this PR%0Apages\/chat\/ChatView\.vue\.ts:40 TS2322 /);
});

test('keeps the plain file-sorted order when git is unavailable', () => {
  // risk: the gate itself crashes or reorders unpredictably when it runs without git history.
  const { exitCode, commands, annotations } = runGate(new FakeGit({ fail: true }));

  assert.equal(exitCode, 1);
  assert.equal(annotations.length, 13);
  assert.match(annotations[0], /^::error file=agent\/tests\/spec00\.test\.ts,line=1,/);
  assert.match(annotations[12], /^::error file=pages\/chat\/ChatView\.vue\.ts,line=40,/);
  const list = commands.find((command) => command.startsWith('::error title='));
  assert.ok(!list.includes('in files changed by this PR'));
  assert.match(list, /::agent\/tests\/spec00\.test\.ts:1 TS2339 /);
});

test('keeps the plain order when the base ref has no merge base (shallow clone)', () => {
  // risk: a missing base ref silently drops diagnostics instead of falling back.
  const changedFiles = new ChangedFiles({ baseRef: 'origin/main', gitRunner: () => ({ status: 128, stdout: '' }) });
  const diagnostics = [new TypeScriptDiagnostic('a.ts', 1, 'TS1', 'm'), new TypeScriptDiagnostic('b.ts', 1, 'TS1', 'm')];

  assert.deepEqual(changedFiles.prioritize(diagnostics), { diagnostics, changedCount: null });
});

test('uses the pull request base branch from the Actions environment', () => {
  // risk: PRs targeting an epic branch are compared against main and mark unrelated files as changed.
  assert.equal(ChangedFiles.forEnvironment({ GITHUB_BASE_REF: 'epic/x' }).baseRef, 'origin/epic/x');
  assert.equal(ChangedFiles.forEnvironment({}).baseRef, 'origin/main');
});
