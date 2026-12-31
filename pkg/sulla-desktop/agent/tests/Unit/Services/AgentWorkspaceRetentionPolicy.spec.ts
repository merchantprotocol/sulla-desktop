// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import type { AgentWorkspaceCandidate, AgentWorkspaceDelegatedTask } from '@pkg/main/agentContainerPrune/AgentContainerPruneTypes';
import { AgentWorkspaceOwnershipResolver } from '@pkg/main/agentContainerPrune/AgentWorkspaceOwnershipResolver';
import { PersistenceKeyHasher } from '@pkg/main/agentContainerPrune/AgentWorkspacePersistenceKeyHasher';
import { AgentWorkspaceRetentionPolicy } from '@pkg/main/agentContainerPrune/AgentWorkspaceRetentionPolicy';
import { AgentWorkspaceGitStateReporter } from '@pkg/main/agentContainerPrune/AgentWorkspaceGitStateReporter';
import { AgentWorkspaceSweeper } from '@pkg/main/agentContainerPrune/AgentWorkspaceSweeper';

const NOW = Date.parse('2026-12-10T18:00:00.000Z');
const HOUR = 60 * 60 * 1_000;
const DAY = 24 * HOUR;
const HASH = 'a'.repeat(32);

function task(overrides: Partial<AgentWorkspaceDelegatedTask> = {}): AgentWorkspaceDelegatedTask {
  return {
    jobId: 'job-1',
    taskIndex: 0,
    jobStatus: 'completed',
    taskStatus: 'completed',
    finishedAtMs: NOW - DAY,
    visibility: 'hidden',
    ...overrides,
  };
}

function candidate(overrides: Partial<AgentWorkspaceCandidate> = {}): AgentWorkspaceCandidate {
  return {
    hash: HASH,
    owner: { kind: 'delegated', tasks: [task()] },
    referencedByContainer: false,
    newestMtimeMs: NOW - DAY,
    legacyRepoPresent: false,
    unsafe: false,
    ...overrides,
  };
}

