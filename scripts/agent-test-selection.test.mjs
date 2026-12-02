// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentTestChangeClassifier } from './agent-test-selection.mjs';
import { ChangedFileSelector } from './changed-file-selector.mjs';

const classifier = new AgentTestChangeClassifier();

class TemporaryGitRepository {
  constructor() {
    this.path = mkdtempSync(path.join(tmpdir(), 'agent-test-selection-'));
    this.git('init', '--initial-branch=main');
    this.git('config', 'user.name', 'Agent Test Selection');
    this.git('config', 'user.email', 'agent-test-selection@example.invalid');
  }

  git(...args) {
    return execFileSync('git', ['-C', this.path, ...args], { encoding: 'utf8' }).trim();
  }

  commitFile(file, contents, message) {
    writeFileSync(path.join(this.path, file), contents);
    this.git('add', '--all');
    this.git('commit', '-m', message);
  }

  dispose() {
    rmSync(this.path, { recursive: true, force: true });
  }
}

class TemporaryGitProcessRunner {
  constructor(repository) {
    this.repository = repository;
  }

  capture(command, args) {
    return execFileSync(command, ['-C', this.repository.path, ...args], { encoding: 'utf8' }).trim();
  }
}

test('renderer and documentation changes avoid the expensive agent job', () => { // risk: CI budget
  assert.deepEqual(classifier.classify(['docs/testing.md', 'pkg/rancher-desktop/pages/Home.vue']), {
    files: ['docs/testing.md', 'pkg/rancher-desktop/pages/Home.vue'], shouldRun: false, needsBusyBox: false,
  });
});

test('agent production and spec changes run the agent job', () => { // risk: test coverage
  assert.equal(classifier.classify(['pkg/sulla-desktop/agent/services/Example.ts']).shouldRun, true);
  assert.equal(classifier.classify(['pkg/sulla-desktop/agent/tests/Unit/Example.spec.ts']).shouldRun, true);
});

test('shared test infrastructure runs the agent job', () => { // risk: test coverage
  for (const file of ['package.json', 'yarn.lock', 'vitest.agent.config.mts', 'scripts/test-pr.mjs']) {
    assert.equal(classifier.classify([file]).shouldRun, true, file);
  }
});

test('guest disk changes alone request BusyBox setup', () => { // risk: characterization coverage
  assert.equal(classifier.classify(['pkg/sulla-desktop/agent/utils/guestDisk.ts']).needsBusyBox, true);
  assert.equal(classifier.classify(['pkg/sulla-desktop/agent/services/AgentJobService.ts']).needsBusyBox, false);
});

test('the guest-disk characterization spec and its production dependencies request BusyBox setup', () => { // risk: characterization coverage
  assert.equal(classifier.classify(['pkg/sulla-desktop/agent/tests/Characterization/DesktopRuntime/desktopRuntime.spec.ts']).needsBusyBox, true);
  assert.equal(classifier.classify(['src/runtime-agent/datadisk.go']).needsBusyBox, true);
  assert.equal(classifier.classify(['services/sulla-tools/Dockerfile']).needsBusyBox, true);
  assert.equal(classifier.classify(['services/sulla-tools/src/index.ts']).needsBusyBox, false);
});

test('a shared module imported by agent code, outside the agent root, still runs the agent job', () => { // risk: coverage gap — allowlist skipped agent specs when shared code changed
  assert.equal(classifier.classify(['pkg/sulla-desktop/shared/VaultBrokerClient.ts']).shouldRun, true);
  assert.equal(classifier.classify(['pkg/sulla-desktop/vault-broker/VaultBroker.ts']).shouldRun, true);
});

test('a renderer-only Vue/CSS change is known-irrelevant and skips the agent job', () => { // risk: CI budget
  assert.equal(classifier.classify(['pkg/sulla-desktop/components/Example.vue']).shouldRun, false);
  assert.equal(classifier.classify(['pkg/sulla-desktop/assets/styles/example.css']).shouldRun, false);
});

test('an unrelated workflow file is known-irrelevant, but editing this workflow itself still runs the agent job', () => { // risk: fail-safe gate correctness
  assert.equal(classifier.classify(['.github/workflows/release.yml']).shouldRun, false);
  assert.equal(classifier.classify(['.github/workflows/agent-tests.yml']).shouldRun, true);
});

test('an unrecognized file type defaults to running the agent job (fail-safe, not an allowlist)', () => { // risk: coverage gap
  assert.equal(classifier.classify(['pkg/sulla-desktop/main/configureSignedInVaultBroker.ts']).shouldRun, true);
});

test('duplicate and empty paths are normalized before classification', () => { // risk: deterministic CI selection
  assert.deepEqual(classifier.classify(['', 'docs/a.md', 'docs/a.md']).files, ['docs/a.md']);
});

test('sync PR selection runs the branch-side specs without replaying main specs', async () => { // risk: CI budget — a main sync must not time out by rerunning main's changed tests
  const repository = new TemporaryGitRepository();
  try {
    repository.commitFile('base.txt', 'base\n', 'base');
    repository.git('switch', '-c', 'epic');
    repository.commitFile('a2a.spec.ts', 'epic feature\n', 'A2A feature');
    repository.git('switch', 'main');
    repository.commitFile('main.spec.ts', 'main change\n', 'main change');
    repository.git('switch', 'epic');
    repository.git('switch', '-c', 'chore/sync');
    repository.git('merge', '--no-ff', 'main', '-m', 'sync main into epic');
    repository.commitFile('image-repin.yaml', 'fresh image\n', 'repin image');
    repository.git('switch', 'epic');
    repository.git('merge', '--no-ff', 'chore/sync', '-m', 'synthetic pull request merge');

    const selector = new ChangedFileSelector(new TemporaryGitProcessRunner(repository), 'epic', 'chore/sync');
    assert.deepEqual(await selector.select(), ['a2a.spec.ts', 'image-repin.yaml']);
  } finally {
    repository.dispose();
  }
});
