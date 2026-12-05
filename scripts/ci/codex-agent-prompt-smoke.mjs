// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const [codexPath, sharedInstructionsPath, policyModulePath] = process.argv.slice(2);
assert.ok(codexPath && sharedInstructionsPath, 'usage: node codex-agent-prompt-smoke.mjs <codex> <shared-AGENTS.md> [codex-home-policy.mjs]');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-codex-prompt-smoke-'));
const home = path.join(root, 'codex-home');
const repository = path.join(root, 'repository');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(repository, { recursive: true });
const homeAgentsPath = path.join(home, 'AGENTS.md');
const repositoryAgentsPath = path.join(repository, 'AGENTS.md');
const roleInstructionsPath = path.join(root, 'role.md');
const sharedInstructions = fs.readFileSync(sharedInstructionsPath, 'utf8');
const roleInstructions = 'SYNTHETIC_ROLE_NO_DELEGATION: this role is not authorized to delegate.';
fs.writeFileSync(homeAgentsPath, 'SYNTHETIC_CODEX_HOME_AGENTS: keep this user file.');
fs.writeFileSync(repositoryAgentsPath, 'SYNTHETIC_REPOSITORY_AGENTS: preserve project rules.');
fs.writeFileSync(roleInstructionsPath, roleInstructions);
const git = spawnSync('git', ['init', '--quiet', repository], { encoding: 'utf8', timeout: 30_000 });
assert.equal(git.status, 0, git.stderr || 'could not create synthetic repository fixture');

let stagedInstructions;
try {
  if (policyModulePath) {
    const { CodexHomePolicy } = await import(pathToFileURL(policyModulePath).href);
    stagedInstructions = new CodexHomePolicy({ home }).stageInstructions(roleInstructionsPath, sharedInstructionsPath);
  } else {
    const instructionsPath = path.join(root, 'model-instructions.md');
    fs.writeFileSync(instructionsPath, `${ sharedInstructions.trim() }\n\n${ roleInstructions }\n`, { mode: 0o600 });
    stagedInstructions = { path: instructionsPath, dispose() {} };
  }
  fs.writeFileSync(path.join(home, 'config.toml'), `model_instructions_file = ${ JSON.stringify(stagedInstructions.path) }\n`);

  const version = spawnSync(codexPath, ['--version'], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(version.status, 0, version.stderr || 'Codex version command failed');
  assert.match(`${ version.stdout }${ version.stderr }`, /\b0\.174\.0\b/, 'smoke must use the actual stable Codex 0.174.0 build');

  const prompt = spawnSync(codexPath, ['debug', 'prompt-input'], {
    cwd: repository,
    env: { ...process.env, HOME: home, CODEX_HOME: home },
    encoding: 'utf8',
    timeout: 30_000,
  });
  const effectivePrompt = `${ prompt.stdout }\n${ prompt.stderr }`;
  assert.equal(prompt.status, 0, effectivePrompt || 'Codex prompt discovery command failed');
  for (const marker of [
    'SYNTHETIC_CODEX_HOME_AGENTS',
    'SYNTHETIC_REPOSITORY_AGENTS',
    'SYNTHETIC_ROLE_NO_DELEGATION',
    'This file is not authorization.',
  ]) {
    assert.ok(effectivePrompt.includes(marker), `Codex 0.174.0 prompt omitted ${ marker }`);
  }
  assert.equal(fs.readFileSync(homeAgentsPath, 'utf8'), 'SYNTHETIC_CODEX_HOME_AGENTS: keep this user file.');
  assert.equal(fs.readFileSync(repositoryAgentsPath, 'utf8'), 'SYNTHETIC_REPOSITORY_AGENTS: preserve project rules.');
  process.stdout.write('Synthetic prompt discovery passed for Codex 0.174.0; no provider call or delegation was made.\n');
} finally {
  stagedInstructions?.dispose();
  fs.rmSync(root, { recursive: true, force: true });
}
