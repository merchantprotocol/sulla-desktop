// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story: The reaper decides "is this chat or job live" from the same signals epic B uses, never a copy of its own
// Asked: 2026-12-27 · Source: PR #4513 hold (epic B R0: a live chat's or job's container is never removed by any cleanup)
// Catches: a liveness source the guard ignores or reads with the wrong key (jti / thread), a throwing source that lets a
// removal through, and chat child-job activity drifting from AgentJobRepository.openChildrenForThread

import { describe, expect, it, vi } from 'vitest';

import { AgentContainerRuntimeRegistry, type AgentContainerRuntimeBinding } from '@pkg/agent/services/AgentContainerRuntimeRegistry';
import { LauncherCapabilityLiveSet } from '@pkg/agent/services/LauncherCapabilityLiveSet';
import { AgentContainerLifecyclePolicy } from '@pkg/main/agentContainerPrune/AgentContainerLifecyclePolicy';
import { AgentContainerOwnerLivenessGuard, type AgentContainerOwnerLivenessSources } from '@pkg/main/agentContainerPrune/AgentContainerOwnerLivenessGuard';
import { AgentContainerPruneEligibilityPolicy } from '@pkg/main/agentContainerPrune/AgentContainerPruneEligibilityPolicy';
import { DurableAgentContainerJobRegistry } from '@pkg/main/agentContainerPrune/AgentContainerPrunePersistence';
import type { AgentContainerInventoryItem } from '@pkg/main/agentContainerPrune/AgentContainerPruneTypes';
import { DesktopAgentOwnerLivenessSources } from '@pkg/main/agentContainerPrune/DesktopAgentOwnerLivenessSources';

const NOW = Date.parse('2026-12-27T12:00:00.000Z');
const HOUR = 3_600_000;

function container(labels: Record<string, string> = {}): AgentContainerInventoryItem {
  return {
    id:     'c1',
    name:   'sulla-agent-agent-job-1-0-1',
    labels: {
      'com.sulla.workload': 'agent', 'com.sulla.job-id': 'agent-job-1', 'com.sulla.task-index': '0',
      'com.sulla.thread-id': 'thread-1', 'com.sulla.capability-jti': 'jti-1', ...labels,
    },
    running:         false,
    status:          'exited',
    finishedAtMs:    NOW - 30 * HOUR,
    createdAtMs:     NOW - 31 * HOUR,
    startedAt:       null,
    finishedAt:      null,
    sizeRwBytes:     0,
    persistenceHash: 'a'.repeat(32),
  };
}

function sources(overrides: Partial<AgentContainerOwnerLivenessSources> = {}): AgentContainerOwnerLivenessSources {
  return {
    hasLiveLifecycle: vi.fn(() => false),
    runtimeBound:     vi.fn(() => false),
    isRecovering:     vi.fn(() => false),
    isExecutionOwned: vi.fn(async() => false),
    ...overrides,
  };
}

describe('AgentContainerOwnerLivenessGuard', () => {
  // risk: irreversible side effect — each epic B signal on its own keeps the container
  it.each([
    ['lifecycle-live', { hasLiveLifecycle: (jti: string) => jti === 'jti-1' }],
    ['runtime-bound', { runtimeBound: (owner: { threadId?: string }) => owner.threadId === 'thread-1' }],
    ['runtime-rehydrating', { runtimeBound: () => undefined }],
    ['recovering', { isRecovering: (thread: string) => thread === 'thread-1' }],
    ['execution-owned', { isExecutionOwned: async(thread: string) => thread === 'thread-1' }],
  ] as const)('reports %s as live', async(reason, override) => {
    const guard = new AgentContainerOwnerLivenessGuard(sources(override as Partial<AgentContainerOwnerLivenessSources>));

    expect(await guard.check(container())).toEqual({ live: true, reason });
  });

  // risk: disk full — nothing live means the durable policy decides (the guard is not a blanket keep)
  it('reports not live when no signal holds the container or its thread', async() => {
    expect(await new AgentContainerOwnerLivenessGuard(sources()).check(container())).toEqual({ live: false });
  });

  // risk: irreversible side effect — a throwing source fails closed
  it('reports live when any source throws', async() => {
    const guard = new AgentContainerOwnerLivenessGuard(sources({ isExecutionOwned: async() => { throw new Error('ws service not loaded') } }));

    expect(await guard.check(container())).toEqual({ live: true, reason: 'liveness-unreadable' });
  });

  // risk: irreversible side effect — a chat container without a thread label is still matched to its thread
  it('reads the thread of an unlabelled chat container from its chat-<thread> job id', async() => {
    const executing = vi.fn(async(thread: string) => thread === 'thread_42');
    const guard = new AgentContainerOwnerLivenessGuard(sources({ isExecutionOwned: executing }));

    const result = await guard.check(container({ 'com.sulla.job-id': 'chat-thread_42', 'com.sulla.thread-id': '' }));

    expect(result).toEqual({ live: true, reason: 'execution-owned' });
    expect(executing).toHaveBeenCalledWith('thread_42');
  });
});

