// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// C6 low-disk deps step: the prune pass reclaims dependencies through this
// adapter. Running containers must never be touched, reclaim runs under the
// shared per-hash gate (so a wake that restarts the container is not raced),
// and low disk overrides the C1 idle timer.

import { describe, expect, it } from 'vitest';

import type { AgentContainerWorkspaceInfo } from '@pkg/main/agentContainerLifecycle/AgentContainerWorkspaceLocator';
import type {
  DependencyReclaimer,
  DependencyReclaimOptions,
  DependencyReclaimResult,
  DependencyReclaimTarget,
} from '@pkg/main/agentContainerLifecycle/AgentDependencyReclaimTypes';
import { AgentWorkspaceRemovalGate } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceRemovalGate';
import { PruneDependencyReclaimerAdapter, type PruneReclaimWorkspaceLocator } from '@pkg/main/agentContainerLifecycle/PruneDependencyReclaimerAdapter';

const HASH = 'hash-agent-1';

class FakeLocator implements PruneReclaimWorkspaceLocator {
  readonly inspected: string[] = [];
  constructor(public info: AgentContainerWorkspaceInfo | undefined) {}

  async inspect(nameOrId: string): Promise<AgentContainerWorkspaceInfo | undefined> {
    this.inspected.push(nameOrId);
    return this.info;
  }

  targetFor(info: AgentContainerWorkspaceInfo): DependencyReclaimTarget | undefined {
    if (!info.upperDir) return undefined;
    if (info.running) return { kind: 'container', containerName: info.name, workspaceRoot: info.workingDir ?? '/workspace' };
    return { kind: 'directory', directory: `${ info.upperDir }/workspace`, label: info.name };
  }
}

class RecordingReclaimer implements DependencyReclaimer {
  readonly calls: { target: DependencyReclaimTarget; options?: DependencyReclaimOptions; gateHeld: boolean }[] = [];
  readonly yarnCalls: { target: DependencyReclaimTarget; gateHeld: boolean }[] = [];
  constructor(private readonly gate: AgentWorkspaceRemovalGate, private readonly result: DependencyReclaimResult) {}

  async reclaim(target: DependencyReclaimTarget, options?: DependencyReclaimOptions): Promise<DependencyReclaimResult> {
    this.calls.push({ target, options, gateHeld: this.gate.holder(HASH) === 'removal' });
    return this.result;
  }

  async reclaimYarnCache(target: DependencyReclaimTarget): Promise<DependencyReclaimResult> {
    this.yarnCalls.push({ target, gateHeld: this.gate.holder(HASH) === 'removal' });
    return this.result;
  }
}

function container(overrides: Partial<AgentContainerWorkspaceInfo> = {}): AgentContainerWorkspaceInfo {
  return {
    id:              'c0ffee',
    name:            'sulla-agent-job-1-0',
    running:         false,
    labels:          {},
    persistenceHash: HASH,
    workingDir:      '/workspace',
    upperDir:        '/var/lib/docker/overlay2/abc/diff',
    ...overrides,
  };
}

const target = { containerId: 'c0ffee', containerName: 'sulla-agent-job-1-0', persistenceHash: HASH };
const freed: DependencyReclaimResult = { bytesFreed: 3 * 1024 ** 3, removedPaths: ['/workspace/repo/node_modules', '/workspace/repo/dist'] };

function build(info: AgentContainerWorkspaceInfo | undefined, result: DependencyReclaimResult = freed) {
  const gate = new AgentWorkspaceRemovalGate();
  const locator = new FakeLocator(info);
  const reclaimer = new RecordingReclaimer(gate, result);

  return { gate, locator, reclaimer, adapter: new PruneDependencyReclaimerAdapter(locator, reclaimer, gate) };
}