describe('AgentWorkspaceRetentionPolicy', () => {
  const policy = new AgentWorkspaceRetentionPolicy();

  // Story: A running or parked agent keeps its workspace through restart and resume so that in-progress work is not lost
  // Asked: 2026-12-10 · Source: ACCEPTANCE-agent-workspace-isolation.md, L2 and break-it cases
  // Catches: a sweep deleting a workspace whose durable job can still run or resume
  it.each(['running', 'parked'])('keeps a workspace whose job is %s', jobStatus => {
    expect(policy.assess(candidate({ owner: { kind: 'delegated', tasks: [task({ jobStatus })] } }), NOW, 'timer'))
      .toMatchObject({ remove: false, reason: 'job-not-terminal' });
  });

  // Story: Chat-owned workspaces remain available for chat resume history
  // Asked: 2026-12-10 · Source: ACCEPTANCE-agent-workspace-isolation.md, “Chat-owned workspaces”
  // Catches: a conversation workspace becoming eligible merely because it has no live container
  it('never removes a conversation-owned workspace', () => {
    expect(policy.assess(candidate({ owner: { kind: 'conversation' } }), NOW, 'timer'))
      .toMatchObject({ remove: false, reason: 'conversation-owned' });
  });

  // Story: A completed agent can be reopened for the 24 h idle retention before its workspace is removed
  // Asked: 2026-12-15 · Source: #3976 (one idle retention, default 24 h, no save step)
  // Catches: cleanup deleting a recently completed workspace before its reopen window expires
  it('keeps a completed workspace until the default 24 h reopen window ends', () => {
    const owner = { kind: 'delegated' as const, tasks: [task({ finishedAtMs: NOW - DAY + 1 })] };
    const expiredOwner = { kind: 'delegated' as const, tasks: [task({ finishedAtMs: NOW - DAY })] };
    const hourOld = { kind: 'delegated' as const, tasks: [task({ finishedAtMs: NOW - HOUR })] };

    expect(policy.assess(candidate({ owner: hourOld }), NOW, 'timer')).toMatchObject({ remove: false, reason: 'reopen-window' });

    expect(policy.assess(candidate({ owner }), NOW, 'timer')).toMatchObject({ remove: false, reason: 'reopen-window' });
    expect(policy.assess(candidate({ owner: expiredOwner }), NOW, 'timer')).toMatchObject({ remove: true, reason: 'eligible' });
  });

  // risk: recovery semantics — blocked task sessions stay reopenable for the existing retention window.
  it('keeps a blocked task inside its existing reopen window', () => {
    const owner = { kind: 'delegated' as const, tasks: [task({ taskStatus: 'blocked', finishedAtMs: NOW - HOUR })] };

    expect(policy.assess(candidate({ owner }), NOW, 'timer')).toMatchObject({ remove: false, reason: 'reopen-window' });
  });

  // Story: Failed and stopped agents leave no orphan workspace after the safety grace period
  // Asked: 2026-12-10 · Source: ACCEPTANCE-agent-workspace-isolation.md, L1/L3
  // Catches: terminal, non-reopenable work accumulating forever after its container is gone
  it.each([['failed', 'failed'], ['stopped', 'stopped']])('removes a %s agent workspace with no container', (jobStatus, taskStatus) => {
    const owner = { kind: 'delegated' as const, tasks: [task({ jobStatus, taskStatus, finishedAtMs: NOW - HOUR })] };

    expect(policy.assess(candidate({ owner, newestMtimeMs: NOW - HOUR }), NOW, 'timer'))
      .toMatchObject({ remove: true, reason: 'eligible', jobId: 'job-1', taskIndex: 0 });
  });

  // risk: orphan retention — both spellings of cancellation remain terminal for workspace cleanup.
  it.each(['cancelled', 'canceled'])('removes a workspace for a %s job', jobStatus => {
    const owner = { kind: 'delegated' as const, tasks: [task({ jobStatus, taskStatus: 'failed', finishedAtMs: NOW - HOUR })] };

    expect(policy.assess(candidate({ owner, newestMtimeMs: NOW - HOUR }), NOW, 'timer'))
      .toMatchObject({ remove: true, reason: 'eligible' });
  });

  // risk: recovery semantics — workspace task vocabulary stays unchanged by container terminal classification.
  it.each(['cancelled', 'canceled'])('keeps a workspace with a %s task status as unknown', taskStatus => {
    const owner = { kind: 'delegated' as const, tasks: [task({ taskStatus, finishedAtMs: NOW - HOUR })] };

    expect(policy.assess(candidate({ owner }), NOW, 'timer')).toMatchObject({ remove: false, reason: 'task-not-terminal' });
  });

  // Story: Cleanup fails closed when durable ownership cannot be proven so that database outages cannot destroy agent work
  // Asked: 2026-12-10 · Source: ACCEPTANCE-agent-workspace-isolation.md, L2 break-it safety cases
  // Catches: unknown ownership or a failed DB lookup authorizing deletion
  it.each([['unknown', 'owner-unknown'], ['lookup-failed', 'job-state-unknown']] as const)('keeps %s ownership', (kind, reason) => {
    expect(policy.assess(candidate({ owner: { kind } }), NOW, 'timer')).toMatchObject({ remove: false, reason });
  });

  // Story: Legacy repositories are kept for explicit Storage cleanup so that older checkout data is never silently removed
  // Asked: 2026-12-10 · Source: ACCEPTANCE-agent-workspace-isolation.md, deletion safety
  // Catches: automatic pruning of a pre-container-local repository
  it('keeps a workspace containing a legacy repository', () => {
    expect(policy.assess(candidate({ legacyRepoPresent: true }), NOW, 'timer'))
      .toMatchObject({ remove: false, reason: 'legacy-repo-present' });
  });
});

