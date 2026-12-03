// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import { AgentReadinessStatus } from '@pkg/shared/agentReadinessStatus';
import { issueCapabilityToken, verifyCapabilityToken } from '@pkg/runtime/capabilityToken';

import { acquireWhenReady } from '../../../services/ContainerLifecycleRecovery';
import { AgentContainerAdmissionBackoff, AgentContainerLaunchAdmission, AGENT_CONTAINER_INVENTORY_LABEL, MAX_LIVE_AGENT_CONTAINERS, MIN_FREE_AGENT_DISK_BYTES } from '../../../services/AgentContainerLaunchAdmission';
import { AgentContainerRuntimeRegistry, type AgentContainerRuntimeBinding } from '../../../services/AgentContainerRuntimeRegistry';

const container = (State: string, name = `agent-${ State }`) => ({ State, Names: name, ID: name });
const liveInventory = (count: number) => Array.from({ length: count }, (_, index) => container('running', `agent-${ index }`));
const disk = (freeBytes: number | null) => ({
  state: freeBytes === null ? 'unknown' as const : 'ok' as const,
  totalBytes: freeBytes === null ? null : 20 * 1024 ** 3,
  freeBytes,
  percentFree: freeBytes === null ? null : freeBytes / (20 * 1024 ** 3) * 100,
});

function admissionFor(rows: () => any[], freeBytes: number | null, registry = new AgentContainerRuntimeRegistry(), parent?: any) {
  const runtime = {
    list: vi.fn(async() => rows()),
    inspect: vi.fn(async() => parent),
  };
  const dataDisk = { read: vi.fn(async() => disk(freeBytes)) };
  return { admission: new AgentContainerLaunchAdmission(runtime, dataDisk, registry), runtime, dataDisk };
}

const parentBinding: AgentContainerRuntimeBinding = {
  podId: 'sulla-agent-parent-job-0', containerId: 'a'.repeat(64), generationId: 'parent-generation-1', subject: 'user-1', jobId: 'parent-job', taskIndex: 0,
  threadId: 'parent-thread', agentId: 'builder', deviceId: 'device-1', workspacePath: '/workspace',
};
const parentDetails = {
  Id: parentBinding.containerId, Name: `/${ parentBinding.podId }`, State: { Running: true, Paused: false, Restarting: false },
  Config: { Labels: {
    'com.sulla.workload': 'agent', 'com.sulla.job-id': parentBinding.jobId, 'com.sulla.task-index': '0',
    'com.sulla.capability-jti': parentBinding.generationId,
    'com.sulla.subject': parentBinding.subject, 'com.sulla.device-id': parentBinding.deviceId,
    'com.sulla.thread-id': parentBinding.threadId, 'com.sulla.agent-id': parentBinding.agentId,
  } },
};

async function signedParentContext(generationId = parentBinding.generationId!) {
  const key = Buffer.alloc(32, 17);
  const token = issueCapabilityToken({
    sub: parentBinding.subject, org_id: parentBinding.orgId, agent_id: parentBinding.agentId,
    pod_id: parentBinding.podId, thread_id: parentBinding.threadId, job_id: parentBinding.jobId,
    task_index: parentBinding.taskIndex, device_id: parentBinding.deviceId, container_generation_id: generationId,
    scopes: ['*'], expiresInSeconds: 60,
  }, key);
  return { ...await verifyCapabilityToken(token, key), request_id: 'controller-spawn-fixture' };
}

