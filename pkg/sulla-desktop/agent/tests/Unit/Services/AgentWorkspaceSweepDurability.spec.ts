// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// A removed agent container's conversation workspace is swept in the same
// pass with no save step: the only guards are ownership, the launch-grace
// content cutoff and the shared per-hash gate (a launch of the same hash
// keeps both the container and its workspace).

import { describe, expect, it, vi } from 'vitest';

import { AgentWorkspaceRemovalGate } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceRemovalGate';
import { AgentContainerLifecyclePolicy } from '@pkg/main/agentContainerPrune/AgentContainerLifecyclePolicy';
import { AgentContainerPruneConfig } from '@pkg/main/agentContainerPrune/AgentContainerPruneConfig';
import { AgentContainerPruneEligibilityPolicy } from '@pkg/main/agentContainerPrune/AgentContainerPruneEligibilityPolicy';
import { AgentContainerPruner } from '@pkg/main/agentContainerPrune/AgentContainerPruner';
import { AgentContainerRemover } from '@pkg/main/agentContainerPrune/AgentContainerRemover';
import { AgentWorkspaceGitStateReporter } from '@pkg/main/agentContainerPrune/AgentWorkspaceGitStateReporter';
import type { AgentWorkspaceOwnershipInput } from '@pkg/main/agentContainerPrune/AgentWorkspaceOwnershipResolver';
import { AGENT_WORKSPACE_LAUNCH_GRACE_MS, AgentWorkspaceRetentionPolicy } from '@pkg/main/agentContainerPrune/AgentWorkspaceRetentionPolicy';
import { AgentWorkspaceSweeper } from '@pkg/main/agentContainerPrune/AgentWorkspaceSweeper';
import type {
  AgentContainerInventoryItem,
  AgentContainerJobState,
  AgentContainerPruneLastResult,
  AgentWorkspaceGitState,
  AgentWorkspaceRemovalRequest,
} from '@pkg/main/agentContainerPrune/AgentContainerPruneTypes';
import type { AgentWorkspaceDirectoryPort } from '@pkg/main/agentContainerPrune/GuestConversationWorkspaceRemover';
import type { AgentContainerLifecycleSettings } from '@pkg/main/agentContainerPrune/AgentContainerLifecycleTypes';

const NOW = Date.parse('2026-12-10T18:00:00.000Z');
const HOUR = 60 * 60 * 1_000;
const HASH = 'b'.repeat(32);
const CONTAINER_ID = '0123456789abcdef';
const JOB_STATE: AgentContainerJobState = { status: 'found', jobStatus: 'failed', taskStatus: 'error' };

const OLD_GIT_STATE: AgentWorkspaceGitState = {
  version: 1,
  checkedAt: NOW - 2 * HOUR,
  containerName: 'sulla-agent-job-1-0',
  jobId: 'job-1',
  taskIndex: 0,
  persistenceKind: 'delegated',
  repos: [{ path: '/workspace/repo', branch: 'feature', head: 'abc', dirtyFiles: 1, unpushedCommits: 2, upstream: 'origin/feature' }],
  error: null,
};

function container(): AgentContainerInventoryItem {
  return {
    id: CONTAINER_ID,
    name: 'sulla-agent-job-1-0',
    labels: {
      'com.sulla.workload': 'agent',
      'com.sulla.job-id': 'job-1',
      'com.sulla.task-index': '0',
      'com.sulla.persistence-hash': HASH,
      'com.sulla.persistence-kind': 'delegated',
    },
    running: false,
    status: 'exited',
    finishedAtMs: NOW - 2 * HOUR,
    createdAtMs: NOW - 2 * HOUR,
    startedAt: '2026-12-10T16:00:00.000Z',
    sizeRwBytes: 12_000,
    persistenceHash: HASH,
  };
}

function usageSnapshot() {
  const reading = { usedPercent: 50, totalBytes: 1_000_000, freeBytes: 500_000 };

  return {
    vmData: { ok: true as const, reading },
    dockerRoot: { ok: true as const, reading },
    macData: { ok: true as const, reading },
  };
}

function lifecycleSettings(enabled: boolean): AgentContainerLifecycleSettings {
  return {
    enabled,
    idleRetentionMs: HOUR,
    lowDiskTriggerFreeBytes: 1,
    lowDiskTargetFreeBytes: 2,
    terminalGraceMs: HOUR,
    recoveryGraceMs: HOUR,
    lowDiskGraceMs: HOUR,
  };
}

