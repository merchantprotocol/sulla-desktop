// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ default: { app: { getVersion: () => 'test' } } }));
import type { ContainerRuntimeDriver } from '@pkg/runtime/containerRuntime';
import { AgentProviderWorkspaceResolver } from '../../../services/AgentProviderWorkspace';
import { GuestAgentContainerRuntimeSupervisor } from '../../../services/AgentContainerLauncher';
import { AgentContainerRuntimeRegistry } from '../../../services/AgentContainerRuntimeRegistry';
import { GUEST_AGENT_WORKSPACES_ROOT, GUEST_CONVERSATIONS_ROOT } from '../../../services/GuestRuntimeTransport';

const runtime = (inspect: ContainerRuntimeDriver['inspect']): ContainerRuntimeDriver => ({
  list: vi.fn(async() => [{ ID: 'pod-1', Names: 'pod-1' }]), inspect,
} as unknown as ContainerRuntimeDriver);

const legacyWorkspace = `${ GUEST_AGENT_WORKSPACES_ROOT }/inventory-workspace`;
const legacyMounts = [{ Type: 'bind', Source: legacyWorkspace, Destination: legacyWorkspace, RW: true }];

describe('GuestAgentContainerRuntimeSupervisor', () => {
  it('rehydrates current and upgrade-era labels through durable task identity', async() => {
    // risk: upgrade restart falsely marks a live container task lost
    const current = new GuestAgentContainerRuntimeSupervisor(runtime(async() => ({ Name: '/pod-1', State: { Running: true }, Mounts: legacyMounts, Config: { WorkingDir: legacyWorkspace, Labels: { 'com.sulla.job-id': 'job-1', 'com.sulla.task-index': '0', 'com.sulla.subject': 'subject-1', 'com.sulla.device-id': 'device-1' } } })));
    expect(await current.liveBindings()).toEqual([expect.objectContaining({ jobId: 'job-1', taskIndex: 0, subject: 'subject-1', deviceId: 'device-1' })]);
    const legacy = new GuestAgentContainerRuntimeSupervisor(runtime(async() => ({ Name: '/pod-1', State: { Status: 'running' }, Mounts: legacyMounts, Config: { WorkingDir: legacyWorkspace, Labels: { 'com.sulla.workload': 'agent', 'com.sulla.job-id': 'job-1', 'com.sulla.task-index': '0', 'com.sulla.agent-id': 'worker' } } })), {
      resolve: async(jobId, taskIndex) => jobId === 'job-1' && taskIndex === 0 ? { subject: 'legacy-subject', deviceId: 'legacy-device', threadId: 'thread-1' } : undefined,
    });
    expect(await legacy.liveBindings()).toEqual([expect.objectContaining({ jobId: 'job-1', taskIndex: 0, subject: 'legacy-subject', threadId: 'thread-1' })]);
  });

  it.each([undefined, '', '  ', '-1', '1.5', '0x10', '9007199254740992'])('keeps liveness but never invents an index for %s', async label => {
    const labels = { 'com.sulla.job-id': 'job-1', 'com.sulla.subject': 'owner', 'com.sulla.device-id': 'device',
      ...(label === undefined ? {} : { 'com.sulla.task-index': label }) };
    const supervisor = new GuestAgentContainerRuntimeSupervisor(runtime(async() => ({
      Name: '/pod-1', State: { Running: true }, Config: { WorkingDir: legacyWorkspace, Labels: labels },
      Mounts: legacyMounts,
    })));
    const [live] = await supervisor.liveBindings();
    expect(live.jobId).toBe('job-1');
    expect(live.taskIndex).toBeUndefined();
  });

  it('maps alias working directories back to Docker-inventoried private sources and rejects forged paths', async() => {
    // risk: workspace custody — cleanup and recovered bindings use the mount source, never the stable container alias.
    const backing = `${ GUEST_CONVERSATIONS_ROOT }/thread-1/workspace`;
    const resolver = new AgentProviderWorkspaceResolver();
    const alias = resolver.resolve('billing-helper', backing).providerWorkspacePath;
    const details = (source: string) => ({
      Name: '/pod-1', State: { Running: true },
      Config: { WorkingDir: alias, Labels: {
        'com.sulla.job-id': 'job-1', 'com.sulla.task-index': '0', 'com.sulla.subject': 'owner',
        'com.sulla.device-id': 'device', 'com.sulla.agent-id': 'billing-helper',
      } },
      Mounts: [{ Type: 'bind', Source: source, Destination: alias, RW: true }],
    });
    const recovered = new GuestAgentContainerRuntimeSupervisor(runtime(async() => details(backing)), undefined, 10_000, resolver);
    await expect(recovered.liveBindings()).resolves.toEqual([expect.objectContaining({ workspacePath: backing })]);

    // Config.WorkingDir remains alias-shaped, but a shared/untrusted mount is not accepted as its backing source.
    const forged = new GuestAgentContainerRuntimeSupervisor(runtime(async() => details('/workspace/shared')),
      undefined, 10_000, resolver);
    await expect(forged.liveBindings()).resolves.toEqual([]);
  });

  it('fails closed on inventory rejection and timeout', async() => {
    // risk: failed inventory is mistaken for an empty inventory and live work is lost
    await expect(new GuestAgentContainerRuntimeSupervisor(runtime(async() => { throw new Error('docker unavailable') })).liveBindings()).rejects.toThrow('docker unavailable');
    const hanging = new GuestAgentContainerRuntimeSupervisor(runtime(() => new Promise(() => undefined)), undefined, 5);
    await expect(hanging.liveBindings()).rejects.toThrow('timed out');
  });
});

