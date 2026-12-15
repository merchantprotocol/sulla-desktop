// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { AgentWorkspaceRemovalGate } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceRemovalGate';
import type { SavedWorkspaceRecord } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceSaveTypes';
import { AgentContainerLifecyclePolicy } from '@pkg/main/agentContainerPrune/AgentContainerLifecyclePolicy';
import { AgentContainerPruneConfig } from '@pkg/main/agentContainerPrune/AgentContainerPruneConfig';
import { AgentContainerPruneEligibilityPolicy } from '@pkg/main/agentContainerPrune/AgentContainerPruneEligibilityPolicy';
import { AgentContainerPruner } from '@pkg/main/agentContainerPrune/AgentContainerPruner';
import { AgentContainerSaveThenRemove } from '@pkg/main/agentContainerPrune/AgentContainerSaveThenRemove';
import { AgentWorkspaceGitStateReporter } from '@pkg/main/agentContainerPrune/AgentWorkspaceGitStateReporter';
import type { AgentWorkspaceOwnershipInput } from '@pkg/main/agentContainerPrune/AgentWorkspaceOwnershipResolver';
import { AgentWorkspaceRetentionPolicy } from '@pkg/main/agentContainerPrune/AgentWorkspaceRetentionPolicy';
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
const SAME_PASS_SAVED_AT = NOW - HOUR;
const HASH = 'b'.repeat(32);
const CONTAINER_ID = '0123456789abcdef';
const JOB_STATE: AgentContainerJobState = { status: 'found', jobStatus: 'failed', taskStatus: 'error' };

type SavedWorkspaceRecordFinder = (persistenceHash: string) => Promise<SavedWorkspaceRecord | null>;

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
    parkedSaveAfterMs: HOUR,
    finishedRetentionMs: HOUR,
    stoppedRemoveMs: 0,
    lowDiskTriggerFreeBytes: 1,
    lowDiskTargetFreeBytes: 2,
  };
}

function savedRecord(savedAtMs: number): SavedWorkspaceRecord {
  return {
    persistenceHash: HASH,
    kind: 'delegated',
    jobId: 'job-1',
    taskIndex: 0,
    repos: [],
    savedAt: new Date(savedAtMs).toISOString(),
    reason: 'failed',
  };
}

