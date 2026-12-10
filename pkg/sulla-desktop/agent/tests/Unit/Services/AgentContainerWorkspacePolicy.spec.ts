// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { AgentContainerWorkspacePolicy } from '../../../services/AgentContainerWorkspacePolicy';
import { AgentContainerNameGenerator, AgentContainerWorkspaceRecovery } from '../../../services/AgentContainerWorkspaceRecovery';

describe('agent container workspace policy', () => {
  it.each(['chat-lifecycle', 'delegated-job-runner'] as const)('isolates %s specs in the container layer', kind => {
    // risk: a worker checkout or scratch write still consumes shared VM workspace storage
    const policy = new AgentContainerWorkspacePolicy();
    const base = kind === 'chat-lifecycle'
      ? {
        name: 'sulla-agent-chat-1-a1b2c3d4', image: 'agent-image', workingDir: '/workspace/sulla-agents/abc',
        binds: ['/run/secrets/sulla-agent:/run/secrets/sulla-agent:ro',
          '/mnt/worktrees:/mnt/worktrees:rw',
          '/mnt/data/sulla/runtime/conversations/thread/workspace:/workspace/sulla-agents/abc:rw',
          '/mnt/data/sulla/runtime/conversations/thread/home/claude:/home/sulla/.claude:rw'],
      }
      : {
        name: 'sulla-agent-job-1-a1b2c3d4', image: 'agent-image', workingDir: '/workspace',
        binds: ['/run/secrets/sulla-agent:/run/secrets/sulla-agent:rw',
          '/mnt/data/sulla/runtime/agents/job-1:/workspace:rw',
          '/mnt/data/sulla/runtime/memory-seed:/opt/sulla-memory-seed:ro'],
      };

    const spec = policy.apply(base as any);
    expect(spec.autoRemove).toBe(false);
    expect(spec.binds).not.toContain('/mnt/worktrees:/mnt/worktrees:rw');
    expect(spec.binds?.some(bind => /:(?:\/workspace(?:\/|:)|\/mnt\/data\/sulla\/runtime\/conversations\/[^:]+\/workspace(?:\/|:)|\/mnt\/data\/sulla\/runtime\/agents\/[^:]+:)/.test(bind))).toBe(false);
    expect(spec.binds).toContain('/mnt/data/sulla/runtime/git-cache:/opt/sulla/git-cache:ro');
    // Persistent provider homes remain bind-mounted, but caches never go there.
    if (kind === 'chat-lifecycle') expect(spec.binds).toContain('/mnt/data/sulla/runtime/conversations/thread/home/claude:/home/sulla/.claude:rw');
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
});
