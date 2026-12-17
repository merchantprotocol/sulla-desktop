// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { AgentContainerInventoryItem } from '@pkg/main/agentContainerPrune/AgentContainerPruneTypes';
import { StoppedAgentContainerGitStateProbe } from '@pkg/main/agentContainerPrune/StoppedAgentContainerGitStateProbe';

const CID = 'a'.repeat(64);

/** A stopped container whose `docker diff` lists `diffLines` and whose sandboxed git-state run prints `sandboxOutput`. */
function fakeDocker(diffLines: string[], sandboxOutput: string) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sulla-probe-'));
  const upper = path.join(dir, 'upper');
  mkdirSync(upper);
  for (const line of diffLines) {
    if (line.startsWith('A ')) mkdirSync(path.join(upper, line.slice(2)), { recursive: true });
  }
  const bin = path.join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(dir, 'diff.txt'), diffLines.join('\n') + '\n');
  writeFileSync(path.join(dir, 'sandbox.txt'), sandboxOutput);
  const inspect = JSON.stringify([{
    State: { Running: false }, Image: 'img', Config: {}, Mounts: [],
    GraphDriver: { Name: 'overlay2', Data: { UpperDir: upper } },
  }]);
  writeFileSync(path.join(dir, 'inspect.json'), inspect);
  writeFileSync(path.join(bin, 'docker'), [
    '#!/bin/sh',
    `case "$1" in`,
    `  ps) exit 0 ;;`,
    `  inspect) cat "${ dir }/inspect.json" ;;`,
    `  diff) cat "${ dir }/diff.txt" ;;`,
    `  run) cat "${ dir }/sandbox.txt" ;;`,
    `  *) exit 0 ;;`,
    `esac`,
  ].join('\n'));
  chmodSync(path.join(bin, 'docker'), 0o755);
  return { dir, bin };
}

function container(): AgentContainerInventoryItem {
  return {
    id: CID, name: 'sulla-agent-x', labels: { 'com.sulla.job-id': 'j' }, running: false, status: 'exited',
    startedAt: '2026-12-16T00:00:00.000Z', finishedAt: '2026-12-16T01:00:00.000Z', finishedAtMs: 1,
    createdAtMs: 0, sizeRwBytes: 0,
  } as unknown as AgentContainerInventoryItem;
}

describe('StoppedAgentContainerGitStateProbe (real probe script, fake docker CLI)', () => {
  let cleanup = '';
  afterEach(() => {
    if (cleanup) rmSync(cleanup, { recursive: true, force: true });
    cleanup = '';
  });

  function probeFor(diffLines: string[], sandboxOutput: string) {
    const fake = fakeDocker(diffLines, sandboxOutput);
    cleanup = fake.dir;
    const guest = {
      run: async(args: string[], input: string, timeoutMs: number) => {
        const result = spawnSync(args[0], args.slice(1), {
          input, encoding: 'utf8', timeout: timeoutMs,
          env: { PATH: `${ fake.bin }:${ process.env.PATH }`, HOME: fake.dir },
        });
        return result.stdout;
      },
    };
    return new StoppedAgentContainerGitStateProbe(guest, { timeoutMs: 120_000 });
  }

  // Story: Cleanup never deletes a stopped agent container with unpushed git work (F2)
  // Asked: 2026-12-16 · Source: epic review message from orchestrator (#4047 F2)
  // Catches: a repository under a directory named .cache being skipped as a "dependency cache" so its unpushed work is deleted
  it('does not ignore a repository under /workspace/x/.cache/repo', async() => {
    const probe = probeFor(
      ['A /workspace', 'A /workspace/x', 'A /workspace/x/.cache', 'A /workspace/x/.cache/repo', 'A /workspace/x/.cache/repo/.git', 'A /workspace/x/.cache/repo/.git/HEAD'],
      'R\t/probe/repo\twip\tabc\t\t0\t2\nD\n',
    );

    const state = await probe.probe(container());

    expect(state.state).toBe('unpushed-work');
  });

  // Story: Cleanup never deletes a stopped agent container with unpushed git work (S5 baseline)
  // Asked: 2026-12-16 · Source: VM disk cleanup epic brief (#4047)
  // Catches: the probe calling a container clean without looking at the repository docker diff shows
  it('reports unpushed work for a repository docker diff shows in the writable layer', async() => {
    const probe = probeFor(
      ['A /workspace', 'A /workspace/repo', 'A /workspace/repo/.git', 'A /workspace/repo/.git/HEAD'],
      'R\t/probe/repo\twip\tabc\t\t0\t3\nD\n',
    );

    expect((await probe.probe(container())).state).toBe('unpushed-work');
  });

  // Story: same
  // Catches: a diff with no repository being reported as anything but clean (the fast path that frees disk)
  it('reports clean when docker diff shows no git repository', async() => {
    const probe = probeFor(['A /workspace', 'A /workspace/notes.txt'], '');

    expect((await probe.probe(container())).state).toBe('clean');
  });
});
