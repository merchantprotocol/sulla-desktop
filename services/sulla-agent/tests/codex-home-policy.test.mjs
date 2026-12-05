// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { CodexHomePolicy } from '../codex-home-policy.mjs';

class CodexFeatureRunner {
  run(_command, args, options) {
    const feature = args.at(-1);
    fs.appendFileSync(path.join(options.env.CODEX_HOME, 'config.toml'), `${ feature } = false\n`);
    return { status: 0, stdout: '', stderr: '' };
  }
}

test('configures plugin features without replacing existing config', () => {
  // risk: disk exhaustion returns if an existing conversation keeps plugins enabled.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-policy-config-'));
  fs.writeFileSync(path.join(home, 'config.toml'), 'model = "kept"\n[features]\nmulti_agent = false\n');
  const runner = new CodexFeatureRunner();
  new CodexHomePolicy({ home, run: runner.run.bind(runner) }).configure();
  const config = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
  assert.match(config, /model = "kept"/);
  assert.match(config, /multi_agent = false/);
  assert.match(config, /plugins = false/);
  assert.match(config, /remote_plugin = false/);
});

test('removes only plugin and git temp entries', () => {
  // risk: cleanup must not erase Codex conversation history or SQLite state.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-policy-cleanup-'));
  const temporary = path.join(home, '.tmp');
  for (const name of ['plugins-clone-1', 'plugins', 'git-123', 'sessions']) fs.mkdirSync(path.join(temporary, name), { recursive: true });
  fs.writeFileSync(path.join(temporary, 'history.sqlite'), 'keep');
  fs.writeFileSync(path.join(temporary, 'history.sqlite-wal'), 'keep');
  fs.writeFileSync(path.join(temporary, 'plugins.sync.lock'), 'keep');
  new CodexHomePolicy({ home }).cleanupPluginTemp();
  assert.deepEqual(fs.readdirSync(temporary).sort(), ['history.sqlite', 'history.sqlite-wal', 'plugins.sync.lock', 'sessions']);
});

test('cleans stale per-run instruction files without touching unrelated Codex temp data', t => {
  // risk: privacy — role prompts can remain under CODEX_HOME after an uncatchable process kill.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-policy-stale-instructions-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const temporary = path.join(home, '.tmp');
  fs.mkdirSync(temporary);
  const staleInstructions = path.join(temporary, 'sulla-codex-instructions-stale.md');
  fs.writeFileSync(staleInstructions, 'SYNTHETIC_ROLE_PROMPT');
  fs.writeFileSync(path.join(temporary, 'history.sqlite'), 'keep');
  fs.mkdirSync(path.join(temporary, 'sessions'));

  new CodexHomePolicy({ home }).cleanupStaleInstructions();

  assert.equal(fs.existsSync(staleInstructions), false);
  assert.deepEqual(fs.readdirSync(temporary).sort(), ['history.sqlite', 'sessions']);
});

test('stages shared and role instructions without replacing existing AGENTS files', t => {
  // risk: permissions/data loss — each role needs the shared policy without clobbering user or repository instructions.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-policy-instructions-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'codex-home');
  const repository = path.join(root, 'repository');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repository, { recursive: true });
  const homeAgents = path.join(home, 'AGENTS.md');
  const repositoryAgents = path.join(repository, 'AGENTS.md');
  const sharedAgents = path.join(root, 'shared-AGENTS.md');
  const roleInstructions = path.join(root, 'role.md');
  fs.writeFileSync(homeAgents, 'SYNTHETIC_HOME_AGENTS');
  fs.writeFileSync(repositoryAgents, 'SYNTHETIC_REPOSITORY_AGENTS');
  fs.writeFileSync(sharedAgents, 'SYNTHETIC_SHARED_SULLA_GUIDANCE');
  fs.writeFileSync(roleInstructions, 'SYNTHETIC_ROLE_NO_DELEGATION');
  let id = 0;
  const policy = new CodexHomePolicy({ home, createId: () => `fixture-${ ++id }` });

  const first = policy.stageInstructions(roleInstructions, sharedAgents);
  const second = policy.stageInstructions(roleInstructions, sharedAgents);
  assert.notEqual(first.path, second.path);
  assert.deepEqual(fs.readFileSync(first.path, 'utf8').trim().split('\n\n'), [
    'SYNTHETIC_SHARED_SULLA_GUIDANCE',
    'SYNTHETIC_ROLE_NO_DELEGATION',
  ]);
  assert.equal(fs.statSync(first.path).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(homeAgents, 'utf8'), 'SYNTHETIC_HOME_AGENTS');
  assert.equal(fs.readFileSync(repositoryAgents, 'utf8'), 'SYNTHETIC_REPOSITORY_AGENTS');

  first.dispose();
  first.dispose();
  assert.equal(fs.existsSync(first.path), false);
  assert.equal(fs.existsSync(second.path), true);
  second.dispose();
  assert.equal(fs.existsSync(second.path), false);
  assert.equal(fs.readFileSync(homeAgents, 'utf8'), 'SYNTHETIC_HOME_AGENTS');
  assert.equal(fs.readFileSync(repositoryAgents, 'utf8'), 'SYNTHETIC_REPOSITORY_AGENTS');
});

test('fails closed when shared Codex guidance is missing or empty', t => {
  // risk: permissions — a missing shared policy must not silently launch a role without its scope boundary.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-policy-empty-instructions-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'codex-home');
  const empty = path.join(root, 'empty.md');
  const role = path.join(root, 'role.md');
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(empty, '  \n');
  fs.writeFileSync(role, 'SYNTHETIC_ROLE');

  const policy = new CodexHomePolicy({ home });
  assert.throws(() => policy.stageInstructions(role, path.join(root, 'missing.md')), /ENOENT/);
  assert.throws(() => policy.stageInstructions(role, empty), /Shared Codex AGENTS.md instructions are unavailable/);
  assert.equal(fs.existsSync(path.join(home, '.tmp')), false);
});
