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
    const ensureDirectory = vi.fn(async(parent: string, name: string) => {
      events.push('ensure:' + parent + '/' + name);
      return parent + '/' + name;
    });
    const policy = new AgentContainerWorkspacePolicy(ensureDirectory as any);

    await policy.createAfterGitCacheReady(async() => {
      events.push('docker-create');
      return 'container-id';
    });

    expect(ensureDirectory).toHaveBeenCalledExactlyOnceWith('/mnt/data/sulla/runtime', 'git-cache');
    expect(events).toEqual(['ensure:/mnt/data/sulla/runtime/git-cache', 'docker-create']);
  });

  // Story: Jonathon can launch either worker path with Files as the only app-provided writable host bind so agent work cannot spill into VM storage
  // Asked: 2026-12-14 · Source: hourly storage sweep brief / PR #3912
  // Catches: a launcher accepting a writable workspace, provider-home, secret, seed, CLI, CA, or Git-cache host bind
  it.each(['chat-lifecycle', 'delegated-job-runner'] as const)('permits only the Files propagation anchor as a writable host bind for %s', kind => {
    const policy = new AgentContainerWorkspacePolicy();
    const tmpfs = {
      '/tmp': 'rw,nosuid,nodev,noexec,mode=1777',
      '/dev/shm': 'rw,nosuid,nodev,noexec,mode=1777',
      '/home/sulla/.claude': 'rw,nosuid,nodev,noexec,mode=0700',
      '/home/sulla/.codex': 'rw,nosuid,nodev,noexec,mode=0700',
      '/home/sulla/.gemini': 'rw,nosuid,nodev,noexec,mode=0700',
    };
    const spec = policy.apply({
      name: 'synthetic-' + kind,
      image: 'synthetic-agent-image',
      binds: ['/mnt/sulla:/mnt/sulla:rslave'],
      tmpfs,
    } as any);

    const mounts = policy.describeEffectiveBinds(spec.binds ?? []);
    expect(mounts.filter(mount => mount.access === 'read-write')).toEqual([
      expect.objectContaining({ sourceClass: 'files-anchor', target: '/mnt/sulla', mode: 'rslave' }),
    ]);
    expect(mounts).toContainEqual(expect.objectContaining({ sourceClass: 'git-cache', access: 'read-only' }));
    expect(spec.autoRemove).toBe(false);
  });

  // Story: Jonathon's workers fail closed before creation or resume when a requested or retained mount is outside the supported storage boundary
  // Asked: 2026-12-14 · Source: hourly storage sweep brief / PR #3912
  // Catches: a legacy VM workspace or other writable host path reaching a worker container
  it.each([
    '/mnt/worktrees:/mnt/worktrees:rw',
    '/mnt/data/sulla/runtime/agents/job-1:/workspace:rw',
    '/mnt/data/sulla/runtime/conversations/thread/home/claude:/home/sulla/.claude:rw',
    '/synthetic/unknown:/synthetic/unknown:ro',
  ])('refuses unsupported explicit mount %s', bind => {
    const policy = new AgentContainerWorkspacePolicy();
    expect(() => policy.describeEffectiveBinds([bind])).toThrow(AgentContainerMountCompatibilityError);
  });

  // Story: Jonathon's workers do not start a retained container whose effective mounts cannot be proved safe
  // Asked: 2026-12-14 · Source: hourly storage sweep brief / PR #3912
  // Catches: missing inspection data or a retained legacy workspace being treated as compatible
  it.each([
    {},
    { HostConfig: { Binds: ['/mnt/worktrees:/mnt/worktrees:rw'], Tmpfs: {} }, Mounts: [] },
  ])('rejects an unavailable or unsupported retained mount inventory before start', inventory => {
    const policy = new AgentContainerWorkspacePolicy();
    expect(() => policy.assertContainerMounts(inventory)).toThrow(AgentContainerMountCompatibilityError);
  });

  it('keeps provider session homes while routing temp and package caches into the writable layer', () => {
    // risk: caches fill persistent conversation homes and survive container pruning
    const env = new AgentContainerWorkspacePolicy().runtimeEnvironment();
    expect(env).toMatchObject({
      HOME: '/home/sulla', TMPDIR: '/tmp', TMP: '/tmp', TEMP: '/tmp', XDG_CACHE_HOME: '/tmp/.cache',
      npm_config_cache: '/tmp/.npm', PIP_CACHE_DIR: '/tmp/.cache/pip', YARN_CACHE_FOLDER: '/tmp/.cache/yarn',
      CODEX_HOME: '/home/sulla/.codex', CLAUDE_CONFIG_DIR: '/home/sulla/.claude', CLAUDE_CODE_TMPDIR: '/tmp',
    });
    for (const value of Object.values(env)) {
      if (value.startsWith('/tmp')) expect(value).not.toContain('/home/sulla/.claude');
      if (value.startsWith('/tmp')) expect(value).not.toContain('/home/sulla/.codex');
    }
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

  it('restarts the exact stopped container selected for the same task identity', async() => {
    // risk: a parked task silently resumes in an empty layer instead of its retained checkout
    const id = 'container-id';
    const name = 'sulla-agent-job-0-generation';
    const labels = {
      'com.sulla.workload': 'agent', 'com.sulla.launch-kind': 'delegated', 'com.sulla.workspace-mode': 'container-local-v1',
      'com.sulla.job-id': 'job', 'com.sulla.task-index': '0', 'com.sulla.thread-id': 'thread',
      'com.sulla.subject': 'subject', 'com.sulla.device-id': 'device', 'com.sulla.agent-id': 'agent',
      'com.sulla.org-id': '', 'com.sulla.capability-jti': 'lease-id',
    };
    const runtime = {
      list: async() => [{ ID: id }],
      inspect: async() => ({ Id: id, Name: `/${ name }`, Created: '2026-12-10T00:00:00Z',
        State: { Running: false, Status: 'exited', Restarting: false }, Config: { Labels: labels, WorkingDir: '/workspace' }, Mounts: [] }),
      start: vi.fn(async() => {}),
    } as any;
    const recovery = new AgentContainerWorkspaceRecovery(runtime);
    const retained = await recovery.find({ jobId: 'job', taskIndex: 0, threadId: 'thread', subject: 'subject', deviceId: 'device', launchKind: 'delegated', agentId: 'agent' });

    expect(retained).toMatchObject({ id, name, capabilityJti: 'lease-id' });
    await recovery.start(retained!);
    expect(runtime.start).toHaveBeenCalledExactlyOnceWith(id);
  });

  it('starts fresh after pruning and tells the resumed task to use its GitHub branch', async() => {
    // risk: a resumed task silently assumes a pruned writable layer still exists
    const runtime = { list: vi.fn(async() => []), start: vi.fn(async() => {}) } as any;
    const recovery = new AgentContainerWorkspaceRecovery(runtime);
    const messages = [{ role: 'user', content: 'Continue the task.' }];
    const notice = 'The previous container-local checkout is unavailable. Continue from your GitHub branch; do not assume the old working tree is available.';
    const identity = {
      jobId: 'job', taskIndex: 0, threadId: 'thread', subject: 'subject', deviceId: 'device',
      launchKind: 'delegated' as const, agentId: 'agent',
    };

    await expect(recovery.findForResume(identity, messages, notice)).resolves.toBeUndefined();

    expect(runtime.list).toHaveBeenCalledOnce();
    expect(runtime.start).not.toHaveBeenCalled();
    expect(messages[0].content).toContain(notice);
  });
});

