// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import { AgentContainerAlreadyRunningError } from '@pkg/agent/services/AgentContainerWorkspaceRecovery';
import {
  AgentWorkspaceResumeEvidenceFinder,
  AgentWorkspaceRestorer,
  AgentWorkspaceWakeSession,
} from '@pkg/agent/services/AgentWorkspaceRestorer';
import { InProcessWorkspaceRemovalGate } from '@pkg/agent/services/AgentWorkspaceRestorePorts';
import { AgentWorkspaceRestoreWakeFlow } from '@pkg/agent/services/AgentWorkspaceRestoreWakeFlow';

import type {
  ReceiptRepo,
  RestoreRepoRequest,
  SavedWorkspaceLookup,
  SavedWorkspaceRecord,
  WorkspaceRepoCloner,
} from '@pkg/agent/services/AgentWorkspaceRestoreTypes';

const HASH = '0123456789abcdef0123456789abcdef';
const WIP = 'a'.repeat(40);

/** The durable saved-workspace store as it reads after an app restart: only what was written to disk. */
class DiskLookup implements SavedWorkspaceLookup {
  readonly restored: string[] = [];
  constructor(private readonly records: SavedWorkspaceRecord[] = [], private readonly failure?: Error) {}

  async find(persistenceHash: string): Promise<SavedWorkspaceRecord | null> {
    if (this.failure) throw this.failure;
    return this.records.find(record => record.persistenceHash === persistenceHash) ?? null;
  }

  async markRestored(persistenceHash: string): Promise<void> {
    this.restored.push(persistenceHash);
  }
}

/** Clones nothing; records what a real restore would have re-cloned. */
class RecordingCloner implements WorkspaceRepoCloner {
  readonly clones: RestoreRepoRequest[] = [];

  async clone(_target: unknown, repo: RestoreRepoRequest) {
    this.clones.push(repo);
    return { relativePath: repo.relativePath, branch: repo.branch, head: repo.commit ?? WIP, remoteRelation: 'exact' as const };
  }
}

function savedRecord(): SavedWorkspaceRecord {
  return {
    persistenceHash: HASH, kind: 'delegated', jobId: 'job-1', taskIndex: 0,
    repos: [{ relativePath: 'repo', remoteUrl: 'https://github.com/owner/repo.git', branch: 'sulla/wip/feature', head: WIP, wipCommit: WIP, originalBranch: 'agent/feature' }],
    savedAt: '2026-12-11T10:00:00.000Z', reason: 'parked',
  };
}

/**
 * A fresh process's wake wiring, as both launcher paths build it
 * (LaunchWorkspaceRestoreFactory): real gate, real wake flow, real evidence
 * finder and restorer over the durable lookup/receipt; only the in-container
 * clone is replaced.
 */
function freshProcess(options: { records?: SavedWorkspaceRecord[]; receipt?: ReceiptRepo[] | null; lookupFailure?: Error; gate?: InProcessWorkspaceRemovalGate } = {}) {
  const gate = options.gate ?? new InProcessWorkspaceRemovalGate();
  const runExclusive = vi.spyOn(gate, 'runExclusive');
  const logger = { info: vi.fn(), warn: vi.fn() };
  const lookup = new DiskLookup(options.records, options.lookupFailure);
  const receipts = { read: vi.fn(async() => options.receipt ?? null) };
  const flow = new AgentWorkspaceRestoreWakeFlow(gate, logger, async() => {}, 0);
  const session = new AgentWorkspaceWakeSession(flow, new AgentWorkspaceResumeEvidenceFinder(lookup, receipts, logger), logger);
  const cloner = new RecordingCloner();
  const restorer = new AgentWorkspaceRestorer({ lookup, receipts, cloner, logger });
  const target = { persistenceHash: HASH, containerName: 'sulla-agent-job-1-0-fresh', workspaceRoot: '/home/sulla/workspace' };
  return { gate, runExclusive, lookup, receipts, session, cloner, restorer, target, logger };
}