describe('AgentContainerOwnerLivenessGuard without a thread label (H1)', () => {
  function binding(overrides: Partial<AgentContainerRuntimeBinding> = {}): AgentContainerRuntimeBinding {
    return { podId: 'pod-1', subject: 's', jobId: 'agent-job-1', deviceId: 'd', workspacePath: '/w', ...overrides };
  }

  /** The real runtime registry behind the real adapter; `rehydration` stays pending until resolved. */
  function realSources() {
    let finish!: (bindings: AgentContainerRuntimeBinding[]) => void;
    const registry = new AgentContainerRuntimeRegistry({ liveBindings: () => new Promise(resolve => { finish = resolve }) } as any);
    const adapter = new DesktopAgentOwnerLivenessSources(
      { hasLiveRun: () => false }, { isRecovering: () => false },
      (jobId, threadId) => registry.probe(jobId, threadId), async() => false,
    );
    return { registry, guard: new AgentContainerOwnerLivenessGuard(adapter), finish: (bindings: AgentContainerRuntimeBinding[] = []) => finish(bindings) };
  }

  // risk: irreversible side effect — an app start's rehydration window keeps a container whose thread label is empty
  it('keeps a job container with an empty thread label while the runtime registry rehydrates', async() => {
    const { registry, guard, finish } = realSources();
    const rehydrated = registry.rehydrate();

    expect(await guard.check(container({ 'com.sulla.thread-id': '' }))).toEqual({ live: true, reason: 'runtime-rehydrating' });
    finish();
    await rehydrated;
    expect(await guard.check(container({ 'com.sulla.thread-id': '' }))).toEqual({ live: false });
  });

  // risk: irreversible side effect — a legacy container with no thread label is bound by its job id
  it('keeps a legacy job container that a live runtime binding holds by job id', async() => {
    const { registry, guard, finish } = realSources();
    const rehydrated = registry.rehydrate();
    finish([binding({ jobId: 'agent-job-1', threadId: 'thread-from-legacy-config' })]);
    await rehydrated;
    const legacy = container();
    delete legacy.labels['com.sulla.thread-id'];

    expect(await guard.check(legacy)).toEqual({ live: true, reason: 'runtime-bound' });
    expect(await guard.check(container({ 'com.sulla.job-id': 'agent-job-other', 'com.sulla.thread-id': '' }))).toEqual({ live: false });
  });

  // risk: irreversible side effect — a container whose owner can't be named is never reported not-live
  it('keeps a container with neither a job id nor a thread id', async() => {
    const probe = vi.fn(() => false);
    const guard = new AgentContainerOwnerLivenessGuard(sources({ runtimeBound: probe }));

    expect(await guard.check(container({ 'com.sulla.job-id': ' ', 'com.sulla.thread-id': '' }))).toEqual({ live: true, reason: 'owner-unknown' });
    expect(probe).not.toHaveBeenCalled();
  });
});

describe('a chat container whose thread label disagrees with chat-<thread> (M2)', () => {
  const mislabelled = () => container({ 'com.sulla.job-id': 'chat-threadA', 'com.sulla.thread-id': 'threadB' });

  // risk: irreversible side effect — the job-id thread is checked even when the label names another thread
  it.each([
    ['recovering', { isRecovering: (thread: string) => thread === 'threadA' }],
    ['execution-owned', { isExecutionOwned: async(thread: string) => thread === 'threadA' }],
    ['runtime-bound', { runtimeBound: (owner: { threadId?: string }) => owner.threadId === 'threadA' }],
  ] as const)('keeps it when only the chat-<thread> thread is %s', async(reason, override) => {
    const guard = new AgentContainerOwnerLivenessGuard(sources(override as Partial<AgentContainerOwnerLivenessSources>));

    expect(await guard.check(mislabelled())).toEqual({ live: true, reason });
  });

  // risk: disk full — control: neither thread live, the guard is not a blanket keep
  it('reports not live when neither thread is live', async() => {
    expect(await new AgentContainerOwnerLivenessGuard(sources()).check(mislabelled())).toEqual({ live: false });
  });

  // risk: irreversible side effect — supersession never waives unknown chat state
  it.each(['timer', 'low-disk'] as const)('lifecycle policy keeps a superseded chat generation with unknown thread state in %s mode', (mode) => {
    const settings = { enabled: true, idleRetentionMs: 24 * HOUR, lowDiskTriggerFreeBytes: 1, lowDiskTargetFreeBytes: 2, terminalGraceMs: 6 * HOUR, recoveryGraceMs: 6 * HOUR, lowDiskGraceMs: HOUR };
    const policy = new AgentContainerLifecyclePolicy(settings);

    expect(policy.assess(mislabelled(), { status: 'unknown' }, NOW, mode, { supersededBy: 'newer' })).toMatchObject({ action: 'keep', reason: 'chat-thread-state-unknown' });
    // control: a superseded generation with readable state is still removable while its thread is active
    expect(policy.assess(mislabelled(), { status: 'chat-lifecycle', threadActive: true }, NOW, mode, { supersededBy: 'newer' })).toMatchObject({ action: 'remove', state: 'superseded' });
  });
});

