// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  execute: vi.fn(),
  executeOwnerApiGraph: vi.fn(async (_state: any, _channel: string, _thread: string, run: () => Promise<unknown>, ..._rest: unknown[]) => run()),
  remove: vi.fn(async (_key: string) => undefined),
}));

vi.mock('../../../tools/util/CommandRunner', () => ({ runCommand: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 1 })) }));
vi.mock('../../../../main/SleepPreventionService', () => ({ startCaffeinate: vi.fn(), stopCaffeinate: vi.fn(), scheduleWake: vi.fn() }));
vi.mock('../../../database/models/HeartbeatRunAuditModel', () => ({ HeartbeatRunAuditModel: { record: vi.fn(async () => undefined) } }));
vi.mock('../../../database/models/SullaSettingsModel', () => ({
  SullaSettingsModel: { get: async (key: string, fallback: unknown) => (key in h.settings ? h.settings[key] : fallback), set: vi.fn(), delete: h.remove },
}));
vi.mock('@pkg/main/chromeApi', () => ({ getChromeApi: () => ({ notifications: { create: vi.fn() } }) }));
vi.mock('../../../services/BackendGraphWebSocketService', () => ({
  getBackendGraphWebSocketService: () => ({ executeOwnerApiGraph: h.executeOwnerApiGraph }),
}));
vi.mock('../../../services/GraphRegistry', () => ({
  GraphRegistry: {
    getOrCreateOverlordGraph: async () => ({ graph: { execute: h.execute }, state: { messages: [], metadata: {} } }),
    findThreadsByChannel: () => [],
  },
}));

import { startCaffeinate, stopCaffeinate } from '../../../../main/SleepPreventionService';
import { HeartbeatService } from '../../../services/HeartbeatService';
import {
  HeartbeatRunLease,
  type HeartbeatLeaseWork,
  type HeartbeatRunLeaseOwner,
  type HeartbeatRunLeaseStore,
} from '../../../services/HeartbeatRunLease';

const EMPTY: HeartbeatLeaseWork = { count: 0, reasons: [], workflowRecoveries: [] };

/** In-memory twin of the Redis store's semantics: a lease record plus a non-expiring pending record. */
class MemoryLeaseStore implements HeartbeatRunLeaseStore {
  lease: HeartbeatRunLeaseOwner | null = null;
  pendingWork: HeartbeatLeaseWork = { count: 0, reasons: [], workflowRecoveries: [] };
  private add(work: HeartbeatLeaseWork) {
    this.pendingWork = {
      count: this.pendingWork.count + work.count,
      reasons: [...new Set([...this.pendingWork.reasons, ...work.reasons])],
      workflowRecoveries: [...this.pendingWork.workflowRecoveries, ...work.workflowRecoveries],
    };
  }
  async claim(owner: HeartbeatRunLeaseOwner, reason: string, initialWork: HeartbeatLeaseWork) {
    if (!this.lease) { this.add(initialWork); this.lease = owner; return true; }
    this.add(initialWork.count ? initialWork : { count: 1, reasons: [reason], workflowRecoveries: [] });
    return false;
  }
  async queueWake(reason: string) {
    if (!this.lease) return false;
    this.add({ count: 1, reasons: [reason], workflowRecoveries: [] });
    return true;
  }
  async defer(work: HeartbeatLeaseWork) { this.add(work); }
  async pending() { return { ...this.pendingWork }; }
  async begin(owner: HeartbeatRunLeaseOwner) {
    if (this.lease?.token !== owner.token) return null;
    const work = this.pendingWork;
    this.pendingWork = { count: 0, reasons: [], workflowRecoveries: [] };
    return work;
  }
  async renew(owner: HeartbeatRunLeaseOwner) { return this.lease?.token === owner.token; }
  async complete(owner: HeartbeatRunLeaseOwner) {
    if (this.lease?.token !== owner.token) return null;
    this.lease = null;
    return { pending: { ...this.pendingWork } };
  }
  async release(owner: HeartbeatRunLeaseOwner) {
    if (this.lease?.token !== owner.token) return null;
    this.lease = null;
    return { ...this.pendingWork };
  }
}

function build(opts: { maxRunMs?: number; graceMs?: number } = {}) {
  const store = new MemoryLeaseStore();
  const lease = new HeartbeatRunLease(store, 1, 60_000, 3_600_000, opts.maxRunMs ?? 3_600_000, opts.graceMs ?? 30_000);
  const service = new HeartbeatService(
    { buildEnv: () => ({}) } as any,
    lease,
    { peekBatch: async () => [], ack: async () => undefined } as any,
    { render: () => '' } as any,
  );
  (service as any).initialized = true; // scheduler timers are not started; checks are driven by hand
  return { store, lease, service: service as any };
}