/** What the launcher does with a session: inventory, then restore into the fresh container when told to. */
async function wake<T>(world: ReturnType<typeof freshProcess>, callerHint: boolean, retained: () => Promise<T | undefined>) {
  await world.session.decide(callerHint, HASH);
  const inventory = await world.session.inventory(HASH, retained);
  const gateHeldThroughRestore = world.gate.isHeld(HASH);
  const outcome = inventory.restoreNeeded ? await world.restorer.restore(world.target) : undefined;
  await world.session.release();
  return { inventory, outcome, gateHeldThroughRestore };
}

describe('C3 across an app restart: the wake decision comes from durable evidence', () => {
  it('restart-then-wake with a saved record restores into the fresh container, holding the gate', async() => {
    // risk: data accuracy — a parked task removed under C2 must get its WIP branch back after Sulla restarts.
    const world = freshProcess({ records: [savedRecord()] });
    const find = vi.fn(async() => undefined);

    // After restart the in-process hint is gone: the caller says "new".
    const result = await wake(world, false, find);

    expect(world.session.resumeEvidence).toBe('record');
    expect(find).toHaveBeenCalledTimes(1);
    expect(result.inventory).toEqual({ restoreNeeded: true });
    expect(result.gateHeldThroughRestore).toBe(true);
    expect(world.cloner.clones).toEqual([{ relativePath: 'repo', remoteUrl: 'https://github.com/owner/repo.git', branch: 'sulla/wip/feature', commit: WIP }]);
    expect(result.outcome).toMatchObject({ status: 'restored', source: 'record' });
    expect(world.lookup.restored).toEqual([HASH]);
    expect(world.gate.isHeld(HASH)).toBe(false);
  });

  it('restores from the git-state receipt when the container was removed without a record', async() => {
    // risk: data accuracy — a manual docker rm before restart still brings back the pushed branch.
    const receipt: ReceiptRepo[] = [{ path: '/home/sulla/workspace/repo', branch: 'agent/feature', head: WIP, upstream: 'origin/agent/feature', remoteUrl: 'https://github.com/owner/repo.git', dirtyFiles: 0, unpushedCommits: 0 }];
    const world = freshProcess({ receipt });

    const result = await wake(world, false, async() => undefined);

    expect(world.session.resumeEvidence).toBe('receipt');
    expect(result.outcome).toMatchObject({ status: 'restored', source: 'receipt' });
    expect(world.cloner.clones.map(clone => clone.branch)).toEqual(['agent/feature']);
  });

  it('waits for an in-flight removal to finish before inventory and restore', async() => {
    // risk: irreversible side effects — a wake must never read a half-removed workspace.
    const gate = new InProcessWorkspaceRemovalGate();
    const order: string[] = [];
    let finishRemoval!: () => void;
    const removal = gate.runExclusive(HASH, () => new Promise<void>(resolve => { finishRemoval = () => { order.push('removed'); resolve() } }));
    const world = freshProcess({ records: [savedRecord()], gate });

    const waking = wake(world, false, async() => { order.push('inventory'); return undefined });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(order).toEqual([]);
    finishRemoval();
    await removal;
    const result = await waking;

    expect(order).toEqual(['removed', 'inventory']);
    expect(result.outcome).toMatchObject({ status: 'restored' });
  });

  it('a first-run task with nothing recorded keeps the fast path: no gate, no inventory, no restore', async() => {
    // risk: C3 timing / behaviour — brand-new tasks must launch exactly as before.
    const world = freshProcess();
    const find = vi.fn(async() => undefined);

    await world.session.decide(false, HASH);
    const inventory = await world.session.inventory(HASH, find);

    expect(world.session.resuming).toBe(false);
    expect(world.session.resumeEvidence).toBe('none');
    expect(inventory).toEqual({ restoreNeeded: false });
    expect(find).not.toHaveBeenCalled();
    expect(world.runExclusive).not.toHaveBeenCalled();
    expect(world.cloner.clones).toEqual([]);
  });

  it('a launch without a persistence key never looks for evidence', async() => {
    // risk: behaviour — keyless launches have nothing to restore and must not hit the VM.
    const world = freshProcess({ records: [savedRecord()] });

    expect(await world.session.decide(false, undefined)).toBe('none');
    expect(world.receipts.read).not.toHaveBeenCalled();
  });

  it('an unreadable record store falls back to the fast path instead of failing the launch', async() => {
    // risk: availability — a broken userData file must not block new tasks.
    const world = freshProcess({ lookupFailure: new Error('EACCES') });

    expect(await world.session.decide(false, HASH)).toBe('none');
    expect(world.logger.warn).toHaveBeenCalledWith(expect.stringContaining('treating the launch as new'));
  });

  it('with evidence but a retained container the caller did not ask for, keeps today\'s path: no reuse, no restore, gate let go', async() => {
    // risk: behaviour — only restore when NO retained container exists; never adopt a container uninvited.
    const world = freshProcess({ records: [savedRecord()] });

    const result = await wake(world, false, async() => ({ name: 'sulla-agent-job-1-0-old' }));

    expect(result.inventory).toEqual({ restoreNeeded: false });
    expect(result.inventory.retained).toBeUndefined();
    expect(result.gateHeldThroughRestore).toBe(false);
    expect(result.outcome).toBeUndefined();
    expect(world.cloner.clones).toEqual([]);
  });

  it('with evidence but a still-running matching container, starts fresh without restore instead of failing', async() => {
    // risk: availability — an evidence-only wake must not turn into a "cannot be resumed twice" launch failure.
    const world = freshProcess({ records: [savedRecord()] });

    const result = await wake(world, false, async() => { throw new AgentContainerAlreadyRunningError('running') });

    expect(result.inventory).toEqual({ restoreNeeded: false });
    expect(world.gate.isHeld(HASH)).toBe(false);
    expect(world.cloner.clones).toEqual([]);
  });
});

