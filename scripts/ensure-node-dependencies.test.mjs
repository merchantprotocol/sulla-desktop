// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DependencyStampCalculator, NodeDependencyGuard } from './ensure-node-dependencies.mjs';

class FakeInstaller {
  constructor(onInstall = () => {}) {
    this.calls = 0;
    this.onInstall = onInstall;
  }

  install() {
    this.calls++;
    this.onInstall();
  }
}

class RepoFixture {
  constructor() {
    this.root = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-deps-'));
    fs.mkdirSync(path.join(this.root, 'packages', 'a'), { recursive: true });
    fs.writeFileSync(path.join(this.root, 'package.json'), JSON.stringify({ workspaces: ['packages/a'] }));
    fs.writeFileSync(path.join(this.root, 'packages', 'a', 'package.json'), '{"name":"a"}');
    fs.writeFileSync(path.join(this.root, 'yarn.lock'), 'lock-v1\n');
  }

  guard(installer) {
    return new NodeDependencyGuard({
      fileSystem: fs,
      repoRoot:   this.root,
      calculator: new DependencyStampCalculator(fs, this.root, { version: 'v22.22.0', platform: 'darwin', arch: 'arm64' }),
      installer,
      log:        () => {},
    });
  }

  makeNodeModules() {
    fs.mkdirSync(path.join(this.root, 'node_modules'), { recursive: true });
  }

  cleanup() {
    fs.rmSync(this.root, { recursive: true, force: true });
  }
}

test('installs when there is no stamp, then skips on the next run', (t) => {
  const repo = new RepoFixture();
  t.after(() => repo.cleanup());
  const installer = new FakeInstaller(() => repo.makeNodeModules());

  assert.equal(repo.guard(installer).ensure(), 'installed');
  assert.equal(repo.guard(installer).ensure(), 'up-to-date');
  assert.equal(installer.calls, 1);
});

test('reinstalls when yarn.lock or a workspace package.json changes', (t) => {
  const repo = new RepoFixture();
  t.after(() => repo.cleanup());
  const installer = new FakeInstaller(() => repo.makeNodeModules());

  repo.guard(installer).ensure();
  fs.writeFileSync(path.join(repo.root, 'yarn.lock'), 'lock-v2\n');
  assert.equal(repo.guard(installer).ensure(), 'installed');
  fs.writeFileSync(path.join(repo.root, 'packages', 'a', 'package.json'), '{"name":"a","version":"2"}');
  assert.equal(repo.guard(installer).ensure(), 'installed');
  assert.equal(installer.calls, 3);
});

test('restores yarn.lock and fails if the install rewrote it', (t) => {
  const repo = new RepoFixture();
  t.after(() => repo.cleanup());
  const installer = new FakeInstaller(() => {
    repo.makeNodeModules();
    fs.writeFileSync(path.join(repo.root, 'yarn.lock'), 'resorted\n');
  });

  assert.throws(() => repo.guard(installer).ensure(), /changed yarn\.lock/);
  assert.equal(fs.readFileSync(path.join(repo.root, 'yarn.lock'), 'utf8'), 'lock-v1\n');
  assert.equal(fs.existsSync(path.join(repo.root, 'node_modules', '.sulla-dependency-stamp')), false);
});

test('a failed install leaves no stamp so the next build retries', (t) => {
  const repo = new RepoFixture();
  t.after(() => repo.cleanup());
  const installer = new FakeInstaller(() => {
    repo.makeNodeModules();
    throw new Error('network');
  });

  assert.throws(() => repo.guard(installer).ensure(), /network/);
  assert.equal(fs.existsSync(path.join(repo.root, 'node_modules', '.sulla-dependency-stamp')), false);
});
