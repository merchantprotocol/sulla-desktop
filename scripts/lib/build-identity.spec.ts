// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { describe, expect, it } from 'vitest';

import { BuildCommitResolver, GitHeadResolver } from './build-identity';

describe('BuildCommitResolver', () => {
  it('prefers the full CI commit SHA over the local Git checkout', () => {
    // risk: build provenance can point to the wrong source revision if CI identity is ignored
    const ciCommit = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
    const resolved = new BuildCommitResolver({ GITHUB_SHA: ciCommit }, new GitHeadResolver(process.cwd())).resolve();

    expect(resolved).toBe(ciCommit);
  });

  it('falls back to the full Git HEAD when the CI SHA is missing', () => {
    // risk: local builds lose their source identity when GITHUB_SHA is unset
    const gitHead = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: process.cwd(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const resolved = new BuildCommitResolver({}, new GitHeadResolver(process.cwd())).resolve();

    expect(gitHead.status).toBe(0);
    expect(resolved).toBe(gitHead.stdout.trim());
    expect(resolved).toMatch(/^(?:[a-f\d]{40}|[a-f\d]{64})$/i);
  });

  it('returns unknown when neither a CI SHA nor a Git checkout is available', async() => {
    // risk: builds must remain possible when the build environment has no Git metadata
    const directory = await mkdtemp(path.join(os.tmpdir(), 'sulla-build-identity-'));

    try {
      const resolved = new BuildCommitResolver({}, new GitHeadResolver(directory)).resolve();

      expect(resolved).toBe('unknown');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