/** One controllable graph run per execute() call, in order. */
function gates() {
  const runs: { release: () => void; fail: (e: Error) => void }[] = [];
  h.execute.mockImplementation(() => new Promise<void>((resolve, reject) => { runs.push({ release: resolve, fail: reject }); }));
  return runs;
}
const executed = (n: number) => vi.waitFor(() => expect(h.execute).toHaveBeenCalledTimes(n), { timeout: 3000 });
// Capped cycles in these tests are shorter than the poll interval and re-queue into follow-ups, so an exact count is racy.
const executedAtLeast = (n: number) => vi.waitFor(() => expect(h.execute.mock.calls.length).toBeGreaterThanOrEqual(n), { timeout: 3000 });
const quiet = () => new Promise(resolve => setTimeout(resolve, 60));

beforeEach(() => {
  vi.clearAllMocks();
  h.settings = { heartbeatEnabled: true };
});
afterEach(() => vi.restoreAllMocks());

// Story: Heartbeat is a singleton: pings during a run are coalesced into exactly one follow-up, and that follow-up still obeys the human's settings (H1, review item 1)
// Asked: 2026-12-23 · Source: Jonathon via PO brief (H1) and review of the run gate
// Catches: scheduler ticks piling up work during a run, a second run starting alongside the first, or a follow-up bypassing disabled / window
describe('Heartbeat run gate (review item 1)', () => {
  it('a scheduler tick during a run queues nothing and starts nothing', async () => {
    const runs = gates();
    const { service, store } = build();
    service.requestWake('go');
    await executed(1);
    for (let i = 0; i < 3; i++) await service.checkAndMaybeTrigger();
    expect(store.pendingWork.count).toBe(0);
    expect(service.wakeCoalescer.hasPending()).toBe(false);
    runs[0].release();
    await quiet();
    expect(h.execute).toHaveBeenCalledTimes(1);
  });

  it('a wake during a run gives exactly one follow-up cycle and drains the work', async () => {
    const runs = gates();
    const { service, store } = build();
    service.requestWake('go');
    await executed(1);
    service.requestWake('child finished');
    service.requestWake('another ping');
    await vi.waitFor(() => expect(store.pendingWork.count).toBe(2));
    runs[0].release();
    await executed(2);
    expect(store.pendingWork.count).toBe(0);
    runs[1].release();
    await quiet();
    expect(h.execute).toHaveBeenCalledTimes(2);
    expect(store.lease).toBeNull();
  });

  const gatesToTry: [string, () => void][] = [
    ['heartbeat is disabled', () => { h.settings.heartbeatEnabled = false; }],
    ['it is outside the configured window', () => { h.settings.heartbeatWindow = { days: [(new Date().getDay() + 3) % 7] }; }],
  ];
  it.each(gatesToTry)('the follow-up is skipped and its work stays pending when %s', async (_name, closeGate) => {
    const runs = gates();
    const { service, store } = build();
    service.requestWake('go');
    await executed(1);
    service.requestWake('child finished');
    await vi.waitFor(() => expect(store.pendingWork.count).toBe(1));
    closeGate();
    runs[0].release();
    await quiet();
    expect(h.execute).toHaveBeenCalledTimes(1);
    expect(store.lease).toBeNull();
    expect(store.pendingWork.count).toBe(1);
    expect(store.pendingWork.reasons).toContain('child finished');
  });
});

// Story: Heartbeat runs again: it wakes on the human's own interval whatever the quota says, and stays off when they disable it
// Asked: 2026-12-30 · Source: epic PR #4904 "Heartbeat runs again: remove the budget pacer"
// Catches: a spent quota or a leftover pacer pause stalling the scheduled wake, stale pace settings surviving boot, or a disabled Heartbeat running
describe('Heartbeat schedule without a budget pacer', () => {
  it('clears stale pace settings at boot, runs when the interval has elapsed despite spent quota, and skips when disabled', async () => {
    h.execute.mockImplementation(async () => undefined);
    const spent = { providerId: 'codex', capturedAt: new Date().toISOString(), windows: [{ id: 'secondary', label: 'Weekly', usedPercent: 99, windowMinutes: 10_080, resetsAt: new Date(Date.now() + 3 * 86_400_000).toISOString() }] };
    h.settings = {
      heartbeatEnabled: false,
      heartbeatDelayMinutes: 15,
      codexLimitSnapshot: spent,
      heartbeatPaceState: { pauseUntil: new Date(Date.now() + 86_400_000).toISOString() },
      heartbeatPaceDecision: { mode: 'pause' },
    };
    const { service } = build();
    service.initialized = false;
    service.startScheduler = () => undefined; // checks are driven by hand
    await service.initialize();
    expect(h.remove.mock.calls.map(([key]) => key).sort()).toEqual(['heartbeatPaceDecision', 'heartbeatPaceState']);

    service.lastTriggerMs = Date.now() - 16 * 60_000;
    await service.checkAndMaybeTrigger();
    expect(h.execute).not.toHaveBeenCalled();

    h.settings.heartbeatEnabled = true;
    service.lastTriggerMs = Date.now() - 5 * 60_000;
    await service.checkAndMaybeTrigger();
    expect(h.execute).not.toHaveBeenCalled();

    service.lastTriggerMs = Date.now() - 16 * 60_000;
    await service.checkAndMaybeTrigger();
    expect(h.execute).toHaveBeenCalledTimes(1);
    // Story: Heartbeat runs like any chat agent, through the normal agent container lifecycle
    // Asked: 2026-12-30 · Source: heartbeat-pacer-removal brief, criterion 8
    // Catches: the wake calling the graph directly, with no agent workspace or provider transport
    expect(h.executeOwnerApiGraph).toHaveBeenCalledTimes(1);
    expect(h.executeOwnerApiGraph.mock.calls[0].slice(1, 3)).toEqual(['heartbeat', 'heartbeat']);
    service.destroy();
  });
});

