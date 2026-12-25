// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { AgentContainerMountCompatibilityError, AgentContainerWorkspacePolicy } from '../../../services/AgentContainerWorkspacePolicy';
import { AgentContainerNameGenerator, AgentContainerWorkspaceRecovery } from '../../../services/AgentContainerWorkspaceRecovery';

describe('agent container workspace policy', () => {
  it('ensures the shared Git-cache directory before either launcher creates a worker', async() => {
    // risk: docker create fails on a fresh VM because the read-only bind source does not exist yet
    const events: string[] = [];
    const ensureDirectory = vi.fn((parent: string, name: string) => {
      events.push('ensure:' + parent + '/' + name);
      return Promise.resolve(parent + '/' + name);
    });
    const policy = new AgentContainerWorkspacePolicy(ensureDirectory as any);

    await policy.createAfterGitCacheReady(() => {
      events.push('docker-create');
      return Promise.resolve('container-id');
    });

    expect(ensureDirectory).toHaveBeenCalledExactlyOnceWith('/mnt/data/sulla/runtime', 'git-cache');
    expect(events).toEqual(['ensure:/mnt/data/sulla/runtime/git-cache', 'docker-create']);
  });

  const seedDigest = 'a'.repeat(64);
  const providerHomes = {
    '/home/sulla/.claude': 'rw,uid=1000,gid=1000,mode=0700',
    '/home/sulla/.codex':  'rw,uid=1000,gid=1000,mode=0700',
    '/home/sulla/.gemini': 'rw,uid=1000,gid=1000,mode=0700',
  };
  const launcherBinds = (name: string) => [
    `/dev/shm/sulla-agent-secrets/${ name }:/run/secrets/sulla-agent:ro`,
    '/mnt/data/sulla/runtime/provider-transport/container-a1b2c3d4e5:/run/sulla-provider-files:ro',
    `/mnt/data/sulla/runtime/memory-seed/memory-seed-${ seedDigest }:/opt/sulla-memory-seed:ro`,
    '/mnt/sulla:/mnt/sulla:rslave',
  ];

  it.each(['chat-lifecycle', 'delegated-job-runner'] as const)('isolates %s specs in the container layer', kind => {
    // risk: a worker checkout or scratch write still consumes shared VM workspace storage
    const policy = new AgentContainerWorkspacePolicy();
    const name = kind === 'chat-lifecycle' ? 'sulla-agent-chat-1-a1b2c3d4' : 'sulla-agent-job-1-a1b2c3d4';
    const base = {
      name,
      image:      'agent-image',
      workingDir: kind === 'chat-lifecycle' ? '/workspace/sulla-agents/abc' : '/workspace',
      binds:      launcherBinds(name),
      tmpfs:      providerHomes,
    };

    const spec = policy.apply(base as any);
    expect(spec.autoRemove).toBe(false);
    expect(spec.workingDir).toBe(base.workingDir);
    expect(spec.binds).toEqual([...launcherBinds(name), '/mnt/data/sulla/runtime/git-cache:/opt/sulla/git-cache:ro']);
    // Nothing writable from the VM except the Files anchor; the workspace stays in the container layer.
    expect(policy.describeEffectiveBinds(spec.binds!).filter(mount => mount.access === 'read-write').map(mount => mount.sourceClass))
      .toEqual(['files-anchor']);
  });

  it.each([
    ['an Antigravity CLI mount under /root', '/root/.local/share/sulla/antigravity/bin:/opt/sulla-provider-clis/antigravity:ro', 'antigravity-cli', 'read-only'],
    ['a pinned versioned Antigravity CLI mount', '/mnt/data/sulla/provider-clis/antigravity/1.6.2:/opt/sulla-provider-clis/antigravity:ro', 'provider-cli', 'read-only'],
    ['an invalid versioned Antigravity CLI mount', '/mnt/data/sulla/provider-clis/antigravity/latest:/opt/sulla-provider-clis/antigravity:ro', 'custom-bind', 'read-only'],
    ['a shared VM worktree root', '/mnt/worktrees:/mnt/worktrees:rw', 'custom-bind', 'read-write'],
    ['a custom read-only tool mount', '/opt/custom/tool:/opt/custom/tool:ro', 'custom-bind', 'read-only'],
    ['a two-part bind without explicit mode', '/opt/custom/data:/data', 'custom-bind', 'read-write'],
  ])('allows %s without refusing the launch', (_label, bind, expectedClass, expectedAccess) => {
    const policy = new AgentContainerWorkspacePolicy();
    const base = { name: 'sulla-agent-job-1-a1b2c3d4', image: 'agent-image', binds: [...launcherBinds('sulla-agent-job-1-a1b2c3d4'), bind], tmpfs: providerHomes };

    const spec = policy.apply(base as any);
    const descriptors = policy.describeEffectiveBinds(spec.binds!);
    const target = bind.split(':')[1];
    expect(descriptors.find(mount => mount.target === target)).toMatchObject({
      sourceClass: expectedClass,
      access:      expectedAccess,
    });
  });

  it('validates effective container mounts for /root Antigravity CLI and custom binds', () => {
    const policy = new AgentContainerWorkspacePolicy();
    const binds = [
      ...launcherBinds('sulla-agent-job-1-a1b2c3d4'),
      '/root/.local/share/sulla/antigravity/bin:/opt/sulla-provider-clis/antigravity:ro',
      '/opt/custom/tool:/opt/custom/tool:rw',
      '/mnt/data/sulla/runtime/git-cache:/opt/sulla/git-cache:ro',
    ];
    const details = {
      Id:         'a'.repeat(64),
      HostConfig: { Binds: binds, Tmpfs: providerHomes },
      Mounts:     binds.map(bind => {
        const [source, destination, mode] = bind.split(':');
        return mode === 'rslave'
          ? { Type: 'bind', Source: source, Destination: destination, Mode: 'rslave', RW: true, Propagation: 'rslave' }
          : { Type: 'bind', Source: source, Destination: destination, Mode: mode, RW: mode !== 'ro', Propagation: 'rprivate' };
      }),
    };

    expect(() => policy.assertContainerMounts(details)).not.toThrow();
  });

  it('allows a pinned versioned Antigravity CLI mount on the subconscious-writer profile', () => {
    const policy = new AgentContainerWorkspacePolicy();
    const binds = [
      '/dev/shm/sulla-agent-secrets/abc:/run/secrets/sulla-agent:ro',
      '/mnt/data/sulla/provider-clis/antigravity/1.6.2:/opt/sulla-provider-clis/antigravity:ro',
    ];
    const spec = policy.apply({ name: 'sulla-agent-domain-memory-writer-0', image: 'agent-image', binds, tmpfs: providerHomes } as any, { profile: 'subconscious-writer' });
    expect(policy.describeEffectiveBinds(spec.binds!).find(mount => mount.target === '/opt/sulla-provider-clis/antigravity')).toMatchObject({
      sourceClass: 'provider-cli',
      access:      'read-only',
    });
  });

  it('refuses duplicate explicit mount targets', () => {
    const policy = new AgentContainerWorkspacePolicy();
    const base = {
      name:  'sulla-agent-job-1-a1b2c3d4',
      image: 'agent-image',
      binds: [...launcherBinds('sulla-agent-job-1-a1b2c3d4'), '/run/secrets/sulla-agent:/run/secrets/sulla-agent:ro'],
      tmpfs: providerHomes,
    };

    expect(() => policy.apply(base as any)).toThrow(AgentContainerMountCompatibilityError);
  });

  it('refuses a launch whose provider homes are not container-local tmpfs', () => {
    // risk: provider session state lands on persistent VM storage and outlives the container
    const policy = new AgentContainerWorkspacePolicy();
    const { '/home/sulla/.codex': _codex, ...partial } = providerHomes;

    expect(() => policy.apply({ name: 'n', image: 'i', binds: launcherBinds('n'), tmpfs: partial } as any))
      .toThrow(/\/home\/sulla\/\.codex/);
  });

  it('keeps provider homes isolated and routes Yarn to the container-local cache wrapper', () => {
    // risk: shared writable Yarn cache poisoning and cache growth in persistent provider homes
    const env = new AgentContainerWorkspacePolicy().runtimeEnvironment();
    expect(env).toMatchObject({
      HOME:               '/home/sulla',
      TMPDIR:             '/tmp',
      TMP:                '/tmp',
      TEMP:               '/tmp',
      XDG_CACHE_HOME:     '/tmp/.cache',
      npm_config_cache:   '/tmp/.npm',
      PIP_CACHE_DIR:      '/tmp/.cache/pip',
      YARN_CACHE_FOLDER:  '/tmp/.cache/yarn',
      CODEX_HOME:         '/home/sulla/.codex',
      CLAUDE_CONFIG_DIR:  '/home/sulla/.claude',
      CLAUDE_CODE_TMPDIR: '/tmp',
    });
    for (const value of Object.values(env)) {
      if (value.startsWith('/tmp')) expect(value).not.toContain('/home/sulla/.claude');
      if (value.startsWith('/tmp')) expect(value).not.toContain('/home/sulla/.codex');
    }
    expect(env.YARN_CACHE_FOLDER).toBe('/tmp/.cache/yarn');
  });
});