describe('AgentContainerRuntimeRegistry restart ownership', () => {
  const binding = {
    podId: 'pod-1', subject: 'subject-1', jobId: 'job-1', taskIndex: 0,
    threadId: 'thread-1', deviceId: 'device-1', workspacePath: '/work',
  } as any;

  it('retains Docker inventory for cleanup without treating its dead Desktop bridge as live', async() => {
    // risk: a container survives a force-quit, suppresses restart recovery, and keeps running
    // without the MCP session, provider bridge, or capability-renewal owner that authorized it.
    const registry = new AgentContainerRuntimeRegistry({ liveBindings: async() => [{ ...binding, origin: 'inventory' }] });
    await registry.rehydrate();

    expect(registry.probe('job-1', 'thread-1')).toBe(true);
    expect(registry.probe('job-1', 'thread-1', 'desktop')).toBe(false);
    expect(registry.snapshot()).toMatchObject({ ready: true, bindings: [expect.objectContaining({ origin: 'inventory' })] });
  });

  it('becomes live only after the current Desktop process owns the runtime binding', async() => {
    const registry = new AgentContainerRuntimeRegistry({ liveBindings: async() => [{ ...binding, origin: 'inventory' }] });
    await registry.rehydrate();
    const unregister = registry.register(binding);

    expect(registry.probe('job-1', 'thread-1', 'desktop')).toBe(true);
    unregister();
    expect(registry.probe('job-1', 'thread-1', 'desktop')).toBe(false);
  });
});

describe('AgentShutdownController', () => {
  it('disposes rehydration and stops liveness on app quit', async() => {
    // risk: graceful quit leaves timers alive and permits post-quit inventory work
    const { AgentShutdownController } = await import('../../../services/AgentShutdownController');
    const dispose = vi.fn(); const stop = vi.fn(); let quit!: () => void;
    new AgentShutdownController({ dispose }, { stop }).register({ once: (_event, listener) => { quit = listener; } });
    quit();
    expect(dispose).toHaveBeenCalledOnce(); expect(stop).toHaveBeenCalledOnce();
  });
});

describe('RuntimeRehydrationCoordinator', () => {
  it('recovers readiness after a rejected inventory without losing live bindings', async() => {
    // risk: transient Docker failure permanently disables fleet reads or marks a live container lost
    const { RuntimeRehydrationCoordinator } = await import('../../../services/RuntimeRehydrationCoordinator');
    const retries: Array<() => void> = []; const inventory = vi.fn()
      .mockRejectedValueOnce(new Error('docker unavailable')).mockResolvedValueOnce(undefined);
    const reconcile = vi.fn(async() => undefined);
    const coordinator = new RuntimeRehydrationCoordinator(inventory, reconcile, { after: (_delay, action) => { retries.push(action); return { cancel: vi.fn() }; } }, 1, 2);
    coordinator.start(); await vi.waitFor(() => expect(retries).toHaveLength(1));
    await expect(coordinator.ready()).rejects.toThrow('runtime inventory pending/retrying: docker unavailable');
    retries.shift()?.(); await vi.waitFor(() => expect(coordinator.isReady()).toBe(true));
    await expect(coordinator.ready()).resolves.toBeUndefined(); expect(reconcile).toHaveBeenCalledTimes(1);
  });

  it('cancels a pending retry and never inventories again after disposal', async() => {
    // risk: graceful quit starts Docker work after the app has begun shutting down
    const { RuntimeRehydrationCoordinator } = await import('../../../services/RuntimeRehydrationCoordinator');
    const cancel = vi.fn(); const retries: Array<() => void> = [];
    const inventory = vi.fn().mockRejectedValue(new Error('docker unavailable'));
    const coordinator = new RuntimeRehydrationCoordinator(inventory, async() => undefined, {
      after: (_delay, action) => { retries.push(action); return { cancel }; },
    }, 1, 2);
    coordinator.start(); await vi.waitFor(() => expect(retries).toHaveLength(1));
    coordinator.dispose();
    expect(cancel).toHaveBeenCalledOnce();
    retries[0]();
    await Promise.resolve();
    expect(inventory).toHaveBeenCalledOnce();
  });

  it('does not schedule a retry when inventory rejects after disposal', async() => {
    // risk: a late Docker failure resurrects startup work during graceful quit
    const { RuntimeRehydrationCoordinator } = await import('../../../services/RuntimeRehydrationCoordinator');
    let rejectInventory!: (error: Error) => void;
    const inventory = vi.fn(() => new Promise<void>((_resolve, reject) => { rejectInventory = reject; }));
    const after = vi.fn(() => ({ cancel: vi.fn() }));
    const coordinator = new RuntimeRehydrationCoordinator(inventory, async() => undefined, { after }, 1, 2);
    const running = coordinator.retryNow(); coordinator.dispose(); rejectInventory(new Error('docker unavailable'));
    await running;
    expect(after).not.toHaveBeenCalled();
  });

  it('recovers readiness when a timed-out inventory succeeds on retry', async() => {
    // risk: a hung Docker inspect poisons readiness for the process lifetime
    const { RuntimeRehydrationCoordinator } = await import('../../../services/RuntimeRehydrationCoordinator');
    const retries: Array<() => void> = []; const inventory = vi.fn()
      .mockRejectedValueOnce(new Error('Agent container inventory timed out after 10ms')).mockResolvedValueOnce(undefined);
    const coordinator = new RuntimeRehydrationCoordinator(inventory, async() => undefined, { after: (_delay, action) => { retries.push(action); return { cancel: vi.fn() }; } }, 1, 2);
    coordinator.start(); await vi.waitFor(() => expect(retries).toHaveLength(1)); retries.shift()?.();
    await vi.waitFor(() => expect(coordinator.isReady()).toBe(true)); await expect(coordinator.ready()).resolves.toBeUndefined();
  });
});
