// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { GuestConversationWorkspaceRemover } from '@pkg/main/agentContainerPrune/GuestConversationWorkspaceRemover';

const created: string[] = [];

async function fixture(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sulla-workspace-remover-'));
  created.push(root);
  return root;
}

const runner = {
  async run(args: string[], input: string, timeoutMs: number): Promise<string> {
    return await new Promise<string>((resolve, reject) => {
      const executable = args[0] === 'python3' ? '/usr/bin/python3' : args[0];
      const child = spawn(executable, args.slice(1), {
        // The fixture deliberately has no Docker binary, exercising the remover's fail-closed path.
        env: { ...process.env, PATH: '/nonexistent' },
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

  // Story: A clean git-state receipt can prove a legacy workspace saved even though writing it bumps the directory mtime
  // Asked: 2026-12-14 · Source: PR #3831 legacy receipt save proof
  // Catches: the listing counting the receipt, its tmp+rename sibling or the directory itself as workspace content
  // risk: disk leak (proof never passes) and data loss (a real content edit hidden from the proof)
  it('lists a content mtime that ignores the receipt, its temp files and the directory itself', async() => {
    const root = await fixture();
    const hash = 'c'.repeat(32);
    const workspace = path.join(root, hash);
    await fs.mkdir(path.join(workspace, 'workspace'), { recursive: true });
    const contentAt = new Date(Date.parse('2026-12-14T10:00:00.000Z'));
    await fs.utimes(path.join(workspace, 'workspace'), contentAt, contentAt);
    // Same shape as the atomic receipt writer: '.<name>.<pid>.tmp' renamed over the receipt.
    await fs.writeFile(path.join(workspace, '..workspace-git-state.json.4242.tmp'), '{}');
    await fs.rename(path.join(workspace, '..workspace-git-state.json.4242.tmp'), path.join(workspace, '.workspace-git-state.json'));
    await fs.writeFile(path.join(workspace, '..workspace-git-state.json.4343.tmp'), '{}');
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

  // Catches: a workspace holding only its receipt yielding a content mtime that would trivially pass the proof
  // risk: data loss — the receipt proof must fail closed when there is no content to compare
  it('lists a null content mtime when the workspace holds only its receipt', async() => {
    const root = await fixture();
    const hash = 'e'.repeat(32);
    await fs.mkdir(path.join(root, hash));
    await fs.writeFile(path.join(root, hash, '.workspace-git-state.json'), '{}');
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
    await fs.writeFile(path.join(workspace, '.workspace-git-state.json'), '{}');
    await fs.writeFile(path.join(workspace, '..workspace-git-state.json.17.tmp'), '{}');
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
});
