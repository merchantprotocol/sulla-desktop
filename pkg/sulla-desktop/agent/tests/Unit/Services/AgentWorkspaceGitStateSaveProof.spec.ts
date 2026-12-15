// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { AgentWorkspaceGitStateReporter, AgentWorkspaceGitStateSaveProof } from '@pkg/main/agentContainerPrune/AgentWorkspaceGitStateReporter';
import type { AgentWorkspaceOwnership } from '@pkg/main/agentContainerPrune/AgentWorkspaceOwnershipResolver';
import { AgentWorkspaceRetentionPolicy } from '@pkg/main/agentContainerPrune/AgentWorkspaceRetentionPolicy';
import { AgentWorkspaceSweeper } from '@pkg/main/agentContainerPrune/AgentWorkspaceSweeper';
import type {
  AgentWorkspaceDirectoryListing,
  AgentWorkspaceGitState,
  AgentWorkspaceRemovalRequest,
} from '@pkg/main/agentContainerPrune/AgentContainerPruneTypes';
import type { AgentWorkspaceDirectoryPort } from '@pkg/main/agentContainerPrune/GuestConversationWorkspaceRemover';

const NOW = Date.parse('2026-12-14T18:00:00.000Z');
const MINUTE = 60 * 1_000;
const HOUR = 60 * MINUTE;
const HASH = 'd'.repeat(32);

// Timeline of a legacy workspace: content last written, then the receipt probe ran (checkedAt), then
// the receipt was written with tmp+rename, which bumped the receipt and directory mtimes.
const CONTENT_MTIME = NOW - 3 * HOUR;
const CHECKED_AT = NOW - 2 * HOUR;
const RECEIPT_WRITE_MTIME = CHECKED_AT + 50;

function cleanGitState(overrides: Partial<AgentWorkspaceGitState> = {}): AgentWorkspaceGitState {
  return {
    version: 1,
    checkedAt: CHECKED_AT,
    containerName: 'sulla-agent-job-legacy-0',
    jobId: 'job-legacy',
    taskIndex: 0,
    persistenceKind: 'delegated',
    repos: [{ path: '/workspace/repo', branch: 'feature', head: 'abc123', dirtyFiles: 0, unpushedCommits: 0, upstream: 'origin/feature' }],
    error: null,
    ...overrides,
  };
}

function listing(overrides: Partial<AgentWorkspaceDirectoryListing> = {}): AgentWorkspaceDirectoryListing {
  return {
    hash: HASH,
    newestShallowMtimeMs: RECEIPT_WRITE_MTIME,
    newestShallowContentMtimeMs: CONTENT_MTIME,
    legacyRepoPresent: false,
    unsafe: false,
    gitState: cleanGitState(),
    ...overrides,
  };
}

const TERMINAL_OWNER: AgentWorkspaceOwnership = {
  owner: {
    kind: 'delegated',
    tasks: [{ jobId: 'job-legacy', taskIndex: 0, jobStatus: 'failed', taskStatus: 'error', finishedAtMs: NOW - 2 * HOUR, visibility: 'hidden' }],
  },
  referencedByContainer: false,
};

interface HarnessOptions {
  owners?: AgentWorkspaceOwnership[];
  withProof?: boolean;
}

function createHarness(entry: AgentWorkspaceDirectoryListing, options: HarnessOptions = {}) {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const directories: AgentWorkspaceDirectoryPort = {
    list: vi.fn(async() => [entry]),
    readGitStates: vi.fn(async() => new Map()),
    remove: vi.fn(async(requests: AgentWorkspaceRemovalRequest[]) => requests.map(request => ({
      hash: request.hash,
      removed: true,
      skippedReason: null,
      bytes: 8_192,
      gitState: entry.gitState,
    }))),
  };
  // Each resolve call (initial pass, then the recheck before removal) takes the next owner; the last repeats.
  const ownerSequence = options.owners ?? [TERMINAL_OWNER];
  let resolveCalls = 0;
  const owners = {
    resolve: vi.fn(async(input: { hashes: string[] }) => {
      const ownership = ownerSequence[Math.min(resolveCalls++, ownerSequence.length - 1)];

      return new Map(input.hashes.map(hash => [hash, ownership]));
    }),
  };
  const proof = new AgentWorkspaceGitStateSaveProof();
  const evaluate = vi.spyOn(proof, 'evaluate');
  const sweeper = new AgentWorkspaceSweeper({
    directories,
    references: { listWorkspaceReferences: vi.fn(async() => []) },
    owners,
    policy: new AgentWorkspaceRetentionPolicy(0),
    reporter: new AgentWorkspaceGitStateReporter(logger),
    savedWorkspaceRecords: { find: vi.fn(async() => null) },
    ...(options.withProof === false ? {} : { gitStateProof: proof }),
    logger,
    now: () => NOW,
  });

  async function run() {
    const pass = sweeper.beginPass({ dryRun: false, path: 'timer' });
    await pass.sweepOrphans();

    return pass.receipt();
  }

  return { run, directories, evaluate, logger };
}

