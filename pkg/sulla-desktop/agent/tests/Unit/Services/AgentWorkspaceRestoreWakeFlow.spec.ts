// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { AgentContainerAlreadyRunningError } from '@pkg/agent/services/AgentContainerWorkspaceRecovery';
import { InProcessWorkspaceRemovalGate, WorkspaceRemovalGateHold } from '@pkg/agent/services/AgentWorkspaceRestorePorts';
import { AgentWorkspaceRestoreWakeFlow, ContainerStopReasonPolicy } from '@pkg/agent/services/AgentWorkspaceRestoreWakeFlow';

// The real error class lives beside the provider-workspace resolver, whose import chain loads guest assets; only the resolver is stubbed.
vi.mock('@pkg/agent/services/AgentProviderWorkspace', () => ({ AgentProviderWorkspaceResolver: class {} }));

const HASH = '0123456789abcdef0123456789abcdef';

class Deferred {
  resolve!: () => void;
  readonly promise = new Promise<void>(resolve => { this.resolve = resolve });
}

describe('C3 break-it: wake exactly while the container is being saved/removed', () => {
  it('waits for the in-flight removal to finish before inventorying or restoring', async() => {
    // risk: irreversible side effects — a wake must never resume or restore a half-removed workspace.
    const gate = new InProcessWorkspaceRemovalGate();
    const events: string[] = [];
    const removalMayFinish = new Deferred();
    const removal = gate.runExclusive(HASH, async() => {
      events.push('removal:start');
      await removalMayFinish.promise;
      events.push('removal:docker-rm-done');
    });
    const flow = new AgentWorkspaceRestoreWakeFlow(gate, { warn: vi.fn() }, async() => undefined);

    const wake = (async() => {
      const hold = await flow.holdRemovalGate(HASH);
      events.push(`wake:inventory contended=${ hold.contended }`);
      await flow.findRetained(async() => undefined, hold.contended);
      events.push('wake:restore');
      await hold.release();
    })();
    await Promise.resolve();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(events).toEqual(['removal:start']);

    removalMayFinish.resolve();
    await Promise.all([removal, wake]);

    expect(events).toEqual(['removal:start', 'removal:docker-rm-done', 'wake:inventory contended=true', 'wake:restore']);
    expect(gate.isHeld(HASH)).toBe(false);
  });

  it('keeps a later removal out until the wake has restored and released', async() => {
    const gate = new InProcessWorkspaceRemovalGate();
    const hold = await WorkspaceRemovalGateHold.acquire(gate, HASH);
    let removed = false;
    const removal = gate.runExclusive(HASH, async() => { removed = true });

    await new Promise(resolve => setTimeout(resolve, 10));
    expect(removed).toBe(false);
    expect(gate.isHeld(HASH)).toBe(true);

    await hold.release();
    await removal;
    expect(removed).toBe(true);
  });

  it('works with a gate shaped like Story B\'s (runExclusive with a holder default)', async() => {
    const calls: string[] = [];
    const gate = {
      isHeld: () => false,
      runExclusive: async<T>(hash: string, work: () => Promise<T>, holder = 'launch') => { calls.push(`${ hash }:${ holder }`); return work() },
    };
    const hold = await WorkspaceRemovalGateHold.acquire(gate, HASH);
    await hold.release();
    expect(calls).toEqual([`${ HASH }:launch`]);
  });

  it('retries "already running" only while a removal held the gate, then resumes', async() => {
    const sleep = vi.fn(async() => undefined);
    const flow = new AgentWorkspaceRestoreWakeFlow(new InProcessWorkspaceRemovalGate(), { warn: vi.fn() }, sleep);
    const find = vi.fn()
      .mockRejectedValueOnce(new AgentContainerAlreadyRunningError('sulla-agent-job-1-0-abc'))
      .mockResolvedValueOnce({ name: 'retained' });

    await expect(flow.findRetained(find, true)).resolves.toEqual({ name: 'retained' });
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('still rejects a real double resume when no removal was in flight', async() => {
    // risk: data accuracy — two live runtimes on one workspace would corrupt it.
    const flow = new AgentWorkspaceRestoreWakeFlow(new InProcessWorkspaceRemovalGate(), { warn: vi.fn() }, async() => undefined);
    const find = vi.fn().mockRejectedValue(new AgentContainerAlreadyRunningError('sulla-agent-job-1-0-abc'));

    await expect(flow.findRetained(find, false)).rejects.toBeInstanceOf(AgentContainerAlreadyRunningError);
    expect(find).toHaveBeenCalledTimes(1);
  });

  it('gives up after bounded retries when the container never stops', async() => {
    const flow = new AgentWorkspaceRestoreWakeFlow(new InProcessWorkspaceRemovalGate(), { warn: vi.fn() }, async() => undefined);
    const find = vi.fn().mockRejectedValue(new AgentContainerAlreadyRunningError('sulla-agent-job-1-0-abc'));

    await expect(flow.findRetained(find, true)).rejects.toBeInstanceOf(AgentContainerAlreadyRunningError);
    expect(find).toHaveBeenCalledTimes(AgentWorkspaceRestoreWakeFlow.ALREADY_RUNNING_RETRIES + 1);
  });
});

describe('C3 container before-stop hook (Story A cleanup runs before the container stops)', () => {
  it('calls the hook with the classified reason and never fails close when it throws', async() => {
    const warn = vi.fn();
    const flow = new AgentWorkspaceRestoreWakeFlow(new InProcessWorkspaceRemovalGate(), { warn }, async() => undefined);
    const hook = { beforeStop: vi.fn().mockRejectedValue(new Error('docker exec failed')) };
    const reason = new ContainerStopReasonPolicy().classify('delegated-task-parked');

    await expect(flow.beforeStop(hook, { containerName: 'c1', persistenceHash: HASH, reason })).resolves.toBeUndefined();

    expect(hook.beforeStop).toHaveBeenCalledWith({ containerName: 'c1', persistenceHash: HASH, reason: 'park' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('before-stop hook failed (park): docker exec failed'));
  });

  it.each([
    ['delegated-task-parked', 'park'],
    ['delegated-job-completed', 'close'],
    ['delegated-job-finished', 'close'],
    ['new-conversation', 'close'],
    ['conversation-idle-timeout', 'idle'],
    ['container-disappeared', 'stop'],
    ['service-dispose', 'dispose'],
    ['lifecycle-abort', 'abort'],
    // The launcher's default reason: only its abort listener and the aborted-before-start path use it.
    ['lifecycle-close', 'abort'],
    ['app-shutdown', 'shutdown'],
    ['before-quit', 'shutdown'],
  ])('classifies the launcher close reason %s as %s', (reason, kind) => {
    expect(new ContainerStopReasonPolicy().classify(reason)).toBe(kind);
  });

  it.each(['delegated-task-parked', 'delegated-job-completed', 'delegated-job-finished', 'new-conversation'])(
    'runs the before-stop hook for a park or normal finished close (%s)', async(raw) => {
      // risk: a parked/finished task keeps gigabytes of deps (C2/C4)
      const flow = new AgentWorkspaceRestoreWakeFlow(new InProcessWorkspaceRemovalGate(), { warn: vi.fn() }, async() => undefined);
      const hook = { beforeStop: vi.fn().mockResolvedValue(undefined) };

      await flow.beforeStop(hook, { containerName: 'c1', persistenceHash: HASH, reason: new ContainerStopReasonPolicy().classify(raw) });

      expect(hook.beforeStop).toHaveBeenCalledTimes(1);
    });

  it.each(['lifecycle-close', 'lifecycle-abort', 'service-dispose', 'app-shutdown', 'container-disappeared', 'conversation-idle-timeout'])(
    'skips the before-stop hook on abort, dispose, shutdown, quit and other non-finish closes (%s)', async(raw) => {
      // risk: a user stop or app quit waits up to 45 s per container for a reclaim nobody asked for
      const flow = new AgentWorkspaceRestoreWakeFlow(new InProcessWorkspaceRemovalGate(), { warn: vi.fn() }, async() => undefined);
      const hook = { beforeStop: vi.fn(() => new Promise<void>(() => {})) };

      await expect(flow.beforeStop(hook, { containerName: 'c1', persistenceHash: HASH, reason: new ContainerStopReasonPolicy().classify(raw) })).resolves.toBeUndefined();

      expect(hook.beforeStop).not.toHaveBeenCalled();
    });
});