function createHarness(lifecycleEnabled: boolean | undefined, findSavedRecord: SavedWorkspaceRecordFinder = async() => null) {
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
  const savedWorkspaceRecords = { find: vi.fn(findSavedRecord) };
  const workspaces = new AgentWorkspaceSweeper({
    directories,
    references: { listWorkspaceReferences: vi.fn(async() => []) },
    owners,
    policy: new AgentWorkspaceRetentionPolicy(0),
    reporter: new AgentWorkspaceGitStateReporter(logger),
    savedWorkspaceRecords,
    logger,
    now: () => NOW,
  });
  const save = vi.fn(async() => ({ ok: true as const, repos: [], states: [] }));
  const writeRecord = vi.fn(async() => {});
  const remover = new AgentContainerSaveThenRemove({
    inventory,
    saver: { save },
    records: { write: writeRecord },
    gate: new AgentWorkspaceRemovalGate(),
    logger,
    now: () => SAME_PASS_SAVED_AT,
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

  return { pruner, inventory, directories, save, writeRecord, savedWorkspaceRecords, logger };
}

describe('AgentWorkspaceSweepPass save-proof guard', () => {
  // risk: data loss — legacy docker removal plus a stale git-state receipt must not authorize workspace deletion.
  it('keeps a legacy-pruned orphan when the pass has no verified save outcome', async() => {
    const harness = createHarness(undefined);

    const result = await harness.pruner.runScheduledPass();

    expect(harness.inventory.removeStopped).toHaveBeenCalledWith(CONTAINER_ID);
    expect(harness.directories.remove).not.toHaveBeenCalled();
    expect(result.workspaces).toMatchObject({
      removed: [],
      skippedCounts: { 'saved-record-missing': 1 },
    });
    expect(harness.logger.warn).toHaveBeenCalledWith(expect.stringContaining('no readable durable saved-workspace record'));
  });

  // risk: data loss — the same-pass sweep is permitted only after SaveThenRemove verified and removed the container.
  it.each([true, false])('keeps verified lifecycle workspace cleanup working (lifecycle timers enabled=%s)', async(enabled) => {
    const harness = createHarness(enabled);

    const result = await harness.pruner.runScheduledPass();

    expect(harness.save).toHaveBeenCalledTimes(1);
    expect(harness.writeRecord).toHaveBeenCalledTimes(1);
    expect(harness.savedWorkspaceRecords.find).not.toHaveBeenCalled();
    expect(harness.inventory.removeStopped).toHaveBeenCalledWith(CONTAINER_ID);
    expect(harness.directories.remove).toHaveBeenCalledTimes(1);
    expect(harness.directories.remove).toHaveBeenCalledWith(
      [{ hash: HASH, notModifiedAfterMs: SAME_PASS_SAVED_AT }], expect.any(Number), expect.any(Function),
    );
    expect(result.workspaces).toMatchObject({
      removed: [{ hash: HASH, gitState: 'unpushed' }],
      skippedCounts: {},
    });
  });

  // risk: data loss — an earlier verified save must only authorize deletion if it covers the latest workspace contents.
  it('deletes an earlier-pass workspace when its durable save record is newer than the workspace mtime', async() => {
    const findSavedRecord = vi.fn(async() => savedRecord(NOW - HOUR));
    const harness = createHarness(undefined, findSavedRecord);

    const result = await harness.pruner.runScheduledPass();

    expect(findSavedRecord).toHaveBeenCalledWith(HASH);
    expect(harness.directories.remove).toHaveBeenCalledTimes(1);
    expect(harness.directories.remove).toHaveBeenCalledWith(
      [{ hash: HASH, notModifiedAfterMs: NOW - HOUR }], expect.any(Number), expect.any(Function),
    );
    expect(result.workspaces).toMatchObject({
      removed: [{ hash: HASH, gitState: 'unpushed' }],
      skippedCounts: {},
    });
  });

  // risk: data loss — stale save evidence must not discard workspace changes made after the save.
  it('keeps an earlier-pass workspace when its durable save record predates the workspace mtime', async() => {
    const findSavedRecord = vi.fn(async() => savedRecord(NOW - 3 * HOUR));
    const harness = createHarness(undefined, findSavedRecord);

    const result = await harness.pruner.runScheduledPass();

    expect(harness.directories.remove).not.toHaveBeenCalled();
    expect(result.workspaces).toMatchObject({ removed: [], skippedCounts: { 'saved-record-stale': 1 } });
    expect(harness.logger.warn).toHaveBeenCalledWith(expect.stringContaining('record predates the newest workspace modification'));
    const staleRecordWarnings = harness.logger.warn.mock.calls.filter(([message]) =>
      String(message).includes('record predates the newest workspace modification'));
    expect(staleRecordWarnings).toHaveLength(1);
  });

  // risk: data loss — absence of a durable save receipt must leave an orphan workspace intact.
  it('keeps an earlier-pass workspace when no durable save record exists', async() => {
    const findSavedRecord = vi.fn(async() => null);
    const harness = createHarness(undefined, findSavedRecord);

    const result = await harness.pruner.runScheduledPass();

    expect(findSavedRecord).toHaveBeenCalledWith(HASH);
    expect(harness.directories.remove).not.toHaveBeenCalled();
    expect(result.workspaces).toMatchObject({ removed: [], skippedCounts: { 'saved-record-missing': 1 } });
    expect(harness.logger.warn).toHaveBeenCalledWith(expect.stringContaining('no readable durable saved-workspace record'));
    const missingRecordWarnings = harness.logger.warn.mock.calls.filter(([message]) =>
      String(message).includes('no readable durable saved-workspace record'));
    expect(missingRecordWarnings).toHaveLength(1);
  });

  // risk: data loss — a saved-record store read failure must fail closed rather than authorize deletion.
  it('keeps an earlier-pass workspace when reading its durable save record fails', async() => {
    const findSavedRecord = vi.fn(async(): Promise<SavedWorkspaceRecord | null> => {
      throw new Error('record read failed');
    });
    const harness = createHarness(undefined, findSavedRecord);

    const result = await harness.pruner.runScheduledPass();

    expect(findSavedRecord).toHaveBeenCalledWith(HASH);
    expect(harness.directories.remove).not.toHaveBeenCalled();
    expect(result.workspaces).toMatchObject({ removed: [], skippedCounts: { 'saved-record-read-failed': 1 } });
    expect(harness.logger.warn).toHaveBeenCalledWith(expect.stringContaining('saved-workspace record could not be read'));
    const readFailureWarnings = harness.logger.warn.mock.calls.filter(([message]) =>
      String(message).includes('saved-workspace record could not be read'));
    expect(readFailureWarnings).toHaveLength(1);
  });
});
