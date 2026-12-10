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
});
