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

class CodexAgentPromptSmoke {
  constructor({
    codexPath,
    sharedInstructionsPath,
    policyModulePath,
    fileSystem = fs,
    osApi = os,
    pathApi = path,
    runProcess = spawnSync,
    environment = process.env,
    output = process.stdout,
  }) {
    assert.ok(codexPath && sharedInstructionsPath, 'usage: node codex-agent-prompt-smoke.mjs <codex> <shared-AGENTS.md> [codex-home-policy.mjs]');
    this.codexPath = codexPath;
    this.sharedInstructionsPath = sharedInstructionsPath;
    this.policyModulePath = policyModulePath;
    this.fileSystem = fileSystem;
    this.osApi = osApi;
    this.pathApi = pathApi;
    this.runProcess = runProcess;
    this.environment = environment;
    this.output = output;
    this.stagedInstructions = null;
  }

  async run() {
    const root = this.fileSystem.mkdtempSync(this.pathApi.join(this.osApi.tmpdir(), 'sulla-codex-prompt-smoke-'));
    try {
      const home = this.pathApi.join(root, 'codex-home');
      const repository = this.pathApi.join(root, 'repository');
      this.fileSystem.mkdirSync(home, { recursive: true });
      this.fileSystem.mkdirSync(repository, { recursive: true });
      const homeAgentsPath = this.pathApi.join(home, 'AGENTS.md');
      const repositoryAgentsPath = this.pathApi.join(repository, 'AGENTS.md');
      const roleInstructionsPath = this.pathApi.join(root, 'role.md');
      const sharedInstructions = this.fileSystem.readFileSync(this.sharedInstructionsPath, 'utf8');
      const roleInstructions = 'SYNTHETIC_ROLE_NO_DELEGATION: this role is not authorized to delegate.';
      this.fileSystem.writeFileSync(homeAgentsPath, 'SYNTHETIC_CODEX_HOME_AGENTS: keep this user file.');
      this.fileSystem.writeFileSync(repositoryAgentsPath, 'SYNTHETIC_REPOSITORY_AGENTS: preserve project rules.');
      this.fileSystem.writeFileSync(roleInstructionsPath, roleInstructions);
      const git = this.runProcess('git', ['init', '--quiet', repository], { encoding: 'utf8', timeout: 30_000 });
      assert.equal(git.status, 0, git.stderr || 'could not create synthetic repository fixture');

      if (this.policyModulePath) {
        const { CodexHomePolicy } = await import(pathToFileURL(this.policyModulePath).href);
        this.stagedInstructions = new CodexHomePolicy({ home }).stageInstructions(roleInstructionsPath, this.sharedInstructionsPath);
      } else {
        const instructionsPath = this.pathApi.join(root, 'model-instructions.md');
        this.fileSystem.writeFileSync(instructionsPath, `${ sharedInstructions.trim() }\n\n${ roleInstructions }\n`, { mode: 0o600 });
        this.stagedInstructions = { path: instructionsPath, dispose() {} };
      }
      this.fileSystem.writeFileSync(this.pathApi.join(home, 'config.toml'), `model_instructions_file = ${ JSON.stringify(this.stagedInstructions.path) }\n`);

      const version = this.runProcess(this.codexPath, ['--version'], { encoding: 'utf8', timeout: 30_000 });
      assert.equal(version.status, 0, version.stderr || 'Codex version command failed');
      assert.match(`${ version.stdout }${ version.stderr }`, /\b0\.174\.0\b/, 'smoke must use the actual stable Codex 0.174.0 build');

      const prompt = this.runProcess(this.codexPath, ['debug', 'prompt-input'], {
        cwd: repository,
        env: { ...this.environment, HOME: home, CODEX_HOME: home },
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
      assert.equal(this.fileSystem.readFileSync(homeAgentsPath, 'utf8'), 'SYNTHETIC_CODEX_HOME_AGENTS: keep this user file.');
      assert.equal(this.fileSystem.readFileSync(repositoryAgentsPath, 'utf8'), 'SYNTHETIC_REPOSITORY_AGENTS: preserve project rules.');
      this.output.write('Synthetic prompt discovery passed for Codex 0.174.0; no provider call or delegation was made.\n');
    } finally {
      try {
        this.stagedInstructions?.dispose();
      } finally {
        this.fileSystem.rmSync(root, { recursive: true, force: true });
      }
    }
  }
}

const [codexPath, sharedInstructionsPath, policyModulePath] = process.argv.slice(2);
await new CodexAgentPromptSmoke({ codexPath, sharedInstructionsPath, policyModulePath }).run();
