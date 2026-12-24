// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { AgentDependencyReclaimer } from '@pkg/main/agentContainerLifecycle/AgentDependencyReclaimer';
import { YarnCacheReclaimShellScript } from '@pkg/main/agentContainerLifecycle/YarnCacheReclaimShellScript';

import { DependencyReclaimWorkspaceFixture, LocalCommandRunner } from './DependencyReclaimFixture';

let workspace: DependencyReclaimWorkspaceFixture | undefined;
afterEach(() => { workspace?.dispose(); workspace = undefined });

function harness() {
  workspace = new DependencyReclaimWorkspaceFixture();
  const runner = new LocalCommandRunner();
  const cachePath = path.join(workspace.base, 'container-tmp', '.cache', 'yarn');
  const logger = { info: () => {}, warn: () => {} };
  const reclaimer = new AgentDependencyReclaimer(
    runner,
    runner,
    logger,
    [],
    undefined,
    30_000,
    workspace.proc,
    new YarnCacheReclaimShellScript(cachePath, workspace.proc),
  );
  const target = { kind: 'container' as const, containerName: 'sulla-agent-test', workspaceRoot: workspace.root };

  return { cachePath, reclaimer, target, workspace };
}

describe('Yarn pressure cache reclaim', () => {
  // risk: corrupting an install — the download cache stays untouched while npm/yarn/node runs an install.
  it('skips a live npm installer and preserves its cache', async() => {
    const h = harness();
    fs.mkdirSync(h.cachePath, { recursive: true });
    fs.writeFileSync(path.join(h.cachePath, 'tarball'), 'cached package');
    h.workspace.runningProcess(4242, ['node', '/usr/lib/node_modules/npm/bin/npm-cli.js', 'install']);

    const result = await h.reclaimer.reclaimYarnCache(h.target);

    expect(result).toMatchObject({ bytesFreed: 0, removedPaths: [], skippedReason: 'busy' });
    expect(fs.existsSync(path.join(h.cachePath, 'tarball'))).toBe(true);
  });

  // risk: disk full — a parked/idle worker's pure Yarn download cache is removed and the measured bytes are reported.
  it('removes only the Yarn cache when no installer is running', async() => {
    const h = harness();
    fs.mkdirSync(h.cachePath, { recursive: true });
    fs.writeFileSync(path.join(h.cachePath, 'tarball'), 'cached package'.repeat(512));

    const result = await h.reclaimer.reclaimYarnCache(h.target);

    expect(result.bytesFreed).toBeGreaterThan(0);
    expect(result.removedPaths).toEqual([h.cachePath]);
    expect(fs.existsSync(h.cachePath)).toBe(false);
  });
});
