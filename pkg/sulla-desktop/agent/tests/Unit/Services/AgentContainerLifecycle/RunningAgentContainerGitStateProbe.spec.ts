// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { RunningAgentContainerGitStateProbe } from '@pkg/main/agentContainerPrune/RunningAgentContainerGitStateProbe';
import type { AgentContainerInventoryItem } from '@pkg/main/agentContainerPrune/AgentContainerPruneTypes';

const runningContainer: AgentContainerInventoryItem = {
  id: 'container-id-not-the-shared-workspace-hash',
  name: 'sulla-agent-job-1-0-generation',
  labels: { 'com.sulla.job-id': 'job-1', 'com.sulla.persistence-hash': 'a'.repeat(32) },
  running: true,
  status: 'running',
  finishedAtMs: null,
  createdAtMs: 1,
  startedAt: '2026-12-20T00:00:00.000Z',
  sizeRwBytes: 4_000,
  workingDir: '/workspace/sulla-agents/shared-hash',
  persistenceHash: 'a'.repeat(32),
};

describe('RunningAgentContainerGitStateProbe', () => {
  // risk: data loss — a clean running container is inspected by its unique Docker id, not a workspace hash shared by agent containers.
  it('scans the exact container id and accepts clean pushed repositories', async() => {
    const run = vi.fn(async(_args: string[]) => 'R\t/workspace/repo\tmain\tabc123\torigin/main\t0\t0\nD\n');
    const probe = new RunningAgentContainerGitStateProbe({ run });

    const result = await probe.check(runningContainer);

    expect(result).toMatchObject({ safe: true });
    expect(run.mock.calls[0]?.[0]).toContain('container-id-not-the-shared-workspace-hash');
    expect(run.mock.calls[0]?.[0]).not.toContain('a'.repeat(32));
  });

  // risk: data loss — running repositories with unpushed commits or dirty files are classified unsafe for backup-before-remove.
  it.each([
    ['unpushed commits', 0, 2],
    ['dirty files', 3, 0],
  ])('marks %s unsafe', async(_label, dirtyFiles, unpushedCommits) => {
    const run = async() => `R\t/workspace/repo\tfeature\tabc123\torigin/feature\t${ dirtyFiles }\t${ unpushedCommits }\nD\n`;
    const probe = new RunningAgentContainerGitStateProbe({ run });

    const result = await probe.check(runningContainer);

    expect(result).toMatchObject({ safe: false, reason: 'unpushed-work' });
  });
});
