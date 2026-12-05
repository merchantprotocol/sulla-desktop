// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';

/** Owns Codex feature configuration, run-scoped instructions, and plugin temp disposal. */
export class CodexHomePolicy {
  constructor({
    home = process.env.CODEX_HOME,
    fileSystem = fs,
    pathApi = path,
    run = spawnSync,
    createId = randomUUID,
  } = {}) {
    if (!home) throw new Error('CODEX_HOME is required');
    this.home = home;
    this.fileSystem = fileSystem;
    this.pathApi = pathApi;
    this.run = run;
    this.createId = createId;
  }

  configure() {
    for (const feature of ['plugins', 'remote_plugin']) {
      const result = this.run('codex', ['features', 'disable', feature], {
        env: { ...process.env, CODEX_HOME: this.home },
        encoding: 'utf8',
      });
      if (result.error) throw result.error;
      if (result.status !== 0) {
        throw new Error(`Could not disable Codex ${ feature }: ${ result.stderr || result.stdout || `exit ${ result.status }` }`);
      }
    }
  }

  stageInstructions(callerInstructionsPath, sharedInstructionsPath) {
    const callerInstructions = this.fileSystem.readFileSync(callerInstructionsPath, 'utf8').trim();
    const sharedInstructions = this.fileSystem.readFileSync(sharedInstructionsPath, 'utf8').trim();
    if (!callerInstructions) throw new Error('Codex role instructions are unavailable');
    if (!sharedInstructions) throw new Error('Shared Codex AGENTS.md instructions are unavailable');

    const temporaryRoot = this.pathApi.join(this.home, '.tmp');
    this.fileSystem.mkdirSync(temporaryRoot, { recursive: true, mode: 0o700 });
    const stagedPath = this.pathApi.join(temporaryRoot, `sulla-codex-instructions-${ this.createId() }.md`);
    this.fileSystem.writeFileSync(stagedPath, `${ sharedInstructions }\n\n${ callerInstructions }\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    let disposed = false;

    return {
      path: stagedPath,
      dispose: () => {
        if (disposed) return;
        disposed = true;
        this.fileSystem.rmSync(stagedPath, { force: true });
      },
    };
  }

  cleanupStaleInstructions() {
    const temporaryRoot = this.pathApi.join(this.home, '.tmp');
    let entries;
    try {
      entries = this.fileSystem.readdirSync(temporaryRoot, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.startsWith('sulla-codex-instructions-') && entry.name.endsWith('.md')) {
        this.fileSystem.rmSync(this.pathApi.join(temporaryRoot, entry.name), { force: true });
      }
    }
  }

  cleanupPluginTemp() {
    const temporaryRoot = this.pathApi.join(this.home, '.tmp');
    let entries;
    try {
      entries = this.fileSystem.readdirSync(temporaryRoot, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.name === 'plugins' || entry.name.startsWith('plugins-clone-') || entry.name.startsWith('git-')) {
        this.fileSystem.rmSync(this.pathApi.join(temporaryRoot, entry.name), { recursive: true, force: true });
      }
    }
  }
}