describe('AgentWorkspaceOwnershipResolver', () => {
  // Story: A tab agent uses chat persistence and must keep its workspace for the visible conversation to resume
  // Asked: 2026-12-10 · Source: Jonathon review R1 must-fix relayed by Coding Manager
  // Catches: a real tab job row being mistaken for a terminal hidden worker and authorizing conversation deletion
  it('treats a tab job row as conversation-owned even after its container is gone', async() => {
    const hasher = new PersistenceKeyHasher();
    const threadId = 'tab-conversation-thread';
    const hash = hasher.hash(threadId);
    const resolver = new AgentWorkspaceOwnershipResolver({
      taskThreads: vi.fn(async() => [{
        threadId,
        jobId: 'agent-job-tab-1',
        taskIndex: 0,
        taskStatus: 'completed',
        jobStatus: 'completed',
        finishedAtMs: NOW - 7 * DAY,
        visibility: 'tab',
      }]),
      existingJobIds: vi.fn(async() => new Set<string>()),
    }, hasher);

    const ownership = await resolver.resolve({
      hashes: [hash],
      references: [],
      gitStates: new Map([[hash, null]]),
      delegatedEvidence: new Map(),
    });

    expect(ownership.get(hash)).toEqual({
      owner: { kind: 'conversation' },
      referencedByContainer: false,
    });
  });

  // Story: A visible agent job keeps its conversation-keyed workspace even when no task thread hashes to that key
  // Asked: 2026-12-10 · Source: Jonathon review R1 must-fix relayed by Coding Manager
  // Catches: a tab launch race or conversation persistence key being classified as a missing delegated job and removed
  it('keeps a workspace whose persisted job ID still exists without a matching task thread', async() => {
    const hasher = new PersistenceKeyHasher();
    const hash = hasher.hash('tab-conversation-key');
    const resolver = new AgentWorkspaceOwnershipResolver({
      taskThreads: vi.fn(async() => []),
      existingJobIds: vi.fn(async(jobIds: string[]) => new Set<string>(jobIds)),
    }, hasher);

    const ownership = await resolver.resolve({
      hashes: [hash],
      references: [],
      gitStates: new Map([[hash, null]]),
      delegatedEvidence: new Map([[hash, {
        jobId: 'agent-job-tab-1',
        taskIndex: 0,
      }]]),
    });

    const resolved = ownership.get(hash);
    expect(resolved).toEqual({
      owner: { kind: 'unknown' },
      referencedByContainer: false,
    });
    expect(new AgentWorkspaceRetentionPolicy(DAY).assess(
      candidate({ owner: resolved!.owner }), NOW, 'timer',
    )).toMatchObject({ remove: false, reason: 'owner-unknown' });
  });

  // Story: Two containers for one job keep the shared workspace while either container still exists
  // Asked: 2026-12-10 · Source: ACCEPTANCE-agent-workspace-isolation.md, break-it case
  // Catches: ownership resolution ignoring the remaining container after its sibling is pruned
  it('keeps a workspace referenced by either of two same-job containers', async() => {
    const hasher = new PersistenceKeyHasher();
    const threadId = 'delegated-thread-1';
    const hash = hasher.hash(threadId);
    const resolver = new AgentWorkspaceOwnershipResolver({
      taskThreads: vi.fn(async() => []),
      existingJobIds: vi.fn(async() => new Set<string>()),
    }, hasher);
    const reference = (id: string) => ({
      id,
      name: `sulla-agent-job-1-${ id }`,
      labels: { 'com.sulla.job-id': 'job-1', 'com.sulla.thread-id': threadId },
      mountSources: [],
      persistenceHash: hash,
    });

    for (const remaining of [reference('0'), reference('1')]) {
      const ownership = await resolver.resolve({
        hashes: [hash],
        references: [remaining],
        gitStates: new Map([[hash, null]]),
        delegatedEvidence: new Map(),
      });
      expect(ownership.get(hash)).toMatchObject({ referencedByContainer: true });
    }
  });
});