describe('AgentWorkspaceGitStateSaveProof through the workspace sweep', () => {
  // risk: disk leak — writing the receipt bumps the receipt and directory mtimes after checkedAt; a
  // clean receipt must still prove a legacy workspace saved when its content predates checkedAt.
  it('removes a legacy workspace whose clean receipt is newer than its content even though the directory and receipt mtimes are later', async() => {
    const entry = listing();
    expect(entry.newestShallowMtimeMs).toBeGreaterThan(CHECKED_AT);
    const harness = createHarness(entry);

    const receipt = await harness.run();

    expect(harness.evaluate).toHaveBeenCalledWith(entry, CONTENT_MTIME);
    expect(harness.directories.remove).toHaveBeenCalledTimes(1);
    expect(harness.directories.remove).toHaveBeenCalledWith([{ hash: HASH, notModifiedAfterMs: NOW - 10 * MINUTE }], expect.any(Number));
    expect(receipt).toMatchObject({ status: 'completed', removed: [{ hash: HASH, jobId: 'job-legacy', gitState: 'clean', bytes: 8_192 }], skippedCounts: {} });
  });

  // risk: data loss — content written after the receipt probe may not be on GitHub.
  it('keeps the workspace when content was modified after checkedAt', async() => {
    const harness = createHarness(listing({ newestShallowContentMtimeMs: CHECKED_AT + 1 }));

    const receipt = await harness.run();

    expect(harness.directories.remove).not.toHaveBeenCalled();
    expect(receipt).toMatchObject({ removed: [], skippedCounts: { 'saved-record-missing': 1, 'git-state-receipt-stale': 1 } });
    expect(harness.logger.warn).toHaveBeenCalledTimes(1);
    expect(harness.logger.warn).toHaveBeenCalledWith(expect.stringContaining('predates the newest workspace content modification'));
  });

  // risk: data loss — any receipt that does not prove every repo is clean and pushed must keep the workspace.
  it.each<[string, Partial<AgentWorkspaceDirectoryListing>]>([
    ['dirty', { gitState: cleanGitState({ repos: [{ path: '/workspace/repo', branch: 'feature', head: 'abc', dirtyFiles: 2, unpushedCommits: 0, upstream: 'origin/feature' }] }) }],
    ['unpushed', { gitState: cleanGitState({ repos: [{ path: '/workspace/repo', branch: 'feature', head: 'abc', dirtyFiles: 0, unpushedCommits: 1, upstream: 'origin/feature' }] }) }],
    ['no-upstream', { gitState: cleanGitState({ repos: [{ path: '/workspace/repo', branch: 'feature', head: 'abc', dirtyFiles: 0, unpushedCommits: 0, upstream: null }] }) }],
    ['no-repos', { gitState: cleanGitState({ repos: [] }) }],
    ['unknown', { gitState: cleanGitState({ error: 'git status timed out' }) }],
    ['missing', { gitState: null }],
    ['unreadable', { gitState: null, gitStateError: 'receipt is not valid JSON' }],
  ])('keeps the workspace when the receipt is %s', async(reason, overrides) => {
    const harness = createHarness(listing(overrides));

    const receipt = await harness.run();

    expect(harness.directories.remove).not.toHaveBeenCalled();
    expect(receipt).toMatchObject({ removed: [], skippedCounts: { 'saved-record-missing': 1, [`git-state-receipt-${ reason }`]: 1 } });
  });

  // risk: data loss — an older guest listing without the content field, or a workspace holding only
  // the receipt, must fail closed rather than fall back to an always-passing comparison.
  it.each([
    ['missing', undefined],
    ['null', null],
    ['NaN', Number.NaN],
    ['zero', 0],
  ] as const)('keeps the workspace when the content mtime is %s', async(_label, value) => {
    const entry = listing();
    if (value === undefined) delete entry.newestShallowContentMtimeMs;
    else entry.newestShallowContentMtimeMs = value;
    const harness = createHarness(entry);

    const receipt = await harness.run();

    expect(harness.directories.remove).not.toHaveBeenCalled();
    expect(receipt).toMatchObject({ removed: [], skippedCounts: { 'git-state-receipt-content-mtime-unknown': 1 } });
  });

  // risk: data loss — a clean receipt never overrides an owner that may still be using the workspace.
  it.each([
    ['job-not-terminal', { owner: { kind: 'delegated', tasks: [{ jobId: 'job-legacy', taskIndex: 0, jobStatus: 'running', taskStatus: 'running', finishedAtMs: null, visibility: 'hidden' }] }, referencedByContainer: false }],
    ['container-references-workspace', { ...TERMINAL_OWNER, referencedByContainer: true }],
  ] as const)('keeps a clean-receipt workspace when the owner check fails (%s)', async(reason, ownership) => {
    const harness = createHarness(listing(), { owners: [ownership as unknown as AgentWorkspaceOwnership] });

    const receipt = await harness.run();

    expect(harness.evaluate).not.toHaveBeenCalled();
    expect(harness.directories.remove).not.toHaveBeenCalled();
    expect(receipt).toMatchObject({ removed: [], skippedCounts: { [reason]: 1 } });
  });

  // risk: data loss — a container that starts using the workspace between listing and removal keeps it.
  it('keeps a clean-receipt workspace when the recheck before removal finds a container reference', async() => {
    const harness = createHarness(listing(), { owners: [TERMINAL_OWNER, { ...TERMINAL_OWNER, referencedByContainer: true }] });

    const receipt = await harness.run();

    expect(harness.evaluate).toHaveBeenCalledTimes(1);
    expect(harness.directories.remove).not.toHaveBeenCalled();
    expect(receipt).toMatchObject({ removed: [], skippedCounts: { 'recheck-container-references-workspace': 1 } });
  });

  // risk: data loss — without the receipt proof wired in, a missing saved record still keeps the workspace.
  it('keeps the workspace when no receipt proof is configured', async() => {
    const harness = createHarness(listing(), { withProof: false });

    const receipt = await harness.run();

    expect(harness.directories.remove).not.toHaveBeenCalled();
    expect(receipt).toMatchObject({ removed: [], skippedCounts: { 'saved-record-missing': 1 } });
  });
});
