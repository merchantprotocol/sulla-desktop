// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { ContainerWorkspaceSeeder } from '../../../services/GuestRuntimeTransport';

const identity = { uid: 1000, gid: 1000 };
const head = 'a'.repeat(40);
const caller = { podId: 'calling-agent-container', workspacePath: '/workspace/parent', origin: 'desktop' as const };

class WorkspaceSeedRuntimeFixture {
  readonly events: string[] = [];
  readonly createdTemporaryDirectories: string[] = [];
  readonly removedTemporaryDirectories: string[] = [];
  readonly guest = vi.fn(async(args: string[]) => {
    if (args.includes('sulla-workspace-resolve')) {
      const [resolved, workspace, temporary] = this.resolution;
      return [resolved, workspace, temporary].join('\n');
    }
    if (args.includes('sulla-workspace-temp')) {
      const script = args[args.indexOf('-c') + 1];
      const kind = script.includes('directory-') ? 'directory' : 'seed';
      const directory = '/tmp/sulla-agent-workspace-' + kind + '-job-one-12345678';
      this.createdTemporaryDirectories.push(directory);
      return directory;
    }
    if (args.includes('sulla-workspace-stage')) {
      this.events.push('bundle-stage');
      if (this.failAt === 'sulla-workspace-stage') throw new Error('bundle copy failed');
      return '';
    }
    if (args.includes('sulla-workspace-directory-stage')) {
      this.events.push('directory-stage');
      if (this.failAt === 'sulla-workspace-directory-stage') throw new Error('directory copy failed');
      return '';
    }
    if (args[0] === 'rm') {
      this.events.push('temp-remove');
      this.removedTemporaryDirectories.push(args[args.length - 1]);
      return '';
    }
    if (args.includes('sulla-workspace-preserved-directory')) {
      this.events.push('preserved-directory');
      return '';
    }
    if (args.includes('sulla-workspace-directory')) {
      this.events.push('directory-owner');
      return '';
    }
    if (args.includes('sulla-workspace-inspect')) {
      this.events.push('workspace-inspect');
      return 'empty';
    }
    if (args.includes('sulla-origin-tracking-ref')) return head;
    if (args[0] === 'docker' && args[1] === 'inspect' && args.includes('{{json .Mounts}}')) {
      if (this.mountInventoryUnavailable) throw new Error('no such container');
      return JSON.stringify(this.callerMounts);
    }
    if (args[0] === 'docker' && args[1] === 'cp') {
      this.events.push('bundle-copy');
      return '';
    }
    if (args.includes('sulla-workspace-seed')) {
      this.events.push('seed-install');
      return 'seeded';
    }
    if (args[0] === 'docker' && args.includes('git')) {
      const gitIndex = args.indexOf('git');
      const operation = args.slice(args.indexOf('-C', gitIndex) + 2).join(' ');
      if (operation === 'rev-parse --show-toplevel') return this.resolution[0];
      if (operation === 'rev-parse --path-format=absolute --git-common-dir') return this.resolution[0] + '/.git';
      if (operation === 'check-ref-format refs/heads/worker-branch') return '';
      if (operation === 'rev-parse HEAD' || operation === 'rev-parse refs/heads/worker-branch') return head;
      if (operation === 'symbolic-ref --quiet --short HEAD') return 'worker-branch';
      if (operation === 'remote get-url origin') return 'https://github.example.test/team/repo.git';
      if (operation === 'status --porcelain=v1 --untracked-files=normal') return this.dirty ? ' M marker' : '';
    }
    throw new Error('Unexpected guest command: ' + args.join(' '));
  });

  resolution: [string, string, string] = ['/workspace/parent/repo', '/workspace/parent', '/tmp'];
  failAt?: 'sulla-workspace-stage' | 'sulla-workspace-directory-stage';
  /** Effective caller mounts; empty means the checkout lives in the caller's own writable layer. */
  callerMounts: Array<{ Type: string; Source?: string; Destination: string; RW: boolean }> = [
    { Type: 'bind', Source: '/mnt/sulla', Destination: '/mnt/sulla', RW: true },
  ];
  mountInventoryUnavailable = false;
  dirty = false;
}

