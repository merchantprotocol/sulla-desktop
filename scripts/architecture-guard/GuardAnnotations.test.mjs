// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { GuardAnnotations, GuardProblem } from './GuardAnnotations.mjs';

const GUARD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'guard.mjs');

function annotate(problems) {
  const lines = [];
  new GuardAnnotations({ enabled: true, writer: (line) => lines.push(line) }).emit(problems);
  return lines;
}

test('parses guard problem text into file, rule and message', () => {
  // risk: CI visibility — a misparsed problem would annotate the wrong file or drop the rule.
  assert.deepEqual({ ...GuardProblem.parse('src/a.ts: [mutable-state] 1 top-level let', 'x') }, { file: 'src/a.ts', rule: 'mutable-state', message: '1 top-level let' });
  assert.deepEqual({ ...GuardProblem.parse('architecture-guard.allowlist.json: new entry src/b.ts [raw-sql] — may only shrink', 'allowlist') },
    { file: 'architecture-guard.allowlist.json', rule: 'allowlist', message: 'new entry src/b.ts [raw-sql] — may only shrink' });
  assert.deepEqual({ ...GuardProblem.stale('src/c.ts: [raw-sql] now 1, allowlist says 2', 'Prune.') },
    { file: 'src/c.ts', rule: 'stale-allowlist', message: '[raw-sql] now 1, allowlist says 2. Prune.' });
});

test('names each problem as an ::error annotation on its file, escaped for workflow commands', () => {
  // risk: CI visibility — the failing file must be named where agents can read it.
  const lines = annotate([new GuardProblem('src/new,file:1.ts', 'mutable-state', '100% bad\nstate')]);
  assert.deepEqual(lines, ['::error file=src/new%2Cfile%3A1.ts,title=architecture-guard mutable-state::mutable-state 100%25 bad%0Astate\n']);
});

test('emits nothing outside GitHub Actions or when there are no problems', () => {
  // risk: local runs must stay plain text.
  const lines = [];
  new GuardAnnotations({ enabled: false, writer: (l) => lines.push(l) }).emit([new GuardProblem('a.ts', 'raw-sql', 'x')]);
  new GuardAnnotations({ enabled: true, writer: (l) => lines.push(l) }).emit([]);
  assert.deepEqual(lines, []);
});

test('never exceeds 10 annotations per level and still names every problem when there are many', () => {
  // risk: CI visibility — GitHub drops annotations past 10 per level per step.
  const problems = Array.from({ length: 45 }, (_, i) => new GuardProblem(`src/f${i}.ts`, 'long-file', `${i}`));
  const lines = annotate(problems);
  for (const level of ['error', 'warning', 'notice']) assert.ok(lines.filter((l) => l.startsWith(`::${level} `)).length <= 10, level);
  const all = lines.join('');
  for (const p of problems) assert.ok(all.includes(`file=${p.file},`) || all.includes(`${p.file}: long-file`), p.file);
  assert.equal(lines.filter((l) => l.startsWith('::error ')).length, 10);
});

test('the guard itself annotates a planted module-level let in a new file and fails', () => {
  // risk: architecture — a real violation must fail the guard and name the file.
  const dir = mkdtempSync(path.join(tmpdir(), 'guard-annot-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    mkdirSync(path.join(dir, 'src'));
    writeFileSync(path.join(dir, 'src', 'planted.ts'), 'let counter = 0;\nexport class Counter { next() { return ++counter; } }\n');
    let output = '';
    let failed = false;
    try {
      execFileSync(process.execPath, [GUARD], { cwd: dir, env: { ...process.env, GITHUB_ACTIONS: 'true', GUARD_BASE_REF: '' }, stdio: 'pipe' });
    } catch (error) {
      failed = true;
      output = `${error.stdout}${error.stderr}`;
    }
    assert.ok(failed, 'guard must exit non-zero');
    assert.match(output, /::error file=src\/planted\.ts,title=architecture-guard mutable-state::mutable-state 1 top-level mutable/);
    assert.match(output, /✗ src\/planted\.ts: \[mutable-state\]/); // plain text kept
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