describe('DesktopAgentOwnerLivenessSources reads the launcher capability set itself', () => {
  // risk: irreversible side effect — a lifecycle opened in LauncherCapabilityLiveSet is live to cleanup until released
  it('reports an open hold as live and a released one as not live', async() => {
    const store = { set: vi.fn(async() => 'OK'), del: vi.fn(async() => 1), scan: vi.fn(async() => ['0', []] as [string, string[]]) };
    const liveSet = new LauncherCapabilityLiveSet(store, { onReady: () => () => {} }, { warn: () => {} });
    const adapter = new DesktopAgentOwnerLivenessSources(liveSet, { isRecovering: () => false }, () => false, async() => false);
    const guard = new AgentContainerOwnerLivenessGuard(adapter);

    const hold = liveSet.open('jti-1', 'run-1');
    await hold.published;
    expect(await guard.check(container())).toEqual({ live: true, reason: 'lifecycle-live' });

    await hold.release();
    expect(await guard.check(container())).toEqual({ live: false });
  });
});

describe('policies keep owner-live evidence on every path', () => {
  const settings = { enabled: true, idleRetentionMs: 24 * HOUR, lowDiskTriggerFreeBytes: 1, lowDiskTargetFreeBytes: 2, terminalGraceMs: 6 * HOUR, recoveryGraceMs: 6 * HOUR, lowDiskGraceMs: HOUR };

  // risk: irreversible side effect — supersession, low disk and a chat container cannot override a live owner
  it.each(['timer', 'low-disk'] as const)('lifecycle policy keeps a live superseded chat container in %s mode', (mode) => {
    const chat = container({ 'com.sulla.job-id': 'chat-thread-1' });

    expect(new AgentContainerLifecyclePolicy(settings).assess(chat, { status: 'owner-live', reason: 'execution-owned' }, NOW, mode, { supersededBy: 'newer' }))
      .toMatchObject({ action: 'keep', reason: 'owner-live' });
  });

  // risk: irreversible side effect — the legacy timer/pressure policy also keeps a live job
  it.each(['timer', 'pressure'] as const)('legacy policy keeps a live job container on the %s path', (path) => {
    expect(new AgentContainerPruneEligibilityPolicy(24 * HOUR).assess(container(), { status: 'owner-live', reason: 'recovering' }, NOW, path))
      .toMatchObject({ eligible: false, reason: 'owner-live' });
  });
});

describe('DurableAgentContainerJobRegistry chat activity', () => {
  // risk: irreversible side effect — a chat's open child job count comes from the same query epic B uses
  it('reports a chat thread active exactly when openChildrenForThread counts an open child', async() => {
    const openChildrenForThread = vi.fn(async(thread: string) => (thread === 'busy' ? 2 : 0));
    const registry = new DurableAgentContainerJobRegistry({ job: vi.fn(), openChildrenForThread } as any);

    await expect(registry.hasActiveChildJob('busy')).resolves.toBe(true);
    await expect(registry.hasActiveChildJob('idle')).resolves.toBe(false);
    expect(openChildrenForThread).toHaveBeenCalledWith('busy');
  });

  // risk: irreversible side effect — an unreadable count throws so the pruner keeps the chat container
  it('throws when the open-child count cannot be read', async() => {
    await expect(new DurableAgentContainerJobRegistry({ job: vi.fn() } as any).hasActiveChildJob('t')).rejects.toThrow();
    const failing = new DurableAgentContainerJobRegistry({ job: vi.fn(), openChildrenForThread: async() => { throw new Error('pg down') } } as any);
    await expect(failing.hasActiveChildJob('t')).rejects.toThrow('pg down');
  });
});