function createHarness(lifecycleEnabled: boolean | undefined, gate = new AgentWorkspaceRemovalGate()) {
  const item = container();
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const inventory = {
    listAgentContainers: vi.fn(async() => [item]),
    inspect: vi.fn(async(_id: string) => item),
    removeStopped: vi.fn(async(_id: string) => {}),
  };
  const directories: AgentWorkspaceDirectoryPort = {
    list: vi.fn(async() => [{
      hash: HASH,
      newestShallowMtimeMs: NOW - 2 * HOUR,
      legacyRepoPresent: false,
      unsafe: false,
      gitState: OLD_GIT_STATE,
    }]),
    readGitStates: vi.fn(async() => new Map([[HASH, { gitState: OLD_GIT_STATE }]])),
    remove: vi.fn(async(requests: AgentWorkspaceRemovalRequest[]) => requests.map(request => ({
      hash: request.hash,
      removed: true,
      skippedReason: null,
      bytes: 4_096,
      gitState: OLD_GIT_STATE,
    }))),
  };
  const owners = {
    resolve: vi.fn(async(input: AgentWorkspaceOwnershipInput) => new Map(input.hashes.map(hash => [hash, {
      owner: {
        kind: 'delegated' as const,
        tasks: [{ jobId: 'job-1', taskIndex: 0, jobStatus: 'failed', taskStatus: 'error', finishedAtMs: NOW - HOUR, visibility: 'hidden' }],
      },
      referencedByContainer: false,
    }]))),
  };
  const remover = new AgentContainerRemover({ inventory, gate, logger , gitSafety: { check: async() => ({ safe: true as const }) } });
  const workspaces = new AgentWorkspaceSweeper({
    directories,
    references: { listWorkspaceReferences: vi.fn(async() => []) },
    owners,
    policy: new AgentWorkspaceRetentionPolicy(0),
    reporter: new AgentWorkspaceGitStateReporter(logger),
    remover,
    logger,
    now: () => NOW,
  });
  const results = {
    read: vi.fn(async() => undefined),
    save: vi.fn(async(_result: AgentContainerPruneLastResult) => {}),
  };
  const lifecycle = lifecycleSettings(lifecycleEnabled ?? false);
  const pruner = new AgentContainerPruner({
    inventory,
    jobs: { getTaskState: vi.fn(async() => JOB_STATE) },
    policy: new AgentContainerPruneEligibilityPolicy(HOUR),
    usage: { read: vi.fn(async() => usageSnapshot()) },
    results,
    lock: { tryAcquire: vi.fn(async() => true), release: vi.fn(async() => {}) },
    logger,
    config: new AgentContainerPruneConfig(HOUR, 90),
    workspaces,
    ...(lifecycleEnabled !== undefined ? {
      lifecycle: {
        settings: lifecycle,
        policy: new AgentContainerLifecyclePolicy(lifecycle),
        remover,
        concurrency: 1,
      },
    } : {}),
    now: () => NOW,
  });

  return { pruner, inventory, directories, logger, gate };
}

describe('Same-pass workspace sweep after a container removal (no save step)', () => {
  // risk: disk leak — a removed container's workspace goes in the same pass, needing no save record or receipt proof.
  it.each([true, false])('removes the container and then its workspace up to the launch-grace cutoff (lifecycle timers enabled=%s)', async(enabled) => {
    const harness = createHarness(enabled);

    const result = await harness.pruner.runScheduledPass();

    expect(harness.inventory.removeStopped).toHaveBeenCalledWith(CONTAINER_ID);
    expect(harness.directories.remove).toHaveBeenCalledTimes(1);
    expect(harness.directories.remove).toHaveBeenCalledWith(
      [{ hash: HASH, notModifiedAfterMs: NOW - AGENT_WORKSPACE_LAUNCH_GRACE_MS }], expect.any(Number), expect.any(Function),
    );
    expect(result.workspaces).toMatchObject({
      removed: [{ hash: HASH, jobId: 'job-1', taskIndex: 0, gitState: 'unpushed' }],
      skippedCounts: {},
    });
  });

  // risk: visibility — unpushed work in the removed workspace is still reported in the log (there is no save to rescue it).
  it('logs the unpushed git state of the workspace it removes', async() => {
    const harness = createHarness(true);

    await harness.pruner.runScheduledPass();

    expect(harness.logger.warn).toHaveBeenCalledWith(expect.stringContaining('with unpushed work: /workspace/repo branch feature 2 unpushed commits, 1 dirty files'));
  });

  // risk: double ownership — a launch holding the hash keeps both the container and its workspace this pass.
  it('keeps the container and its workspace while a launch holds the gate', async() => {
    const gate = new AgentWorkspaceRemovalGate();
    const harness = createHarness(true, gate);
    let releaseLaunch!: () => void;
    const launch = gate.runExclusive(HASH, () => new Promise<void>(resolve => { releaseLaunch = resolve }), 'launch');

    const result = await harness.pruner.runScheduledPass();
    releaseLaunch();
    await launch;

    expect(harness.inventory.removeStopped).not.toHaveBeenCalled();
    expect(harness.directories.remove).not.toHaveBeenCalled();
    expect(result.skippedCounts['gate-held-by-launch']).toBe(1);
    expect(result.workspaces).toMatchObject({ removed: [], skippedCounts: { 'workspace-removal-gate-held': 1 } });
  });

  // risk: wake races removal — a launch that queues on the hash during the guest rename window cancels the rename.
  it('passes the guest a stillWanted check that turns false once a launch queues on the hash', async() => {
    const gate = new AgentWorkspaceRemovalGate();
    const harness = createHarness(true, gate);
    let stillWantedBefore: boolean | undefined;
    let stillWantedAfter: boolean | undefined;
    let wake: Promise<void> | undefined;
    vi.mocked(harness.directories.remove).mockImplementation(async(requests, _budget, stillWanted) => {
      stillWantedBefore = await stillWanted?.(HASH);
      wake = gate.runExclusive(HASH, async() => {}, 'launch');
      stillWantedAfter = await stillWanted?.(HASH);
      return requests.map(request => ({ hash: request.hash, removed: false, skippedReason: 'workspace-removal-waiter-pending', bytes: 0, gitState: null }));
    });

    const result = await harness.pruner.runScheduledPass();
    await wake;

    expect(stillWantedBefore).toBe(true);
    expect(stillWantedAfter).toBe(false);
    expect(result.workspaces).toMatchObject({ removed: [], skippedCounts: { 'guest-workspace-removal-waiter-pending': 1 } });
  });
});
