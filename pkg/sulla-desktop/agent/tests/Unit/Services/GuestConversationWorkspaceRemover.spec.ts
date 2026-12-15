// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { AgentWorkspaceRemovalGate } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceRemovalGate';
import { AgentWorkspaceGitStateReporter, AgentWorkspaceGitStateSaveProof } from '@pkg/main/agentContainerPrune/AgentWorkspaceGitStateReporter';
import { AgentWorkspaceRetentionPolicy } from '@pkg/main/agentContainerPrune/AgentWorkspaceRetentionPolicy';
import { AgentWorkspaceSweeper } from '@pkg/main/agentContainerPrune/AgentWorkspaceSweeper';
import type { AgentWorkspaceGitState } from '@pkg/main/agentContainerPrune/AgentContainerPruneTypes';
import { GuestConversationWorkspaceRemover, type AgentWorkspaceDirectoryPort } from '@pkg/main/agentContainerPrune/GuestConversationWorkspaceRemover';

const created: string[] = [];

async function fixture(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sulla-workspace-remover-'));
  created.push(root);
  return root;
}

function pythonRunner(pathValue: string) {
  return {
    async run(args: string[], input: string, timeoutMs: number): Promise<string> {
      return await new Promise<string>((resolve, reject) => {
        const executable = args[0] === 'python3' ? '/usr/bin/python3' : args[0];
        const child = spawn(executable, args.slice(1), {
          env: { ...process.env, PATH: pathValue },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];
        const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
        child.stdout.on('data', chunk => stdout.push(Buffer.from(chunk)));
        child.stderr.on('data', chunk => stderr.push(Buffer.from(chunk)));
        child.on('error', reject);
        child.on('close', code => {
          clearTimeout(timer);
          if (code === 0) resolve(Buffer.concat(stdout).toString('utf8'));
          else reject(new Error(Buffer.concat(stderr).toString('utf8') || `guest script exited ${ code }`));
        });
        child.stdin.end(input);
      });
    },
  };
}

const runner = pythonRunner('/nonexistent');

const MINUTE = 60 * 1_000;

function validReceipt(checkedAt = Date.now()): string {
  return JSON.stringify({
    version: 1,
    checkedAt,
    containerName: 'sulla-agent-job-1-0',
    jobId: 'job-1',
    taskIndex: 0,
    persistenceKind: 'delegated',
    repos: [],
    error: null,
  });
}

async function setMtime(target: string, mtimeMs: number): Promise<void> {
  const date = new Date(mtimeMs);
  await fs.utimes(target, date, date);
}

async function createTimedWorkspace(root: string, deepEditAfterCheckedAt: boolean): Promise<{ hash: string; nowMs: number; workspace: string; checkedAt: number }> {
  const hash = '9'.repeat(32);
  const workspace = path.join(root, hash);
  const repo = path.join(workspace, 'workspace', 'repo');
  const source = path.join(repo, 'src');
  await fs.mkdir(source, { recursive: true });
  const content = path.join(source, 'saved.ts');
  await fs.writeFile(content, 'saved before receipt\n');

  const nowMs = Date.now();
  const policyCutoffMs = nowMs - 10 * MINUTE;
  const checkedAt = policyCutoffMs - MINUTE;
  const contentAt = checkedAt - MINUTE;
  const receiptAt = checkedAt + 10_000;
  const rootAt = checkedAt + 20_000;
  await setMtime(content, contentAt);
  await setMtime(source, contentAt);
  await setMtime(repo, contentAt);
  await setMtime(path.join(workspace, 'workspace'), contentAt);

  const receipt: AgentWorkspaceGitState = {
    version: 1,
    checkedAt,
    containerName: 'sulla-agent-job-1-0',
    jobId: 'job-1',
    taskIndex: 0,
    persistenceKind: 'delegated',
    repos: [{ path: repo, branch: 'main', head: 'abc123', dirtyFiles: 0, unpushedCommits: 0, upstream: 'origin/main' }],
    error: null,
  };
  await fs.writeFile(path.join(workspace, '.workspace-git-state.json'), JSON.stringify(receipt));
  await setMtime(path.join(workspace, '.workspace-git-state.json'), receiptAt);

  if (deepEditAfterCheckedAt) {
    const lateEdit = path.join(source, 'late.ts');
    await fs.writeFile(lateEdit, 'edited after receipt proof\n');
    await setMtime(lateEdit, checkedAt + 30_000);
    await setMtime(source, checkedAt + 30_000);
  }
  await setMtime(workspace, rootAt);

  return { hash, nowMs, workspace, checkedAt };
}

async function createReceiptSweep(
  root: string,
  nowMs: number,
  options: {
    savedAtMs?: number;
    gate?: AgentWorkspaceRemovalGate;
    afterDeepScan?: (hash: string) => void | Promise<void>;
  } = {},
) {
  const bin = path.join(root, 'bin');
  await fs.mkdir(bin);
  const docker = path.join(bin, 'docker');
  await fs.writeFile(docker, '#!/bin/sh\nexit 0\n');
  await fs.chmod(docker, 0o755);
  const guestDirectories = new GuestConversationWorkspaceRemover(pythonRunner(bin), root);
  const directories: AgentWorkspaceDirectoryPort = options.afterDeepScan ? {
    list: () => guestDirectories.list(),
    readGitStates: hashes => guestDirectories.readGitStates(hashes),
    remove: (requests, budgetMs, authorizeRename) => guestDirectories.remove(requests, budgetMs, async hash => {
      await options.afterDeepScan?.(hash);
      return authorizeRename?.(hash) ?? true;
    }),
  } : guestDirectories;
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const owners = {
    resolve: vi.fn(async({ hashes }: { hashes: string[] }) => new Map(hashes.map(hash => [hash, {
      owner: { kind: 'delegated' as const, tasks: [{ jobId: 'job-1', taskIndex: 0, jobStatus: 'failed', taskStatus: 'error', finishedAtMs: nowMs - 60 * MINUTE, visibility: 'hidden' as const }] },
      referencedByContainer: false,
    }]))),
  };
  const sweeper = new AgentWorkspaceSweeper({
    directories,
    references: { listWorkspaceReferences: vi.fn(async() => []) },
    owners,
    policy: new AgentWorkspaceRetentionPolicy(0),
    reporter: new AgentWorkspaceGitStateReporter(logger),
    savedWorkspaceRecords: {
      find: vi.fn(async(persistenceHash: string) => options.savedAtMs === undefined ? null : ({
        persistenceHash,
        kind: 'delegated' as const,
        jobId: 'job-1',
        taskIndex: 0,
        repos: [],
        savedAt: new Date(options.savedAtMs).toISOString(),
        reason: 'failed' as const,
      })),
    },
    gitStateProof: new AgentWorkspaceGitStateSaveProof(root),
    ...(options.gate ? { removalGate: options.gate } : {}),
    logger,
    now: () => nowMs,
  });
  const [listing] = await directories.list();
  const pass = sweeper.beginPass({ dryRun: false, path: 'timer' });
  await pass.sweepOrphans();

  return { receipt: pass.receipt(), logger, listing, directories, guestDirectories };
}

afterEach(async() => {
  await Promise.all(created.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

describe('GuestConversationWorkspaceRemover safety fixture', () => {
  // Story: Cleanup never follows a symlinked workspace or accepts a non-hash target so that unrelated VM data cannot be deleted
  // Asked: 2026-12-10 · Source: ACCEPTANCE-agent-workspace-isolation.md, L1 deletion safety
  // Catches: the privileged guest remover traversing a symlink or malformed workspace identifier
  it('refuses symlinked and non-hex workspace targets', async() => {
    const root = await fixture();
    const outside = await fixture();
    const hash = 'a'.repeat(32);
    await fs.writeFile(path.join(outside, 'keep.txt'), 'keep');
    await fs.symlink(outside, path.join(root, hash));
    const remover = new GuestConversationWorkspaceRemover(runner, root);
    const results = await remover.remove([
      { hash, notModifiedAfterMs: Date.now() + 1_000 },
      { hash: '../not-a-hash', notModifiedAfterMs: Date.now() + 1_000 },
    ], 5_000);

    expect(results).toEqual([
      expect.objectContaining({ hash, removed: false, skippedReason: 'unsafe-entry' }),
      expect.objectContaining({ hash: '../not-a-hash', removed: false, skippedReason: 'invalid-hash' }),
    ]);
    await expect(fs.readFile(path.join(outside, 'keep.txt'), 'utf8')).resolves.toBe('keep');
  });

  // Story: Workspace deletion fails closed when Docker cannot prove that no container references it
  // Asked: 2026-12-10 · Source: ACCEPTANCE-agent-workspace-isolation.md, L2 and two-container break-it case
  // Catches: a Docker outage being mistaken for proof that a workspace is orphaned
  it('keeps the workspace when Docker is unavailable', async() => {
    const root = await fixture();
    const hash = 'b'.repeat(32);
    const workspace = path.join(root, hash);
    await fs.mkdir(workspace);
    await fs.writeFile(path.join(workspace, 'work.txt'), 'unfinished');
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(path.join(workspace, 'work.txt'), old, old);
    await fs.utimes(workspace, old, old);
    const remover = new GuestConversationWorkspaceRemover(runner, root);

    await expect(remover.remove([{ hash, notModifiedAfterMs: Date.now() }], 5_000)).resolves.toEqual([
      expect.objectContaining({ hash, removed: false, skippedReason: 'docker-unavailable' }),
    ]);
    await expect(fs.readFile(path.join(workspace, 'work.txt'), 'utf8')).resolves.toBe('unfinished');
  });

  // risk: data loss — a container can start referencing the bind directory after validation but before the atomic rename.
  it('keeps the workspace when a Docker reference appears between validation and rename', async() => {
    const root = await fixture();
    const hash = '5'.repeat(32);
    const workspace = path.join(root, hash);
    const content = path.join(workspace, 'work.txt');
    const state = path.join(root, 'docker-ps-state');
    const calls = path.join(root, 'docker-calls');
    const bin = path.join(root, 'bin');
    const docker = path.join(bin, 'docker');
    await fs.mkdir(workspace);
    await fs.mkdir(bin);
    await fs.writeFile(content, 'keep while a container is starting');
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(content, old, old);
    await fs.utimes(workspace, old, old);
    await fs.writeFile(docker, `#!/usr/bin/python3
import json, os, sys
state = ${ JSON.stringify(state) }
calls = ${ JSON.stringify(calls) }
hash_value = ${ JSON.stringify(hash) }
with open(calls, "a", encoding="utf-8") as log:
    log.write(sys.argv[1] + "\\n")
if sys.argv[1] == "ps":
    if os.path.exists(state):
        print("0123456789abcdef")
    else:
        open(state, "w", encoding="utf-8").close()
elif sys.argv[1] == "inspect":
    print(json.dumps({"com.sulla.persistence-hash": hash_value}))
else:
    raise SystemExit(1)
`);
    await fs.chmod(docker, 0o755);
    const remover = new GuestConversationWorkspaceRemover(pythonRunner(bin), root);

    const [result] = await remover.remove([{ hash, notModifiedAfterMs: Date.now() }], 5_000);

    expect(result).toMatchObject({ hash, removed: false, skippedReason: 'container-references-workspace' });
    expect(await fs.readFile(calls, 'utf8')).toBe('ps\nps\ninspect\n');
    await expect(fs.readFile(content, 'utf8')).resolves.toBe('keep while a container is starting');
  });

  // Story: Receipt metadata is ignored by content mtimes only when it is a valid recorder output
  // Catches: a similarly named user file being hidden from the deep cutoff
  // risk: disk leak (proof never passes) and data loss (a real content edit hidden from the proof)
  it('lists a content mtime that ignores only valid receipt files and the directory itself', async() => {
    const root = await fixture();
    const hash = 'c'.repeat(32);
    const workspace = path.join(root, hash);
    await fs.mkdir(path.join(workspace, 'workspace'), { recursive: true });
    const contentAt = new Date(Date.parse('2026-12-14T10:00:00.000Z'));
    await fs.utimes(path.join(workspace, 'workspace'), contentAt, contentAt);
    // Same shape as the atomic receipt writer: '.<name>.<pid>.tmp' renamed over the receipt.
    const receipt = validReceipt(contentAt.getTime());
    await fs.writeFile(path.join(workspace, '..workspace-git-state.json.4242.tmp'), receipt);
    await fs.rename(path.join(workspace, '..workspace-git-state.json.4242.tmp'), path.join(workspace, '.workspace-git-state.json'));
    await fs.writeFile(path.join(workspace, '..workspace-git-state.json.4343.tmp'), receipt);
    const remover = new GuestConversationWorkspaceRemover(runner, root);

    const [listed] = await remover.list();

    expect(listed.hash).toBe(hash);
    expect(listed.newestShallowContentMtimeMs).toBe(contentAt.getTime());
    expect(listed.newestShallowMtimeMs).toBeGreaterThan(contentAt.getTime());

    const editedAt = new Date(contentAt.getTime() + 60_000);
    await fs.writeFile(path.join(workspace, 'notes.txt'), 'edited after the receipt');
    await fs.utimes(path.join(workspace, 'notes.txt'), editedAt, editedAt);

    const [afterEdit] = await remover.list();

    expect(afterEdit.newestShallowContentMtimeMs).toBe(editedAt.getTime());
  });

  // risk: data loss — a malformed file with the recorder's temp name is user content, not receipt metadata.
  it('counts a similarly named non-receipt file in the deep cutoff', async() => {
    const root = await fixture();
    const hash = '4'.repeat(32);
    const workspace = path.join(root, hash);
    await fs.mkdir(path.join(workspace, 'workspace'), { recursive: true });
    const checkedAt = Date.now() - 60_000;
    const newerContentAt = checkedAt + 10_000;
    const fakeReceiptTemp = path.join(workspace, '..workspace-git-state.json.42.tmp');
    await fs.writeFile(path.join(workspace, 'workspace', 'saved.txt'), 'saved');
    await fs.writeFile(path.join(workspace, '.workspace-git-state.json'), validReceipt(checkedAt));
    await fs.writeFile(fakeReceiptTemp, 'notes, not a receipt');
    await setMtime(path.join(workspace, 'workspace', 'saved.txt'), checkedAt - 10_000);
    await setMtime(path.join(workspace, 'workspace'), checkedAt - 10_000);
    await setMtime(path.join(workspace, '.workspace-git-state.json'), checkedAt + 1_000);
    await setMtime(fakeReceiptTemp, newerContentAt);
    const actualNewerContentMtime = Math.floor((await fs.stat(fakeReceiptTemp)).mtimeMs);
    const remover = new GuestConversationWorkspaceRemover(runner, root);

    const [listing] = await remover.list();
    const [result] = await remover.remove([{ hash, notModifiedAfterMs: checkedAt }], 5_000);

    expect(actualNewerContentMtime).toBeGreaterThan(checkedAt);
    expect(listing.newestShallowContentMtimeMs).toBe(actualNewerContentMtime);
    expect(result).toMatchObject({ hash, removed: false, skippedReason: 'recently-modified' });
    await expect(fs.readFile(fakeReceiptTemp, 'utf8')).resolves.toBe('notes, not a receipt');
  });

  // Catches: a workspace holding only its receipt yielding a content mtime that would trivially pass the proof
  // risk: data loss — the receipt proof must fail closed when there is no content to compare
  it('lists a null content mtime when the workspace holds only its receipt', async() => {
    const root = await fixture();
    const hash = 'e'.repeat(32);
    await fs.mkdir(path.join(root, hash));
    await fs.writeFile(path.join(root, hash, '.workspace-git-state.json'), validReceipt());
    const remover = new GuestConversationWorkspaceRemover(runner, root);

    const [listed] = await remover.list();

    expect(listed.newestShallowContentMtimeMs).toBeNull();
    expect(listed.newestShallowMtimeMs).toBeGreaterThan(0);
  });

  // Catches: the guest listing hiding a loose file or unlisted directory from the receipt coverage check
  // risk: data loss — the receipt proof can only refuse what the listing reports
  it('lists direct entries plus the children of home/ and workspace/, without the receipt or its temp files', async() => {
    const root = await fixture();
    const hash = 'f'.repeat(32);
    const workspace = path.join(root, hash);
    await fs.mkdir(path.join(workspace, 'home', 'claude'), { recursive: true });
    await fs.mkdir(path.join(workspace, 'workspace', 'repo', 'src'), { recursive: true });
    await fs.writeFile(path.join(workspace, 'workspace', 'repo', 'src', 'deep.ts'), 'nested');
    await fs.writeFile(path.join(workspace, 'notes.md'), 'loose');
    await fs.writeFile(path.join(workspace, '.launch-lease'), '1');
    await fs.writeFile(path.join(workspace, '.workspace-git-state.json'), validReceipt());
    await fs.writeFile(path.join(workspace, '..workspace-git-state.json.17.tmp'), validReceipt());
    const remover = new GuestConversationWorkspaceRemover(runner, root);

    const [listed] = await remover.list();

    expect(listed.shallowEntries).toEqual([
      { path: '.launch-lease', directory: false },
      { path: 'home', directory: true },
      { path: 'home/claude', directory: true },
      { path: 'notes.md', directory: false },
      { path: 'workspace', directory: true },
      { path: 'workspace/repo', directory: true },
    ]);
  });

  // risk: data loss — a deep workspace edit after the save cutoff must block deletion.
  it('keeps a workspace with a deep edit newer than the final content cutoff', async() => {
    const root = await fixture();
    const { hash, nowMs, workspace, checkedAt } = await createTimedWorkspace(root, true);
    const { receipt, logger, listing, guestDirectories } = await createReceiptSweep(root, nowMs);

    expect(listing.newestShallowMtimeMs).toBeGreaterThan(checkedAt);
    expect(listing.newestShallowMtimeMs).toBeLessThan(nowMs - 10 * MINUTE);
    expect(listing.newestShallowContentMtimeMs).toBeLessThan(checkedAt);
    expect(receipt).toMatchObject({ removed: [], skippedCounts: { 'receipt-proof-disabled': 1 } });
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('receipt-proof-disabled'));
    await expect(guestDirectories.remove([{ hash, notModifiedAfterMs: checkedAt }], 5_000)).resolves.toEqual([
      expect.objectContaining({ hash, removed: false, skippedReason: 'recently-modified' }),
    ]);
    await expect(fs.readFile(path.join(workspace, 'workspace', 'repo', 'src', 'late.ts'), 'utf8')).resolves.toBe('edited after receipt proof\n');
  });

  // risk: data loss — a clean receipt and old content do not authorize a workspace deletion.
  it('keeps a clean-receipt workspace when only the receipt file and root mtime are newer than checkedAt', async() => {
    const root = await fixture();
    const { hash, nowMs, workspace, checkedAt } = await createTimedWorkspace(root, false);
    const { receipt, listing } = await createReceiptSweep(root, nowMs);

    expect(listing.newestShallowMtimeMs).toBeGreaterThan(checkedAt);
    expect(listing.newestShallowMtimeMs).toBeLessThan(nowMs - 10 * MINUTE);
    expect(listing.newestShallowContentMtimeMs).toBeLessThan(checkedAt);
    expect(receipt).toMatchObject({ removed: [], skippedCounts: { 'receipt-proof-disabled': 1 } });
    await expect(fs.stat(workspace)).resolves.toBeTruthy();
  });

  // risk: disk leak — a durable save record covering all current content still permits cleanup.
  it('removes a durably saved workspace when no content is newer than the save record', async() => {
    const root = await fixture();
    const { hash, nowMs, workspace } = await createTimedWorkspace(root, false);
    const savedAtMs = nowMs - 5 * MINUTE;
    const { receipt, listing } = await createReceiptSweep(root, nowMs, { savedAtMs, gate: new AgentWorkspaceRemovalGate() });

    expect(listing.newestShallowMtimeMs).toBeLessThan(savedAtMs);
    expect(listing.newestShallowContentMtimeMs).toBeLessThan(savedAtMs);
    expect(receipt).toMatchObject({ removed: [{ hash }], skippedCounts: {} });
    await expect(fs.stat(workspace)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // risk: data loss — a queued launch/wake owns the hash before the sweep acquires the gate.
  it('keeps a durable-save workspace when a wake is already waiting at gate acquisition', async() => {
    const root = await fixture();
    const { hash, nowMs, workspace } = await createTimedWorkspace(root, false);
    const gate = new AgentWorkspaceRemovalGate();
    let acquired!: () => void;
    const acquiredPromise = new Promise<void>(resolve => { acquired = resolve });
    let releaseHolder!: () => void;
    const releasePromise = new Promise<void>(resolve => { releaseHolder = resolve });
    let wakeRan = false;
    const holder = gate.runExclusive(hash, async() => {
      acquired();
      await releasePromise;
    }, 'launch');
    await acquiredPromise;
    const wake = gate.runExclusive(hash, async() => { wakeRan = true; }, 'launch');

    try {
      expect(gate.hasWaiter(hash)).toBe(true);
      const result = await createReceiptSweep(root, nowMs, { savedAtMs: nowMs - 5 * MINUTE, gate });

      expect(result.receipt).toMatchObject({ removed: [], skippedCounts: { 'workspace-removal-waiter-pending': 1 } });
      await expect(fs.stat(workspace)).resolves.toBeTruthy();
    } finally {
      releaseHolder();
      await Promise.all([holder, wake]);
    }
    expect(wakeRan).toBe(true);
  });

  // risk: data loss — a wake queued after deep validation must cancel the pending rename.
  it('keeps a durable-save workspace when a wake arrives after the deep scan and before rename', async() => {
    const root = await fixture();
    const { hash, nowMs, workspace } = await createTimedWorkspace(root, false);
    const gate = new AgentWorkspaceRemovalGate();
    let wake!: Promise<void>;
    let queuedWake = false;

    const result = await createReceiptSweep(root, nowMs, {
      savedAtMs: nowMs - 5 * MINUTE,
      gate,
      afterDeepScan: scannedHash => {
        expect(scannedHash).toBe(hash);
        queuedWake = true;
        wake = gate.runExclusive(hash, async() => {}, 'launch');
      },
    });
    await wake;

    expect(queuedWake).toBe(true);
    expect(result.receipt).toMatchObject({ removed: [], skippedCounts: { 'guest-workspace-removal-waiter-pending': 1 } });
    await expect(fs.stat(workspace)).resolves.toBeTruthy();
    expect(result.logger.info).toHaveBeenCalledWith(expect.stringContaining('workspace-removal-waiter-pending'));
  });
});
