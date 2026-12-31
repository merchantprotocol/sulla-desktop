// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

// Runs before every local build. If node_modules was installed from a
// different yarn.lock / package.json (or a different Node), it runs
// `yarn install --frozen-lockfile` so the build never fails with
// "Module not found" after a pull. yarn.lock is never rewritten.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export class DependencyStampCalculator {
  constructor(fileSystem, repoRoot, runtime = process) {
    this.fileSystem = fileSystem;
    this.repoRoot = repoRoot;
    this.runtime = runtime;
  }

  inputFiles() {
    const rootManifest = JSON.parse(this.fileSystem.readFileSync(path.join(this.repoRoot, 'package.json'), 'utf8'));
    const workspaces = Array.isArray(rootManifest.workspaces) ? rootManifest.workspaces : (rootManifest.workspaces?.packages ?? []);

    return ['yarn.lock', 'package.json', ...workspaces.map(workspace => path.join(workspace, 'package.json'))];
  }

  calculate() {
    const hash = createHash('sha256');

    hash.update(`node ${ this.runtime.version } ${ this.runtime.platform } ${ this.runtime.arch }\n`);
    for (const relative of this.inputFiles()) {
      const absolute = path.join(this.repoRoot, relative);

      hash.update(`${ relative }\n`);
      hash.update(this.fileSystem.existsSync(absolute) ? this.fileSystem.readFileSync(absolute) : 'missing');
      hash.update('\n');
    }

    return hash.digest('hex');
  }
}

export class YarnFrozenInstaller {
  constructor(runCommand, repoRoot) {
    this.runCommand = runCommand;
    this.repoRoot = repoRoot;
  }

  install() {
    const result = this.runCommand('yarn', ['install', '--frozen-lockfile', '--ignore-platform'], { cwd: this.repoRoot, stdio: 'inherit' });

    if (result.error || result.status !== 0) {
      throw new Error('yarn install --frozen-lockfile failed. If yarn.lock is out of date, run `yarn install` yourself and commit the lockfile.');
    }
  }
}

export class NodeDependencyGuard {
  constructor({ fileSystem, repoRoot, calculator, installer, log = console.log }) {
    this.fileSystem = fileSystem;
    this.repoRoot = repoRoot;
    this.calculator = calculator;
    this.installer = installer;
    this.log = log;
    this.stampPath = path.join(repoRoot, 'node_modules', '.sulla-dependency-stamp');
    this.lockPath = path.join(repoRoot, 'yarn.lock');
  }

  currentStamp() {
    return this.fileSystem.existsSync(this.stampPath) ? this.fileSystem.readFileSync(this.stampPath, 'utf8').trim() : null;
  }

  ensure() {
    const expected = this.calculator.calculate();

    if (this.currentStamp() === expected) {
      this.log('Dependencies match yarn.lock; skipping install.');

      return 'up-to-date';
    }

    this.log('node_modules does not match yarn.lock/package.json; running yarn install --frozen-lockfile.');
    const lockBefore = this.fileSystem.readFileSync(this.lockPath);

    try {
      this.installer.install();
    } finally {
      this.restoreLockIfChanged(lockBefore);
    }

    this.fileSystem.writeFileSync(this.stampPath, `${ this.calculator.calculate() }\n`);

    return 'installed';
  }

  restoreLockIfChanged(lockBefore) {
    const lockAfter = this.fileSystem.readFileSync(this.lockPath);

    if (!lockAfter.equals(lockBefore)) {
      this.fileSystem.writeFileSync(this.lockPath, lockBefore);
      throw new Error('yarn install changed yarn.lock; the original was restored. Update the lockfile in a PR instead.');
    }
  }
}

class NodeDependencyGuardCli {
  run() {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const guard = new NodeDependencyGuard({
      fileSystem: fs,
      repoRoot,
      calculator: new DependencyStampCalculator(fs, repoRoot),
      installer:  new YarnFrozenInstaller(spawnSync, repoRoot),
    });

    try {
      guard.ensure();
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  new NodeDependencyGuardCli().run();
}