describe('stateless agent-container admission', () => {
  it('waits at the soft cap, retries from fresh inventory, and clears the same readiness status', async() => {
    // risk: cap pressure loses an accepted launch instead of leaving it queued without retained resources
    let rows = liveInventory(MAX_LIVE_AGENT_CONTAINERS);
    const { admission, runtime } = admissionFor(() => rows, MIN_FREE_AGENT_DISK_BYTES);
    const status: { content: string; state: string }[] = [];
    const backoff = { wait: vi.fn(async() => { rows = rows.slice(1) }) };

    const result = await AgentReadinessStatus.wait(
      (_signal, waiting) => acquireWhenReady(async() => { await admission.assertInitialAdmission(); return 'created' }, waiting, undefined,
        { admissionMode: 'admission-only', admissionBackoff: backoff as any }),
      undefined,
      async(content, state) => { status.push({ content, state: state.readinessState }) },
    );

    expect(result).toBe('created');
    expect(runtime.list).toHaveBeenCalledTimes(2);
    expect(runtime.list).toHaveBeenCalledWith(AGENT_CONTAINER_INVENTORY_LABEL, undefined, expect.any(Number));
    expect(backoff.wait).toHaveBeenCalledOnce();
    expect(status.map(item => item.state)).toEqual(['waiting', 'resumed']);
    expect(status[0].content).toContain('24 agent-container slots');
  });

  it('requires an explicit admission-only mode before retrying a capacity deferral', async() => {
    // risk: an acquisition path silently drops typed capacity deferrals instead of waiting for a fresh probe
    const { admission, runtime } = admissionFor(() => liveInventory(MAX_LIVE_AGENT_CONTAINERS), MIN_FREE_AGENT_DISK_BYTES);
    const backoff = { wait: vi.fn(async() => undefined) };

    await expect(acquireWhenReady(() => admission.assertInitialAdmission(), vi.fn(), undefined, { admissionBackoff: backoff as any }))
      .rejects.toMatchObject({ name: 'AgentContainerAdmissionDeferredError' });
    expect(runtime.list).toHaveBeenCalledOnce();
    expect(backoff.wait).not.toHaveBeenCalled();
  });

  it('keeps ordinary launch failures on the established 10s cadence and message in admission-only mode', async() => {
    // risk: enabling capacity retries drops the existing transient startup retry behavior
    vi.useFakeTimers();
    try {
      const launchError = Object.assign(new Error('Sulla is still loading its assistant'), {
        name: 'AgentLaunchError', retryable: true, detail: 'image is loading',
      });
      const acquire = vi.fn()
        .mockRejectedValueOnce(launchError)
        .mockResolvedValue('lifecycle');
      const waiting = vi.fn();
      const admissionWait = vi.fn(async(wait: () => Promise<void>) => wait());
      const pending = acquireWhenReady(acquire, waiting, undefined, { admissionMode: 'admission-only', admissionWait });

      await Promise.resolve();
      expect(acquire).toHaveBeenCalledOnce();
      expect(waiting).toHaveBeenCalledWith('Sulla is still loading its assistant - retrying…');
      await vi.advanceTimersByTimeAsync(9_999);
      expect(acquire).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);

      await expect(pending).resolves.toBe('lifecycle');
      expect(acquire).toHaveBeenCalledTimes(2);
      expect(admissionWait).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not start another ordinary launch attempt after abort during the legacy wait', async() => {
    // risk: an aborted conversation or delegated worker recreates a container after cancellation
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const acquire = vi.fn(() => Promise.reject(Object.assign(new Error('still starting'), {
        name: 'AgentLaunchError', retryable: true,
      })));
      const pending = acquireWhenReady(acquire, vi.fn(), controller.signal);

      await Promise.resolve();
      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(acquire).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not begin acquisition if the owning run was already aborted', async() => {
    // risk: a cancelled task starts container preparation before its lifecycle sees the abort
    const controller = new AbortController();
    controller.abort();
    const acquire = vi.fn();

    await expect(acquireWhenReady(acquire, vi.fn(), controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(acquire).not.toHaveBeenCalled();
  });

  it('allows only an exact current running parent to bypass count, never the disk floor', async() => {
    // risk: unauthenticated/stale lineage escapes the cap, or child exemptions bypass guest disk safety
    const registry = new AgentContainerRuntimeRegistry();
    const unregister = registry.register(parentBinding);
    const { admission, runtime } = admissionFor(() => liveInventory(24), MIN_FREE_AGENT_DISK_BYTES, registry, parentDetails);
    try {
      const context = await signedParentContext();
      await expect(admission.assertInitialAdmission(undefined, context)).resolves.toBeUndefined();
      expect(runtime.inspect).toHaveBeenCalledWith(parentBinding.containerId, undefined, expect.any(Number));

      const low = admissionFor(() => liveInventory(24), MIN_FREE_AGENT_DISK_BYTES - 1, registry, parentDetails).admission;
      await expect(low.assertInitialAdmission(undefined, context))
        .rejects.toMatchObject({ name: 'AgentContainerAdmissionDeferredError', reason: 'VM data disk has less than 3 GiB free' });
    } finally {
      unregister();
    }
  });

  it('rejects stale or partial controller provenance at the cap without rebinding the parent', async() => {
    // risk: a recycled pod name or unauthenticated/missing generation grants a cap exception
    const registry = new AgentContainerRuntimeRegistry();
    const unregister = registry.register(parentBinding);
    const { admission, runtime } = admissionFor(() => liveInventory(24), MIN_FREE_AGENT_DISK_BYTES, registry, parentDetails);
    try {
      await expect(admission.assertInitialAdmission(undefined, await signedParentContext('old-generation')))
        .rejects.toMatchObject({ name: 'AgentContainerAdmissionDeferredError', reason: expect.stringContaining('24 agent-container slots') });
      await expect(admission.assertInitialAdmission(undefined, { ...(await signedParentContext()), container_generation_id: undefined }))
        .rejects.toMatchObject({ name: 'AgentContainerAdmissionDeferredError', reason: expect.stringContaining('24 agent-container slots') });
      expect(runtime.inspect).not.toHaveBeenCalled();
    } finally { unregister() }
  });

  it('accepts only a rehydrated inventory parent carrying its exact Docker and capability generation', async() => {
    // risk: a restarted Desktop deadlocks a live parent or grants a recycled inventory name a child slot
    const inventoryBinding = { ...parentBinding, origin: 'inventory' as const };
    const registry = new AgentContainerRuntimeRegistry({ liveBindings: async() => [inventoryBinding] });
    await registry.rehydrate();
    const { admission, runtime } = admissionFor(() => liveInventory(24), MIN_FREE_AGENT_DISK_BYTES, registry, parentDetails);

    await expect(admission.assertInitialAdmission(undefined, await signedParentContext())).resolves.toBeUndefined();
    expect(runtime.inspect).toHaveBeenCalledWith(parentBinding.containerId, undefined, expect.any(Number));

    await expect(admission.assertInitialAdmission(undefined, await signedParentContext('stale-generation')))
      .rejects.toMatchObject({ name: 'AgentContainerAdmissionDeferredError', reason: expect.stringContaining('24 agent-container slots') });
    expect(runtime.inspect).toHaveBeenCalledOnce();
  });

  it('does not trust a same-name or replaced parent generation for the exemption', async() => {
    // risk: a recyclable container name or stale parent generation grants a free count slot
    const registry = new AgentContainerRuntimeRegistry();
    const unregister = registry.register(parentBinding);
    const sameNameRows = liveInventory(24);
    sameNameRows[0] = container('running', parentBinding.podId);
    const replaced = { ...parentDetails, Id: 'b'.repeat(64) };
    const { admission, runtime } = admissionFor(() => sameNameRows, MIN_FREE_AGENT_DISK_BYTES, registry, replaced);
    try {
      await expect(admission.assertInitialAdmission()).rejects.toMatchObject({
        name: 'AgentContainerAdmissionDeferredError', reason: expect.stringContaining('24 agent-container slots'),
      });
      expect(runtime.inspect).not.toHaveBeenCalled(); // no authenticated runtime scope

      await expect(registry.withRuntime(parentBinding, () => admission.assertInitialAdmission())).rejects.toMatchObject({
        name: 'AgentContainerAdmissionDeferredError', reason: expect.stringContaining('24 agent-container slots'),
      });
    } finally {
      unregister();
    }
  });

  it('revalidates parent ownership after the Docker inspection completes', async() => {
    // risk: a replaced parent generation keeps a count exemption after an in-flight inspection
    const registry = new AgentContainerRuntimeRegistry();
    const unregister = registry.register(parentBinding);
    let unregisterReplacement: (() => void) | undefined;
    const runtime = {
      list: vi.fn(async() => liveInventory(24)),
      inspect: vi.fn(async() => {
        unregisterReplacement = registry.register({ ...parentBinding, containerId: 'b'.repeat(64) });
        return parentDetails;
      }),
    };
    const dataDisk = { read: vi.fn(async() => disk(MIN_FREE_AGENT_DISK_BYTES)) };
    const admission = new AgentContainerLaunchAdmission(runtime, dataDisk, registry);

    try {
      await expect(admission.assertInitialAdmission(undefined, await signedParentContext())).rejects.toMatchObject({
        name: 'AgentContainerAdmissionDeferredError', reason: expect.stringContaining('24 agent-container slots'),
      });
    } finally {
      unregisterReplacement?.();
      unregister();
    }
  });

  it('counts created, restarting, paused and unknown labeled rows but excludes dead and exited ones', async() => {
    // risk: counting historical rows blocks launches, or ignoring an in-flight row silently overshoots the cap
    const belowCap = [...liveInventory(20), container('created'), container('restarting'), container('paused'), container('exited'), container('dead')];
    const { admission } = admissionFor(() => belowCap, MIN_FREE_AGENT_DISK_BYTES);
    await expect(admission.assertInitialAdmission()).resolves.toBeUndefined();

    belowCap.push(container('unknown'));
    await expect(admission.assertInitialAdmission()).rejects.toMatchObject({
      name: 'AgentContainerAdmissionDeferredError', reason: expect.stringContaining('24 agent-container slots'),
    });
  });

  it('uses a fresh disk-only check before create and fails closed on low or unknown headroom', async() => {
    // risk: low disk between setup and docker create consumes guest space, or an unknown df sample fails open
    const low = admissionFor(() => [], MIN_FREE_AGENT_DISK_BYTES - 1);
    await expect(low.admission.assertDiskBeforeCreate()).rejects.toMatchObject({ name: 'AgentContainerAdmissionDeferredError' });
    expect(low.runtime.list).not.toHaveBeenCalled();

    const unknown = admissionFor(() => [], null);
    await expect(unknown.admission.assertDiskBeforeCreate()).rejects.toMatchObject({
      name: 'AgentContainerAdmissionDeferredError', reason: 'VM data-disk free space is unavailable',
    });
    expect(unknown.runtime.list).not.toHaveBeenCalled();
  });

  it('aborts a capacity wait without another probe and makes the retry backoff abortable', async() => {
    // risk: stopped launches continue probing or remain queued after their owning run is cancelled
    const controller = new AbortController();
    const { admission, runtime } = admissionFor(() => liveInventory(24), MIN_FREE_AGENT_DISK_BYTES);
    const backoff = { wait: vi.fn(async() => { controller.abort(); throw Object.assign(new Error('cancelled'), { name: 'AbortError' }) }) };
    await expect(acquireWhenReady(() => admission.assertInitialAdmission(), vi.fn(), controller.signal,
      { admissionMode: 'admission-only', admissionBackoff: backoff as any }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(runtime.list).toHaveBeenCalledOnce();

    const second = new AbortController();
    const pending = new AgentContainerAdmissionBackoff(() => 0).wait(0, second.signal);
    second.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('does not inspect inventory or guest disk for a launch aborted before admission', async() => {
    // risk: cancelled work issues fresh guest probes or starts resource preparation after cancellation
    const controller = new AbortController();
    controller.abort();
    const { admission, runtime, dataDisk } = admissionFor(() => liveInventory(0), MIN_FREE_AGENT_DISK_BYTES);

    await expect(admission.assertInitialAdmission(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(runtime.list).not.toHaveBeenCalled();
    expect(dataDisk.read).not.toHaveBeenCalled();
  });
});
