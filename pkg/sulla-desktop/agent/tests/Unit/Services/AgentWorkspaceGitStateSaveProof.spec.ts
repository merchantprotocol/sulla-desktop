// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import type { AgentWorkspaceRemovalGate } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceRemovalGate';
import type { SavedWorkspaceRecord } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceSaveTypes';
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
const ROOT = '/mnt/data/sulla/runtime/conversations';
const LEGACY_REPO_PATH = `${ ROOT }/${ HASH }/workspace/repo`;
// What a container-local workspace directory really holds besides the receipt: Sulla runtime state.
const RUNTIME_ENTRIES = [
  { path: '.launch-lease', directory: false },
  { path: `.provider-workspace-layout-${ 'a'.repeat(32) }.marker`, directory: false },
  { path: 'home', directory: true },
  { path: 'home/antigravity', directory: true },
  { path: 'home/claude', directory: true },
  { path: 'home/codex', directory: true },
];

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
    shallowEntries: RUNTIME_ENTRIES,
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
  removalGate?: AgentWorkspaceRemovalGate;
  savedRecord?: SavedWorkspaceRecord | null;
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
  const proof = new AgentWorkspaceGitStateSaveProof(ROOT);
  const evaluate = vi.spyOn(proof, 'evaluate');
  const sweeper = new AgentWorkspaceSweeper({
    directories,
    references: { listWorkspaceReferences: vi.fn(async() => []) },
    owners,
    policy: new AgentWorkspaceRetentionPolicy(0),
    reporter: new AgentWorkspaceGitStateReporter(logger),
    savedWorkspaceRecords: { find: vi.fn(async() => options.savedRecord ?? null) },
    ...(options.withProof === false ? {} : { gitStateProof: proof }),
    ...(options.removalGate ? { removalGate: options.removalGate } : {}),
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
  // risk: data loss — a clean receipt cannot prove commits still exist on GitHub or cover all workspace state.
  it('keeps a legacy workspace when the only save proof is a clean receipt', async() => {
    const entry = listing();
    expect(entry.newestShallowMtimeMs).toBeGreaterThan(CHECKED_AT);
    const harness = createHarness(entry);

    const receipt = await harness.run();

    expect(harness.evaluate).toHaveBeenCalledWith(entry, CONTENT_MTIME);
    expect(harness.directories.remove).not.toHaveBeenCalled();
    expect(receipt).toMatchObject({ status: 'completed', removed: [], skippedCounts: { 'receipt-proof-disabled': 1 } });
    expect(harness.logger.info).toHaveBeenCalledWith(expect.stringContaining('receipt-proof-disabled'));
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
  it('keeps a durably saved workspace when the recheck before removal finds a container reference', async() => {
    const savedRecord: SavedWorkspaceRecord = {
      persistenceHash: HASH,
      kind: 'delegated',
      jobId: 'job-legacy',
      taskIndex: 0,
      repos: [],
      savedAt: new Date(RECEIPT_WRITE_MTIME + 1_000).toISOString(),
      reason: 'failed',
    };
    const harness = createHarness(listing(), {
      owners: [TERMINAL_OWNER, { ...TERMINAL_OWNER, referencedByContainer: true }],
      savedRecord,
    });

    const receipt = await harness.run();

    expect(harness.evaluate).not.toHaveBeenCalled();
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

  // risk: data loss — the receipt only covers git repos; anything else in the workspace directory
  // (loose notes, a scratch dir, a repo the receipt does not list) must keep it.
  it.each<[string, { path: string; directory: boolean }[]]>([
    ['a loose notes.md', [{ path: 'notes.md', directory: false }]],
    ['a scratch dir without .git', [{ path: 'scratch', directory: true }]],
    ['an unlisted repo dir', [{ path: 'workspace', directory: true }, { path: 'workspace/other-repo', directory: true }]],
    ['a loose file in the legacy workspace', [{ path: 'workspace', directory: true }, { path: 'workspace/repo', directory: true }, { path: 'workspace/todo.txt', directory: false }]],
    ['an unknown entry under home', [{ path: 'home/projects', directory: true }]],
  ])('keeps a clean-receipt workspace that also holds %s', async(_label, extra) => {
    const gitState = cleanGitState({ repos: [{ path: LEGACY_REPO_PATH, branch: 'feature', head: 'abc', dirtyFiles: 0, unpushedCommits: 0, upstream: 'origin/feature' }] });
    const harness = createHarness(listing({ gitState, shallowEntries: [...RUNTIME_ENTRIES, ...extra] }));

    const receipt = await harness.run();

    expect(harness.directories.remove).not.toHaveBeenCalled();
    expect(receipt).toMatchObject({ removed: [], skippedCounts: { 'saved-record-missing': 1, 'git-state-receipt-uncovered-entries': 1 } });
    expect(harness.logger.warn).toHaveBeenCalledWith(expect.stringContaining('entries the git-state receipt does not cover'));
  });

  // risk: data loss — even a receipt covering every listed repo remains diagnostic, not deletion authority.
  it.each([
    ['legacy workspace/ repo', LEGACY_REPO_PATH, [{ path: 'workspace', directory: true }, { path: 'workspace/repo', directory: true }]],
    ['top-level repo (trailing slash, unnormalised path)', `${ ROOT }//${ HASH }/repo/`, [{ path: 'repo', directory: true }]],
  ] as const)('keeps a workspace whose only proof besides runtime state is a listed repo receipt (%s)', async(_label, repoPath, extra) => {
    const gitState = cleanGitState({ repos: [{ path: repoPath, branch: 'feature', head: 'abc', dirtyFiles: 0, unpushedCommits: 0, upstream: 'origin/feature' }] });
    const harness = createHarness(listing({ gitState, shallowEntries: [...RUNTIME_ENTRIES, ...extra] }));

    const receipt = await harness.run();

    expect(harness.directories.remove).not.toHaveBeenCalled();
    expect(receipt).toMatchObject({ removed: [], skippedCounts: { 'receipt-proof-disabled': 1 } });
  });

  // risk: data loss — a repo path from another workspace hash must not cover this workspace's directory.
  it('keeps the workspace when the listed repo belongs to a different workspace hash', async() => {
    const gitState = cleanGitState({ repos: [{ path: `${ ROOT }/${ 'f'.repeat(32) }/workspace/repo`, branch: 'feature', head: 'abc', dirtyFiles: 0, unpushedCommits: 0, upstream: 'origin/feature' }] });
    const harness = createHarness(listing({ gitState, shallowEntries: [...RUNTIME_ENTRIES, { path: 'workspace', directory: true }, { path: 'workspace/repo', directory: true }] }));

    const receipt = await harness.run();

    expect(harness.directories.remove).not.toHaveBeenCalled();
    expect(receipt).toMatchObject({ skippedCounts: { 'git-state-receipt-uncovered-entries': 1 } });
  });

  // risk: data loss — an older guest listing without the entry list, or a failed/oversized scan, keeps the workspace.
  it.each([
    ['missing', undefined],
    ['null', null],
  ] as const)('keeps the workspace when the entry list is %s', async(_label, value) => {
    const entry = listing();
    if (value === undefined) delete entry.shallowEntries;
    else entry.shallowEntries = value;
    const harness = createHarness(entry);

    const receipt = await harness.run();

    expect(harness.directories.remove).not.toHaveBeenCalled();
    expect(receipt).toMatchObject({ removed: [], skippedCounts: { 'git-state-receipt-entries-unknown': 1 } });
  });
});