describe('runAgentContainer recover path: the caller-requested wake gates and restores', () => {
  it('restores when the caller asks for recovery and the retained container is gone', async() => {
    // risk: data accuracy — runAgentContainer's recover path used to skip restore entirely.
    const world = freshProcess({ records: [savedRecord()] });

    const result = await wake(world, true, async() => undefined);

    expect(world.session.callerRequested).toBe(true);
    expect(result.gateHeldThroughRestore).toBe(true);
    expect(result.outcome).toMatchObject({ status: 'restored', source: 'record' });
    // A caller-requested wake never needs the evidence lookup.
    expect(world.receipts.read).not.toHaveBeenCalled();
  });

  it('reuses the retained container the caller asked for and does not restore', async() => {
    // risk: data accuracy — a live checkout must never be overwritten by a re-clone.
    const world = freshProcess({ records: [savedRecord()] });
    const retained = { name: 'sulla-agent-job-1-0-old' };

    const result = await wake(world, true, async() => retained);

    expect(result.inventory.retained).toBe(retained);
    expect(result.outcome).toBeUndefined();
    expect(world.cloner.clones).toEqual([]);
  });

  it('propagates a real double resume to the caller and keeps the gate for its cleanup', async() => {
    // risk: irreversible side effects — two runs must never share one container.
    const world = freshProcess({ records: [savedRecord()] });

    await world.session.decide(true, HASH);
    await expect(world.session.inventory(HASH, async() => { throw new AgentContainerAlreadyRunningError('running') }))
      .rejects.toBeInstanceOf(AgentContainerAlreadyRunningError);
    expect(world.gate.isHeld(HASH)).toBe(true);
    await world.session.release();
    expect(world.gate.isHeld(HASH)).toBe(false);
  });
});