describe('ContainerWorkspaceSeeder', () => {
  it('accepts a clean checkout outside the legacy root only from the calling agent and stages it before start', async() => {
    // risk: a delegated worker cannot safely seed from its parent container-local checkout
    const fixture = new WorkspaceSeedRuntimeFixture();
    const start = vi.fn(async() => { fixture.events.push('start'); });
    const seeder = new ContainerWorkspaceSeeder(fixture.guest as any, vi.fn() as any, vi.fn() as any);

    await seeder.startWithSeed('worker-container', '/workspace/job-0', identity, start,
      '/workspace/parent/repo', caller, 'job/one');

    const bundleStage = fixture.guest.mock.calls.find(([args]) => args.includes('sulla-workspace-stage'))?.[0];
    expect(bundleStage).toBeDefined();
    expect(bundleStage).toContain('calling-agent-container');
    // The bundle is an explicit import of one temporary seed ref, never a clone of a host path.
    expect(bundleStage?.join(' ')).toContain('bundle create - "$seed_ref"');
    expect(bundleStage?.join(' ')).not.toContain('git clone');
    const bundleCopy = fixture.guest.mock.calls.find(([args]) => args[0] === 'docker' && args[1] === 'cp')?.[0];
    expect(bundleCopy?.[3]).toMatch(/^worker-container:\/tmp\/sulla-agent-workspace-/);
    expect(fixture.events.indexOf('bundle-stage')).toBeLessThan(fixture.events.indexOf('start'));
    // The worker only receives the bundle after its post-start mount verification.
    expect(fixture.events.indexOf('bundle-copy')).toBeGreaterThan(fixture.events.indexOf('start'));
    const install = fixture.guest.mock.calls.find(([args]) => args.includes('sulla-workspace-seed'))?.[0];
    expect(install?.join(' ')).toContain('fetch --quiet --no-tags "$bundle" "$seed_ref:$seed_ref"');
    expect(install?.join(' ')).not.toContain('git clone');
    expect(fixture.events.indexOf('directory-stage')).toBeLessThan(fixture.events.indexOf('start'));
    expect(fixture.events.indexOf('seed-install')).toBeGreaterThan(fixture.events.indexOf('start'));
    expect([...fixture.removedTemporaryDirectories].sort()).toEqual([...fixture.createdTemporaryDirectories].sort());
    expect(fixture.removedTemporaryDirectories).toHaveLength(2);
    expect(start).toHaveBeenCalledOnce();
  });

  it('rejects a dirty caller checkout before creating staging directories', async() => {
    // risk: uncommitted source changes are silently omitted from the child checkout
    const fixture = new WorkspaceSeedRuntimeFixture();
    fixture.dirty = true;
    const start = vi.fn(async() => {});
    const seeder = new ContainerWorkspaceSeeder(fixture.guest as any, vi.fn() as any, vi.fn() as any);

    await expect(seeder.startWithSeed('worker-container', '/workspace/job-0', identity, start,
      '/workspace/parent/repo', caller, 'job/one')).rejects.toThrow('must be clean');

    expect(start).not.toHaveBeenCalled();
    expect(fixture.createdTemporaryDirectories).toEqual([]);
    expect(fixture.removedTemporaryDirectories).toEqual([]);
    expect(fixture.events).not.toContain('bundle-stage');
  });

  it('rejects a path owned by another agent and never resolves it in that other container', async() => {
    // risk: a caller can ask to copy a different agent's private checkout
    const fixture = new WorkspaceSeedRuntimeFixture();
    fixture.resolution = ['/workspace/another-agent/repo', '/workspace/parent', '/tmp'];
    const start = vi.fn(async() => {});
    const seeder = new ContainerWorkspaceSeeder(fixture.guest as any, vi.fn() as any, vi.fn() as any);

    await expect(seeder.startWithSeed('worker-container', '/workspace/job-0', identity, start,
      '/workspace/another-agent/repo', caller, 'job/one'))
      .rejects.toThrow('inside the caller working directory or /tmp');

    expect(start).not.toHaveBeenCalled();
    expect(fixture.guest.mock.calls.every(([args]) => !args.includes('another-agent-container'))).toBe(true);
    expect(fixture.guest.mock.calls.some(([args]) => args.includes('calling-agent-container'))).toBe(true);
    expect(fixture.createdTemporaryDirectories).toEqual([]);
    expect(fixture.removedTemporaryDirectories).toEqual([]);
    expect(fixture.events).not.toContain('bundle-stage');
    expect(fixture.events).not.toContain('directory-stage');
  });

  it('rejects traversal and symlink resolutions that escape both authorized roots', async() => {
    // risk: path traversal or a symlink can turn a workspace seed into an arbitrary filesystem read
    const fixture = new WorkspaceSeedRuntimeFixture();
    const seeder = new ContainerWorkspaceSeeder(fixture.guest as any, vi.fn() as any, vi.fn() as any);
    const start = vi.fn(async() => {});

    await expect(seeder.startWithSeed('worker-container', '/workspace/job-0', identity, start,
      '/workspace/parent/../../mnt/sulla', caller, 'job/one'))
      .rejects.toThrow('normalized absolute container path');
    expect(start).not.toHaveBeenCalled();

    fixture.resolution = ['/mnt/sulla/secrets', '/workspace/parent', '/tmp'];
    await expect(seeder.startWithSeed('worker-container', '/workspace/job-0', identity, start,
      '/workspace/parent/repo-link', caller, 'job/one'))
      .rejects.toThrow('inside the caller working directory or /tmp');
    expect(start).not.toHaveBeenCalled();
    expect(fixture.createdTemporaryDirectories).toEqual([]);
    expect(fixture.removedTemporaryDirectories).toEqual([]);
    expect(fixture.events).not.toContain('bundle-stage');
    expect(fixture.events).not.toContain('directory-stage');
  });

  it('removes the job-scoped VM staging directory when the bundle copy fails midway', async() => {
    // risk: a partial docker cp leaves a large temporary Git bundle on the shared VM disk
    const fixture = new WorkspaceSeedRuntimeFixture();
    fixture.failAt = 'sulla-workspace-stage';
    const start = vi.fn(async() => {});
    const seeder = new ContainerWorkspaceSeeder(fixture.guest as any, vi.fn() as any, vi.fn() as any);

    await expect(seeder.startWithSeed('worker-container', '/workspace/job-0', identity, start,
      '/workspace/parent/repo', caller, 'job/one')).rejects.toThrow('bundle copy failed');

    expect([...fixture.removedTemporaryDirectories].sort()).toEqual([...fixture.createdTemporaryDirectories].sort());
    expect(fixture.removedTemporaryDirectories).toHaveLength(1);
    expect(start).not.toHaveBeenCalled();
  });

  it('removes both temporary directories when workspace directory copying fails', async() => {
    // risk: a failed pre-start copy leaves temporary files on the VM instead of the worker's writable layer
    const fixture = new WorkspaceSeedRuntimeFixture();
    fixture.failAt = 'sulla-workspace-directory-stage';
    const start = vi.fn(async() => {});
    const seeder = new ContainerWorkspaceSeeder(fixture.guest as any, vi.fn() as any, vi.fn() as any);

    await expect(seeder.startWithSeed('worker-container', '/workspace/job-0', identity, start,
      '/workspace/parent/repo', caller, 'job/one')).rejects.toThrow('directory copy failed');

    expect([...fixture.removedTemporaryDirectories].sort()).toEqual([...fixture.createdTemporaryDirectories].sort());
    expect(fixture.removedTemporaryDirectories).toHaveLength(2);
    expect(start).not.toHaveBeenCalled();
  });

  it('rejects arbitrary VM paths while preserving the legacy /mnt/worktrees source boundary', async() => {
    // risk: an arbitrary VM path such as conversations or secrets becomes an authorized seed
    const fixture = new WorkspaceSeedRuntimeFixture();
    const start = vi.fn(async() => {});
    const seeder = new ContainerWorkspaceSeeder(fixture.guest as any, vi.fn() as any, vi.fn() as any);

    fixture.resolution = ['/mnt/data/sulla/runtime/conversations/private/workspace', '/workspace/parent', '/tmp'];
    await expect(seeder.startWithSeed('worker-container', '/workspace/job-0', identity, start,
      '/mnt/data/sulla/runtime/conversations/private/workspace', caller, 'job/one'))
      .rejects.toThrow('inside the caller working directory or /tmp');
    await expect(seeder.startWithSeed('worker-container', '/workspace/job-0', identity, start,
      '/mnt/worktrees/../mnt/sulla/secrets', undefined, 'job/one'))
      .rejects.toThrow();
    expect(start).not.toHaveBeenCalled();
    expect(fixture.createdTemporaryDirectories).toEqual([]);
    expect(fixture.removedTemporaryDirectories).toEqual([]);
    expect(fixture.events).not.toContain('bundle-stage');
    expect(fixture.events).not.toContain('directory-stage');
  });
  it('refuses a caller checkout backed by a host or VM bind instead of the caller container', async() => {
    // risk: data isolation — a VM-backed /workspace bind in the caller would smuggle host storage into the child
    const fixture = new WorkspaceSeedRuntimeFixture();
    fixture.callerMounts.push({ Type: 'bind', Source: '/mnt/worktrees/repo', Destination: '/workspace/parent', RW: true });
    const start = vi.fn(async() => {});
    const seeder = new ContainerWorkspaceSeeder(fixture.guest as any, vi.fn() as any, vi.fn() as any);

    await expect(seeder.startWithSeed('worker-container', '/workspace/job-0', identity, start,
      '/workspace/parent/repo', caller, 'job/one')).rejects.toThrow('not container-local');

    expect(start).not.toHaveBeenCalled();
    expect(fixture.events).not.toContain('bundle-stage');
    expect(fixture.createdTemporaryDirectories).toEqual([]);
  });

  it('refuses a caller checkout whose Git store sits on a nested volume', async() => {
    // risk: data isolation — a nested mount under the checkout means the Git objects are foreign storage
    const fixture = new WorkspaceSeedRuntimeFixture();
    fixture.callerMounts.push({ Type: 'volume', Source: '/var/lib/docker/volumes/x/_data', Destination: '/workspace/parent/repo/.git', RW: true });
    const start = vi.fn(async() => {});
    const seeder = new ContainerWorkspaceSeeder(fixture.guest as any, vi.fn() as any, vi.fn() as any);

    await expect(seeder.startWithSeed('worker-container', '/workspace/job-0', identity, start,
      '/workspace/parent/repo', caller, 'job/one')).rejects.toThrow('not container-local');
    expect(start).not.toHaveBeenCalled();
    expect(fixture.events).not.toContain('bundle-stage');
  });

  it('fails closed when the caller mount inventory is unavailable', async() => {
    // risk: data isolation — unknown provenance must never be treated as container-local
    const fixture = new WorkspaceSeedRuntimeFixture();
    fixture.mountInventoryUnavailable = true;
    const start = vi.fn(async() => {});
    const seeder = new ContainerWorkspaceSeeder(fixture.guest as any, vi.fn() as any, vi.fn() as any);

    await expect(seeder.startWithSeed('worker-container', '/workspace/job-0', identity, start,
      '/workspace/parent/repo', caller, 'job/one')).rejects.toThrow('mount inventory is unavailable');
    expect(start).not.toHaveBeenCalled();
  });

  it('seeds from a checkout in the caller /tmp tmpfs, proving provenance against /tmp', async() => {
    // risk: a clean scratch checkout in the caller's private /tmp is wrongly refused (or checked against the wrong root)
    const fixture = new WorkspaceSeedRuntimeFixture();
    fixture.resolution = ['/tmp/scratch/repo', '/workspace/parent', '/tmp'];
    fixture.callerMounts.push({ Type: 'tmpfs', Destination: '/tmp', RW: true });
    const start = vi.fn(async() => { fixture.events.push('start'); });
    const seeder = new ContainerWorkspaceSeeder(fixture.guest as any, vi.fn() as any, vi.fn() as any);

    await seeder.startWithSeed('worker-container', '/workspace/job-0', identity, start,
      '/tmp/scratch/repo', caller, 'job/one');

    expect(fixture.events).toContain('seed-install');
    expect(start).toHaveBeenCalledOnce();
  });

  it('ensures the resolved workspace alias exists inside a retained container without re-seeding', async() => {
    const fixture = new WorkspaceSeedRuntimeFixture();
    const start = vi.fn(async() => { fixture.events.push('start') });
    const seeder = new ContainerWorkspaceSeeder(fixture.guest as any, vi.fn() as any, vi.fn() as any);

    await seeder.startWithSeed(
      'retained-container',
      '/workspace/sulla-agents/ac4cb9c88f5330770887c7f3',
      identity,
      start,
      undefined,
      undefined,
      'chat-thread',
      true,
      '/mnt/data/sulla/runtime/conversations/8b2a1ad04234cfc252d29d8a682bb725/workspace',
    );

    expect(fixture.events).toEqual(['start', 'preserved-directory']);
    const callArgs = fixture.guest.mock.calls[0]?.[0] as string[];
    expect(callArgs).toContain('/workspace/sulla-agents/ac4cb9c88f5330770887c7f3');
    expect(callArgs).toContain('/mnt/data/sulla/runtime/conversations/8b2a1ad04234cfc252d29d8a682bb725/workspace');
  });
});