describe('agent container generation and recovery', () => {
  it('gives retries unique generation names instead of replacing a retained layer', () => {
    // risk: a retry overwrites a non-terminal job's only checkout
    const generations = ['a'.repeat(32), 'b'.repeat(32)];
    const generator = new AgentContainerNameGenerator(() => generations.shift()!);
    const first = generator.next('job/one', 0);
    const next = generator.next('job/one', 0);
    expect(first).toMatch(/^sulla-agent-job-one-0-/);
    expect(next).toMatch(/^sulla-agent-job-one-0-/);
    expect(next).not.toBe(first);
  });

  const retainedLabels = {
    'com.sulla.workload':       'agent',
    'com.sulla.launch-kind':    'delegated',
    'com.sulla.workspace-mode': 'container-local-v1',
    'com.sulla.job-id':         'job',
    'com.sulla.task-index':     '0',
    'com.sulla.thread-id':      'thread',
    'com.sulla.subject':        'subject',
    'com.sulla.device-id':      'device',
    'com.sulla.agent-id':       'agent',
    'com.sulla.org-id':         '',
    'com.sulla.capability-jti': 'lease-id',
  };
  const retainedIdentity = { jobId: 'job', taskIndex: 0, threadId: 'thread', subject: 'subject', deviceId: 'device', launchKind: 'delegated' as const, agentId: 'agent' };
  const tmpfs = {
    '/home/sulla/.claude': 'rw,uid=1000,gid=1000,mode=0700',
    '/home/sulla/.codex':  'rw,uid=1000,gid=1000,mode=0700',
    '/home/sulla/.gemini': 'rw,uid=1000,gid=1000,mode=0700',
  };
  /** Docker inspect shape for a container the current launcher created (explicit binds mirrored in Mounts). */
  const inspected = (id: string, name: string, binds: string[]) => ({
    Id:         id,
    Name:       `/${ name }`,
    Created:    '2026-12-10T00:00:00Z',
    State:      { Running: false, Status: 'exited', Restarting: false },
    Config:     { Labels: retainedLabels, WorkingDir: '/workspace' },
    HostConfig: { Binds: binds, Tmpfs: tmpfs },
    Mounts:     binds.map(bind => {
      const [source, destination, mode] = bind.split(':');
      return mode === 'rslave'
        ? { Type: 'bind', Source: source, Destination: destination, Mode: 'rslave', RW: true, Propagation: 'rslave' }
        : { Type: 'bind', Source: source, Destination: destination, Mode: mode, RW: mode !== 'ro', Propagation: 'rprivate' };
    }),
  });
  const currentBinds = (name: string) => [
    `/dev/shm/sulla-agent-secrets/${ name }:/run/secrets/sulla-agent:ro`,
    `/mnt/data/sulla/runtime/memory-seed/memory-seed-${ 'b'.repeat(64) }:/opt/sulla-memory-seed:ro`,
    '/mnt/sulla:/mnt/sulla:rslave',
    '/mnt/data/sulla/runtime/git-cache:/opt/sulla/git-cache:ro',
  ];

  it('restarts the exact stopped container selected for the same task identity', async() => {
    // risk: a parked task silently resumes in an empty layer instead of its retained checkout
    const id = 'c'.repeat(64);
    const name = 'sulla-agent-job-0-generation';
    const runtime = {
      list:    () => Promise.resolve([{ ID: id }]),
      inspect: () => Promise.resolve(inspected(id, name, currentBinds(name))),
      start:   vi.fn(() => Promise.resolve()),
    } as any;
    const recovery = new AgentContainerWorkspaceRecovery(runtime);
    const retained = await recovery.find(retainedIdentity);

    expect(retained).toMatchObject({ id, name, capabilityJti: 'lease-id' });
    await recovery.start(retained!);
    expect(runtime.start).toHaveBeenCalledExactlyOnceWith(id);
  });

  // Contract change (PR #3912 review M1): a legacy newest retained container used to make find() throw, so every
  // wake of a job parked by the previous build failed until the 24 h prune. It now means "no retained workspace".
  it('starts fresh with the recovery notice when the newest retained container is from the previous build, never starting it', async() => {
    // risk: availability — a parked job never wakes again; and resuming it would keep writing provider homes to shared VM storage
    const id = 'd'.repeat(64);
    const name = 'sulla-agent-job-0-legacy';
    const legacy = inspected(id, name, [...currentBinds(name), '/mnt/data/sulla/conversations/key/home/claude:/home/sulla/.claude:rw']);
    const runtime = {
      list:    () => Promise.resolve([{ ID: id }]),
      inspect: () => Promise.resolve(legacy),
      start:   vi.fn(async() => {}),
      remove:  vi.fn(async() => {}),
      stop:    vi.fn(async() => {}),
    } as any;
    const log = { warn: vi.fn() };
    const recovery = new AgentContainerWorkspaceRecovery(runtime, undefined, undefined, log);
    const messages = [{ role: 'user', content: 'Continue the task.' }];
    const notice = 'The previous container-local checkout is unavailable. Continue from your GitHub branch; do not assume the old working tree is available.';

    await expect(recovery.findForResume(retainedIdentity, messages, notice)).resolves.toBeUndefined();

    expect(messages[0].content).toContain(notice);
    expect(log.warn).toHaveBeenCalledOnce();
    expect(log.warn.mock.calls[0][0]).toContain(name);
    expect(runtime.start).not.toHaveBeenCalled();
    expect(runtime.stop).not.toHaveBeenCalled();
    expect(runtime.remove).not.toHaveBeenCalled();
  });

  it('treats a previous-build container without the container-local label as no retained workspace', async() => {
    // risk: availability — an unlabeled pre-upgrade container must not block resume of its job
    const id = 'e'.repeat(64);
    const name = 'sulla-agent-job-0-unlabeled';
    const details = inspected(id, name, currentBinds(name));
    const { 'com.sulla.workspace-mode': _mode, ...oldLabels } = retainedLabels;
    const runtime = {
      list:    () => Promise.resolve([{ ID: id }]),
      inspect: () => Promise.resolve({ ...details, Config: { ...details.Config, Labels: oldLabels } }),
      start:   vi.fn(async() => {}),
    } as any;
    const recovery = new AgentContainerWorkspaceRecovery(runtime, undefined, undefined, { warn: vi.fn() });

    await expect(recovery.find(retainedIdentity)).resolves.toBeUndefined();
    expect(runtime.start).not.toHaveBeenCalled();
  });

  it('still resumes a supported retained container that is newer than a legacy one', async() => {
    // risk: data loss — a legacy leftover must not hide the task's newer, verified checkout
    const legacyId = 'f'.repeat(64);
    const currentId = 'a'.repeat(64);
    const legacy = { ...inspected(legacyId, 'sulla-agent-job-0-old', [...currentBinds('old'), '/mnt/worktrees:/mnt/worktrees:rw']), Created: '2026-12-09T00:00:00Z' };
    const current = { ...inspected(currentId, 'sulla-agent-job-0-new', currentBinds('sulla-agent-job-0-new')), Created: '2026-12-11T00:00:00Z' };
    const runtime = {
      list:    () => Promise.resolve([{ ID: legacyId }, { ID: currentId }]),
      inspect: (listed: string) => Promise.resolve(listed === legacyId ? legacy : current),
    } as any;
    const recovery = new AgentContainerWorkspaceRecovery(runtime, undefined, undefined, { warn: vi.fn() });

    await expect(recovery.find(retainedIdentity)).resolves.toMatchObject({ id: currentId, name: 'sulla-agent-job-0-new' });
  });

  it('starts fresh after pruning and tells the resumed task to use its GitHub branch', async() => {
    // risk: a resumed task silently assumes a pruned writable layer still exists
    const runtime = { list: vi.fn(() => Promise.resolve([])), start: vi.fn(async() => {}) } as any;
    const recovery = new AgentContainerWorkspaceRecovery(runtime);
    const messages = [{ role: 'user', content: 'Continue the task.' }];
    const notice = 'The previous container-local checkout is unavailable. Continue from your GitHub branch; do not assume the old working tree is available.';
    const identity = {
      jobId:      'job',
      taskIndex:  0,
      threadId:   'thread',
      subject:    'subject',
      deviceId:   'device',
      launchKind: 'delegated' as const,
      agentId:    'agent',
    };

    await expect(recovery.findForResume(identity, messages, notice)).resolves.toBeUndefined();

    expect(runtime.list).toHaveBeenCalledOnce();
    expect(runtime.start).not.toHaveBeenCalled();
    expect(messages[0].content).toContain(notice);
  });
});