describe('PruneDependencyReclaimerAdapter (C6 low-disk deps)', () => {
  // risk: irreversible side effect — a running agent's deps are never deleted under it.
  it('skips a container that is running on re-inspect and deletes nothing', async() => {
    const { adapter, reclaimer, locator } = build(container({ running: true }));

    const result = await adapter.reclaim(target);

    expect(result).toEqual({ bytesFreed: 0, removedPaths: [], skippedReason: 'running' });
    expect(reclaimer.calls).toHaveLength(0);
    expect(locator.inspected).toEqual(['c0ffee']);
  });

  // risk: business logic — a stopped container is reclaimed under the gate with no idle cutoff, bytes reported.
  it('reclaims a stopped container under the removal gate with no idle cutoff', async() => {
    const { adapter, reclaimer, gate } = build(container());

    const result = await adapter.reclaim(target);

    expect(result).toEqual({ bytesFreed: freed.bytesFreed, removedPaths: freed.removedPaths });
    expect(reclaimer.calls).toHaveLength(1);
    expect(reclaimer.calls[0].target).toEqual({ kind: 'directory', directory: '/var/lib/docker/overlay2/abc/diff/workspace', label: 'sulla-agent-job-1-0' });
    expect(reclaimer.calls[0].options?.idleCutoffMs).toBeUndefined();
    expect(reclaimer.calls[0].gateHeld).toBe(true);
    // The gate is released afterwards so a later wake can take it.
    expect(gate.isHeld(HASH)).toBe(false);
  });

  // risk: corrupting an install — the exact Yarn cache cleanup is gated and only targets a freshly inspected running container.
  it('reclaims Yarn cache inside a still-running container under the shared gate', async() => {
    const { adapter, reclaimer, locator, gate } = build(container({ running: true }));

    const result = await adapter.reclaimYarnCache(target);

    expect(result).toEqual({ bytesFreed: freed.bytesFreed, removedPaths: freed.removedPaths });
    expect(locator.inspected).toEqual(['c0ffee']);
    expect(reclaimer.yarnCalls).toEqual([{
      target: { kind: 'container', containerName: 'sulla-agent-job-1-0', workspaceRoot: '/workspace' },
      gateHeld: true,
    }]);
    expect(gate.isHeld(HASH)).toBe(false);
  });

  // risk: wake race — a container that stopped after inventory is not passed to docker exec.
  it('skips Yarn cache reclaim when a container is no longer running', async() => {
    const { adapter, reclaimer } = build(container());

    expect(await adapter.reclaimYarnCache(target)).toEqual({ bytesFreed: 0, removedPaths: [], skippedReason: 'not-running' });
    expect(reclaimer.yarnCalls).toHaveLength(0);
  });

  // risk: race — a wake/launch holding the hash means the deps step must not touch the workspace.
  it('skips without inspecting when the gate is held by a launch', async() => {
    const { adapter, reclaimer, locator, gate } = build(container());
    let release!: () => void;
    const launch = gate.runExclusive(HASH, () => new Promise<void>(resolve => { release = resolve }), 'launch');

    const result = await adapter.reclaim(target);

    expect(result).toEqual({ bytesFreed: 0, removedPaths: [], skippedReason: 'gate-held' });
    expect(reclaimer.calls).toHaveLength(0);
    expect(locator.inspected).toHaveLength(0);
    release();
    await launch;
  });

  // risk: data accuracy — a container removed between list and reclaim is a skip, not an error.
  it('skips a container that no longer exists', async() => {
    const { adapter, reclaimer } = build(undefined);

    expect(await adapter.reclaim(target)).toEqual({ bytesFreed: 0, removedPaths: [], skippedReason: 'container-disappeared' });
    expect(reclaimer.calls).toHaveLength(0);
  });

  // risk: business logic — a stopped container with no reclaimable workspace is skipped.
  it('skips a stopped container with no workspace target', async() => {
    const { adapter, reclaimer } = build(container({ upperDir: null }));

    expect(await adapter.reclaim(target)).toEqual({ bytesFreed: 0, removedPaths: [], skippedReason: 'no-workspace' });
    expect(reclaimer.calls).toHaveLength(0);
  });

  // risk: data accuracy — the reclaimer's own skip reason and partial bytes reach the prune log.
  it('passes through the reclaimer skip reason and bytes', async() => {
    const { adapter } = build(container(), { bytesFreed: 1024, removedPaths: ['/workspace/repo/.turbo'], skippedReason: 'error' });

    expect(await adapter.reclaim(target)).toEqual({ bytesFreed: 1024, removedPaths: ['/workspace/repo/.turbo'], skippedReason: 'error' });
  });

  // risk: race — containers without a persistence hash still serialize, keyed by container id.
  it('gates by container id when there is no persistence hash', async() => {
    const { adapter, reclaimer, gate } = build(container({ persistenceHash: null }));
    let release!: () => void;
    const holding = gate.runExclusive('c0ffee', () => new Promise<void>(resolve => { release = resolve }), 'removal');

    expect((await adapter.reclaim({ ...target, persistenceHash: null })).skippedReason).toBe('gate-held');
    expect(reclaimer.calls).toHaveLength(0);
    release();
    await holding;
  });
});
