// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { ContainerWorkspaceSeeder } from '../../../services/GuestRuntimeTransport';

describe('ContainerWorkspaceSeeder', () => {
  class WorkspaceSeedFixture {
    readonly root = mkdtempSync(path.join(realpathSync(tmpdir()), 'sulla-container-seed-'));

    createSourceRepository(): string {
      execFileSync('git', ['init', '-b', 'worker-branch', this.root], { stdio: 'ignore' });
      writeFileSync(path.join(this.root, 'marker'), 'checked-in worker source');
      execFileSync('git', ['-C', this.root, 'add', 'marker'], { stdio: 'ignore' });
      execFileSync('git', ['-C', this.root, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-m', 'fixture'], { stdio: 'ignore' });
      execFileSync('git', ['-C', this.root, 'remote', 'add', 'origin', 'https://github.example.test/team/repo.git'], { stdio: 'ignore' });
      return this.root;
    }

    dispose(): void { rmSync(this.root, { recursive: true, force: true }); }
  }

  it('transfers a clean Git bundle into a running worker without a VM workspace bind', async() => {
    // risk: explicit workspacePath seeding writes the checkout to a shared VM directory
    const fixture = new WorkspaceSeedFixture();
    try {
      const source = fixture.createSourceRepository();
      const capture = vi.fn((command: string, args: string[]) => execFileSync(command, args, { encoding: 'utf8' }).trim());
      const guest = vi.fn(async() => 'empty');
      const pipe = vi.fn(async(sourceCommand: string, sourceArgs: string[], guestArgs: string[]) => {
        const bundle = execFileSync(sourceCommand, sourceArgs);
        expect(bundle.subarray(0, 16).toString()).toContain('git bundle');
        expect(guestArgs).toContain('worker-container');
        expect(guestArgs).toContain('/workspace/sulla-agents/job-0');
        expect(guestArgs.join(' ')).not.toContain('/mnt/worktrees');
      });
      const seeder = new ContainerWorkspaceSeeder(guest as any, pipe as any, capture as any);

      await expect(seeder.seed(source, 'worker-container', '/workspace/sulla-agents/job-0', { uid: 1000, gid: 1000 }))
        .resolves.toBe('seeded');
      expect(pipe).toHaveBeenCalledOnce();
      expect(guest).toHaveBeenCalledOnce();
    } finally { fixture.dispose() }
  });

  it('streams a clean checkout from the calling worker container without staging it on the VM', async() => {
    // risk: spawning a worker from a container-local checkout fails or spills the parent checkout onto shared storage
    const runGuest = vi.fn(async(args: string[]) => {
      if (args.includes('sulla-workspace-inspect')) return 'empty';
      if (args[0] === 'docker' && args[1] === 'exec' && args.includes('source-container') && args.includes('sulla-workspace-source')) return 'exists';
      if (args[0] === 'docker' && args[1] === 'exec' && args.includes('source-container') && args.includes('git')) {
        const gitArgs = args.slice(args.indexOf('git'));
        const operation = gitArgs.slice(gitArgs.indexOf('-C') + 2).join(' ');
        if (operation === 'rev-parse --show-toplevel') return '/workspace/source-repo';
        if (operation === 'rev-parse HEAD' || operation === 'rev-parse refs/heads/worker-branch') return 'abc123';
        if (operation === 'symbolic-ref --quiet --short HEAD') return 'worker-branch';
        if (operation === 'remote get-url origin') return 'https://github.example.test/team/repo.git';
        if (operation === 'status --porcelain=v1 --untracked-files=normal') return '';
        if (operation === 'rev-parse refs/remotes/origin/worker-branch') return 'abc123';
      }
      throw new Error(`Unexpected guest command: ${ args.join(' ') }`);
    });
    const pipe = vi.fn(async(_sourceCommand: string, sourceArgs: string[], guestArgs: string[]) => {
      expect(sourceArgs).toContain('source-container');
      expect(sourceArgs).toContain('bundle');
      expect(guestArgs).toContain('worker-container');
      expect(guestArgs).toContain('/workspace/target');
      expect(guestArgs.join(' ')).not.toContain('/mnt/worktrees');
    });
    const seeder = new ContainerWorkspaceSeeder(runGuest as any, pipe as any, vi.fn() as any);

    await expect(seeder.seed('/workspace/source-repo', 'worker-container', '/workspace/target',
      { uid: 1000, gid: 1000 }, 'source-container')).resolves.toBe('seeded');
    expect(pipe).toHaveBeenCalledOnce();
    expect(runGuest).toHaveBeenCalledWith(expect.arrayContaining(['docker', 'exec', 'source-container', 'git']));
  });

  it('rejects dirty sources rather than seeding an incomplete checkout', async() => {
    // risk: a retry silently loses uncommitted changes that were not included in the bundle
    const fixture = new WorkspaceSeedFixture();
    try {
      const source = fixture.createSourceRepository();
      writeFileSync(path.join(source, 'uncommitted'), 'not in Git history');
      const pipe = vi.fn();
      const seeder = new ContainerWorkspaceSeeder(async() => 'empty' as any, pipe as any, ((command: string, args: string[]) =>
        execFileSync(command, args, { encoding: 'utf8' }).trim()) as any);

      await expect(seeder.seed(source, 'worker-container', '/workspace', { uid: 1000, gid: 1000 }))
        .rejects.toThrow('must be clean');
      expect(pipe).not.toHaveBeenCalled();
    } finally { fixture.dispose() }
  });
});
