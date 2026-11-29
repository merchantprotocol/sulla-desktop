// SPDX-License-Identifier: GPL-2.0-or-later

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AnnotationBudget, ChangedFiles, GitHubAnnotationReporter, NewErrorDigest, TypeScriptDiagnostic } from './typecheck-gate.mjs';

function reporterFor(options = {}) {
  const commands = [];
  const reporter = new GitHubAnnotationReporter({ githubActions: true, commandWriter: (value) => commands.push(value), ...options });
  return { commands, reporter };
}

function decode(command) {
  const data = command.slice(command.indexOf('::', 2) + 2).replace(/\n$/, '');
  return data.replace(/%0A/g, '\n').replace(/%0D/g, '\r').replace(/%25/g, '%');
}

const LONG = "Property 'modelDecisionTask' does not exist on type '{ action: \"direct_answer\" | \"ask_clarification\" | \"use_tools\"; threadId: string; runId?: string | undefined; ... 41 more ... }'.";

/** Main today: hundreds of new errors outside the diff, plus the one the change introduced. */
function mainLikeDiagnostics() {
  const diagnostics = [];
  for (let file = 0; file < 60; file++) {
    for (let line = 1; line <= 6; line++) diagnostics.push(new TypeScriptDiagnostic(`pkg/sulla-desktop/agent/area${file}/Service${file}.ts`, line * 10, 'TS2339', LONG));
  }
  diagnostics.push(new TypeScriptDiagnostic('pkg/sulla-desktop/entry/side-panel.ts', 26, 'TS2322', "Type 'number' is not assignable to type 'string'."));
  return diagnostics;
}

test('reports only supplied new diagnostics as annotations and a step summary', () => {
  // risk: CI failures become unactionable when new diagnostics are hidden by baseline annotations.
  const summaries = [];
  const { commands, reporter } = reporterFor({ summaryPath: '/github/step-summary.md', summaryAppender: (path, value) => summaries.push([path, value]) });
  const diagnostics = [new TypeScriptDiagnostic('agent/services/Rate%Limiter.ts', 17, 'TS2322', 'bad 100% value\r\nuse a string')];

  reporter.beforeTypecheck();
  reporter.report('tsconfig.agent.json', diagnostics, ['agent/old.ts\tTS2307\tmissing module']);

  assert.deepEqual(commands, [
    '::remove-matcher owner=tsc::\n',
    '::error title=typecheck-gate tsconfig.agent.json%3A 1 new error(s)%2C part 1/1::1 new error(s) not in the baseline; 0 in files this diff changes (listed first).%0Aagent/services/Rate%25Limiter.ts:%0A  L17 TS2322 bad 100%25 value%0D%0Ause a string\n',
    '::error file=agent/services/Rate%25Limiter.ts,line=17,title=typecheck-gate new error TS2322::bad 100%25 value%0D%0Ause a string\n',
  ]);
  assert.deepEqual(summaries, [[
    '/github/step-summary.md',
    '## Typecheck gate: `tsconfig.agent.json`\n\n**New TypeScript errors: 1**\n\n- `agent/services/Rate%Limiter.ts:17 TS2322` bad 100% value\r\nuse a string\n\n**Stale baseline fingerprints: 1**\n\n- `agent/old.ts\tTS2307\tmissing module`\n\n',
  ]]);
});

test('names every one of hundreds of new errors within GitHub per-step limits', () => {
  // risk: CI visibility — GitHub keeps 10 annotations per level per step and cuts messages at 4096 chars,
  // so a new renderer error (side-panel.ts:26) was counted but never named among main's 378.
  const diagnostics = mainLikeDiagnostics();
  const { commands, reporter } = reporterFor();
  reporter.report('tsconfig.renderer-check.json', diagnostics, []);

  assert.ok(commands.length <= GitHubAnnotationReporter.STEP_BUDGET, `${commands.length} annotations`);
  for (const level of ['error', 'warning', 'notice']) assert.ok(commands.filter((c) => c.startsWith(`::${level} `)).length <= 10, level);
  for (const command of commands) assert.ok(decode(command).length <= 4096, 'message within 4096 chars');
  const text = commands.map(decode).join('\n');
  for (const d of diagnostics) {
    const fileAt = text.indexOf(`${d.file}`);
    assert.ok(fileAt >= 0, d.file);
    assert.ok(text.includes(`L${d.line} ${d.code}`), `${d.file}:${d.line}`);
  }
  assert.ok(text.includes('pkg/sulla-desktop/entry/side-panel.ts:') && text.includes('L26 TS2322'));
});

test('errors in files the diff changes are named first and get a file:line annotation', () => {
  // risk: CI visibility — the author's own error must not be buried behind pre-existing noise.
  const diagnostics = mainLikeDiagnostics();
  const { commands, reporter } = reporterFor({ changedFiles: new ChangedFiles(['pkg/sulla-desktop/entry/side-panel.ts']) });
  reporter.report('tsconfig.renderer-check.json', diagnostics, []);

  assert.match(commands[0], /^::error file=pkg\/sulla-desktop\/entry\/side-panel\.ts,line=26,/);
  const first = decode(commands[1]);
  assert.match(first, /^361 new error\(s\) not in the baseline; 1 in files this diff changes \(listed first\)/);
  assert.match(first.split('\n')[1], /^pkg\/sulla-desktop\/entry\/side-panel\.ts \(changed in this diff\):/);
  assert.ok(commands[1].startsWith('::error '));
  assert.equal(commands.filter((c) => c.includes('side-panel.ts,line=26')).length, 1);
});

test('shortens messages, then lists just line and code, before dropping any error', () => {
  // risk: CI visibility — when the list is too long the digest degrades detail instead of hiding errors.
  const diagnostics = mainLikeDiagnostics();
  const digest = new NewErrorDigest('p', diagnostics);
  const roomy = digest.parts(20);
  const tight = digest.parts(2);
  assert.ok(roomy.messageLength > tight.messageLength);
  assert.equal(tight.unlisted, 0);
  assert.equal(tight.messageLength, 0);
  const squeezed = digest.parts(1);
  assert.ok(squeezed.unlisted > 0);
  assert.match(squeezed.parts[0], /\.\.\. and \d+ more new error\(s\) not listed here: see the step summary$/);
});

test('the budget never hands out more than 10 annotations of one level or more than its total', () => {
  // risk: CI visibility — annotations past GitHub caps are silently dropped.
  const budget = new AnnotationBudget(25);
  const levels = Array.from({ length: 30 }, () => budget.take());
  assert.deepEqual(levels.slice(0, 10), Array(10).fill('error'));
  assert.deepEqual(levels.slice(10, 20), Array(10).fill('warning'));
  assert.deepEqual(levels.slice(20, 25), Array(5).fill('notice'));
  assert.deepEqual(levels.slice(25), Array(5).fill(null));
});