describe('AgentWorkspaceSweeper', () => {
  // Story: Unpushed work is visibly warned before its workspace is removed, never silently discarded
  // Asked: 2026-12-10 · Source: ACCEPTANCE-agent-workspace-isolation.md, break-it case
  // Catches: deletion running before the durable git-state warning is emitted
  it('warns about unpushed work before invoking the guest remover', async() => {
    const events: string[] = [];
    const logger = {
      info: vi.fn(),
      warn: vi.fn(() => { events.push('warn'); }),
      error: vi.fn(),
    };
    const gitState = {
      version: 1 as const,
      checkedAt: NOW,
      containerName: 'sulla-agent-job-1-0',
      jobId: 'job-1',
      taskIndex: 0,
      persistenceKind: 'delegated' as const,
      repos: [{ path: '/workspace/repo', branch: 'feature', head: 'abc', dirtyFiles: 1, unpushedCommits: 2, upstream: 'origin/feature' }],
      error: null,
    };
    const sweeper = new AgentWorkspaceSweeper({
      directories: {
        list: vi.fn(async() => [{ hash: HASH, newestShallowMtimeMs: NOW - HOUR, legacyRepoPresent: false, unsafe: false, gitState }]),
        readGitStates: vi.fn(async() => new Map()),
        remove: vi.fn(async() => {
          events.push('remove');
          return [{ hash: HASH, removed: true, skippedReason: null, bytes: 10, gitState }];
        }),
      },
      references: { listWorkspaceReferences: vi.fn(async() => []) },
      owners: { resolve: vi.fn(async() => new Map([[HASH, { owner: { kind: 'delegated' as const, tasks: [task({ taskStatus: 'failed', jobStatus: 'failed' })] }, referencedByContainer: false }]])) },
      policy: { assess: vi.fn(() => ({ remove: true, reason: 'eligible', notModifiedAfterMs: NOW - 10 * 60 * 1_000, jobId: 'job-1', taskIndex: 0 })) },
      reporter: new AgentWorkspaceGitStateReporter(logger),
      logger,
      now: () => NOW,
    });

    const pass = sweeper.beginPass({ dryRun: false, path: 'timer' });
    await pass.sweepPrunedContainer({
      id: 'container-1',
      name: 'sulla-agent-job-1-0',
      labels: { 'com.sulla.job-id': 'job-1', 'com.sulla.task-index': '0' },
      running: false,
      status: 'exited',
      finishedAtMs: NOW - HOUR,
      createdAtMs: NOW - HOUR,
      startedAt: null,
      sizeRwBytes: 10,
      persistenceHash: HASH,
    });
    await pass.sweepOrphans();

    expect(events).toEqual(['warn', 'remove']);
    expect(pass.receipt()).toMatchObject({
      status: 'completed',
      removed: [{ hash: HASH, jobId: 'job-1', taskIndex: 0, gitState: 'unpushed' }],
    });
  });

  // risk: data loss — a later orphan sweep must not delete a terminal workspace while the retained container still references it.
  it('keeps the workspace for a terminal container whose excluded file blocked removal', async() => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const remove = vi.fn(async() => []);
    const references = {
      listWorkspaceReferences: vi.fn(async() => [{
        id: 'retained-container',
        name: 'sulla-agent-job-1-0',
        labels: { 'com.sulla.job-id': 'job-1', 'com.sulla.persistence-hash': HASH },
        mountSources: [],
        persistenceHash: HASH,
      }]),
    };
    const resolve = vi.fn(async(input: Parameters<AgentWorkspaceOwnershipResolver['resolve']>[0]) => new Map<string, Awaited<ReturnType<AgentWorkspaceOwnershipResolver['resolve']>> extends Map<string, infer Ownership> ? Ownership : never>(input.hashes.map(hash => [hash, {
      owner: { kind: 'delegated' as const, tasks: [task({ jobStatus: 'failed', taskStatus: 'error', finishedAtMs: NOW - HOUR })] },
      referencedByContainer: input.references.some(reference => reference.persistenceHash === hash),
    }])));
    const sweeper = new AgentWorkspaceSweeper({
      directories: {
        list: vi.fn(async() => [{ hash: HASH, newestShallowMtimeMs: NOW - HOUR, legacyRepoPresent: false, unsafe: false, gitState: null }]),
        readGitStates: vi.fn(async() => new Map()),
        remove,
      },
      references,
      owners: { resolve },
      policy: new AgentWorkspaceRetentionPolicy(DAY),
      reporter: new AgentWorkspaceGitStateReporter(logger),
      logger,
      now: () => NOW,
    });

    const pass = sweeper.beginPass({ dryRun: false, path: 'timer' });
    await pass.sweepOrphans();

    expect(references.listWorkspaceReferences).toHaveBeenCalledOnce();
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({
      references: expect.arrayContaining([expect.objectContaining({ id: 'retained-container', persistenceHash: HASH })]),
    }));
    expect(remove).not.toHaveBeenCalled();
    expect(pass.receipt().skippedCounts['container-references-workspace']).toBe(1);
  });
});
