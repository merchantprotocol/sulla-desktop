// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { AgentWorkspaceRemovalGate } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceRemovalGate';
import { AgentContainerRemover } from '@pkg/main/agentContainerPrune/AgentContainerRemover';
import { AgentWorkspaceGitStateReporter } from '@pkg/main/agentContainerPrune/AgentWorkspaceGitStateReporter';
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

async function createSweep(
  root: string,
  nowMs: number,
  options: {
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
    remover: new AgentContainerRemover({ gate: options.gate ?? new AgentWorkspaceRemovalGate(), logger }),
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

  // risk: data loss — a deep workspace edit after the cutoff must block deletion (the root mtime counts too).
  it('keeps a workspace with a deep edit newer than the requested cutoff', async() => {
    const root = await fixture();
    const { hash, workspace, checkedAt } = await createTimedWorkspace(root, true);
    const bin = path.join(root, 'bin');
    await fs.mkdir(bin);
    await fs.writeFile(path.join(bin, 'docker'), '#!/bin/sh\nexit 0\n');
    await fs.chmod(path.join(bin, 'docker'), 0o755);
    const remover = new GuestConversationWorkspaceRemover(pythonRunner(bin), root);

    await expect(remover.remove([{ hash, notModifiedAfterMs: checkedAt }], 5_000)).resolves.toEqual([
      expect.objectContaining({ hash, removed: false, skippedReason: 'recently-modified' }),
    ]);
    await expect(fs.readFile(path.join(workspace, 'workspace', 'repo', 'src', 'late.ts'), 'utf8')).resolves.toBe('edited after receipt proof\n');
  });

  // risk: disk leak — with no save step, an orphaned finished-agent workspace older than the launch grace is removed.
  it('removes an orphaned agent workspace whose content is all older than the launch-grace cutoff, with no save record', async() => {
    const root = await fixture();
    const { hash, nowMs, workspace } = await createTimedWorkspace(root, false);
    const { receipt, listing } = await createSweep(root, nowMs);

    expect(listing.newestShallowMtimeMs).toBeLessThan(nowMs - 10 * MINUTE);
    expect(receipt).toMatchObject({ removed: [{ hash, jobId: 'job-1', taskIndex: 0 }], skippedCounts: {} });
    await expect(fs.stat(workspace)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // risk: data loss — a deep edit inside the launch grace (a launch just wrote there) keeps the workspace.
  it('keeps an orphaned workspace with a deep edit inside the launch grace', async() => {
    const root = await fixture();
    const { nowMs, workspace } = await createTimedWorkspace(root, false);
    const lateEdit = path.join(workspace, 'workspace', 'repo', 'src', 'fresh.ts');
    await fs.writeFile(lateEdit, 'written by a fresh launch\n');
    await setMtime(lateEdit, nowMs - MINUTE);
    await setMtime(path.dirname(lateEdit), nowMs - 20 * MINUTE);
    await setMtime(path.join(workspace, 'workspace', 'repo'), nowMs - 20 * MINUTE);
    await setMtime(path.join(workspace, 'workspace'), nowMs - 20 * MINUTE);
    await setMtime(workspace, nowMs - 20 * MINUTE);

    const { receipt } = await createSweep(root, nowMs);

    expect(receipt).toMatchObject({ removed: [], skippedCounts: { 'guest-recently-modified': 1 } });
    await expect(fs.readFile(lateEdit, 'utf8')).resolves.toBe('written by a fresh launch\n');
  });

  // risk: data loss — a launch holding the hash keeps the workspace; the sweep never queues behind it.
  it('keeps the workspace when a launch holds its gate', async() => {
    const root = await fixture();
    const { hash, nowMs, workspace } = await createTimedWorkspace(root, false);
    const gate = new AgentWorkspaceRemovalGate();
    let releaseHolder!: () => void;
    const holder = gate.runExclusive(hash, () => new Promise<void>(resolve => { releaseHolder = resolve }), 'launch');

    try {
      const result = await createSweep(root, nowMs, { gate });

      expect(result.receipt).toMatchObject({ removed: [], skippedCounts: { 'workspace-removal-gate-held': 1 } });
      await expect(fs.stat(workspace)).resolves.toBeTruthy();
    } finally {
      releaseHolder();
      await holder;
    }
  });

  // risk: data loss — a queued launch/wake owns the hash before the sweep acquires the gate.
  it('keeps the workspace when a wake is already waiting at gate acquisition', async() => {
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
      const result = await createSweep(root, nowMs, { gate });

      expect(result.receipt).toMatchObject({ removed: [], skippedCounts: { 'workspace-removal-waiter-pending': 1 } });
      await expect(fs.stat(workspace)).resolves.toBeTruthy();
    } finally {
      releaseHolder();
      await Promise.all([holder, wake]);
    }
    expect(wakeRan).toBe(true);
  });

  // risk: data loss — a wake queued after deep validation must cancel the pending rename.
  it('keeps the workspace when a wake arrives after the deep scan and before rename', async() => {
    const root = await fixture();
    const { hash, nowMs, workspace } = await createTimedWorkspace(root, false);
    const gate = new AgentWorkspaceRemovalGate();
    let wake!: Promise<void>;
    let queuedWake = false;

    const result = await createSweep(root, nowMs, {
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