// Story: Shutting down or restarting Heartbeat mid-run never loses the wakes and reports it was working on (H3 restart, review item 4)
// Asked: 2026-12-23 · Source: Jonathon via PO brief (H3, "nothing lost")
// Catches: destroy() leaving the lease held until TTL, or dropping the drained work of the cycle it aborted
describe('Heartbeat destroy (review item 4)', () => {
  it('releases the lease by token and re-queues the unfinished cycle work', async () => {
    gates();
    const { service, store } = build();
    service.requestWake('important ping');
    await executed(1);
    expect(store.lease).not.toBeNull();
    expect(store.pendingWork.count).toBe(0); // drained into the running cycle
    service.destroy();
    await vi.waitFor(() => expect(store.lease).toBeNull());
    await vi.waitFor(() => expect(store.pendingWork.reasons).toContain('important ping'));
  });
});

// Story: A hung Heartbeat is aborted and given a short grace to stop before its lock is released, so two cycles never overlap on thread 'heartbeat' (H4, review items 5 and 6)
// Asked: 2026-12-23 · Source: Jonathon via PO brief (H4 stale/hung lock, 45-min cap) and review of the hung-run fix
// Catches: releasing the lock the instant the cap hits, never releasing it, or a late-finishing old cycle stopping the new cycle's sleep prevention
describe('Heartbeat hung run (review items 5 and 6)', () => {
  it('holds the lease through the abort grace period, then releases it', async () => {
    gates();
    const { service, store } = build({ maxRunMs: 40, graceMs: 600 });
    const release = vi.spyOn(store, 'release');
    service.requestWake('go');
    await executed(1);
    await new Promise(resolve => setTimeout(resolve, 250)); // cap (40ms) has fired and the abort was sent; grace (600ms) has not elapsed
    expect(service.activeAbort?.signal.aborted).toBe(true);
    expect(release).not.toHaveBeenCalled();
    expect(store.lease).not.toBeNull();
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1), { timeout: 3000 });
    service.destroy();
  });

  it('a cycle that settles on abort within the grace is completed normally, long before the grace ends', async () => {
    h.execute.mockImplementation((state: any) => new Promise<void>((_, reject) => {
      state.metadata.abortSignal.addEventListener('abort', () => reject(new Error('aborted')));
    }));
    const { service, store } = build({ maxRunMs: 40, graceMs: 60_000 });
    const complete = vi.spyOn(store, 'complete');
    const release = vi.spyOn(store, 'release');
    service.requestWake('go');
    await executedAtLeast(1);
    await vi.waitFor(() => expect(complete).toHaveBeenCalled(), { timeout: 3000 });
    expect(release).not.toHaveBeenCalled();
    service.destroy();
  });

  it('the late finish of a detached cycle does not stop the new cycle\'s caffeinate', async () => {
    const runs = gates();
    const { service, store, lease } = build({ maxRunMs: 150, graceMs: 80 });
    service.requestWake('go');
    await executedAtLeast(1);
    (lease as any).maxRunMs = 3_600_000; // only cycle 1 is capped
    // cycle 1 hangs, is detached after the grace, its work is re-queued, and the gate starts cycle 2
    await executed(2);
    expect(store.lease).not.toBeNull();
    vi.mocked(stopCaffeinate).mockClear();
    vi.mocked(startCaffeinate).mockClear();
    runs[0].release(); // the zombie cycle 1 finally returns
    await quiet();
    expect(vi.mocked(stopCaffeinate).mock.calls.filter(c => c[0] === 'heartbeat')).toHaveLength(0);
    expect(service.activeAbort).not.toBeNull();
    expect(service.isExecuting).toBe(true);
    runs[1].release(); // cycle 2 ending normally still releases its own hold
    await vi.waitFor(() => expect(vi.mocked(stopCaffeinate).mock.calls.filter(c => c[0] === 'heartbeat')).toHaveLength(1));
    service.destroy();
  });
});
