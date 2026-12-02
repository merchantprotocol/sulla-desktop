// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import {
  ContainerSlotGate, DEFAULT_AGENT_CONTAINER_DISK_FLOOR_BYTES,
  DEFAULT_CONTAINER_SLOT_RECONCILE_INTERVAL_MS,
  type CapSettings, type ContainerGateTimer, type DiskFloorProbe, type DiskFloorSettings,
  type DockerInventory, type LiveParentVerifier,
} from './ContainerSlotGate';

import type { DataDiskHealthStatus } from './DataDiskHealthService';

class FakeDockerInventory implements DockerInventory {
  ids: readonly string[] = [];
  fail = false;
  failAttempts = 0;
  calls = 0;

  listAgentContainerIds(): Promise<readonly string[]> {
    this.calls++;
    if (this.fail || this.calls <= this.failAttempts) return Promise.reject(new Error('Docker unavailable'));

    return Promise.resolve(this.ids);
  }
}

class FakeCapSettings implements CapSettings {
  value: unknown = 24;
  fail = false;

  readCap(): Promise<unknown> {
    if (this.fail) return Promise.reject(new Error('Settings unavailable'));

    return Promise.resolve(this.value);
  }
}

class FakeDiskFloorSettings implements DiskFloorSettings {
  value: unknown = DEFAULT_AGENT_CONTAINER_DISK_FLOOR_BYTES;
  fail = false;

  readFloorBytes(): Promise<unknown> {
    if (this.fail) return Promise.reject(new Error('Settings unavailable'));

    return Promise.resolve(this.value);
  }
}

class FakeLiveParentVerifier implements LiveParentVerifier {
  live = new Set(['parent-live']);
  isLive = vi.fn((lifecycleId: string) => this.live.has(lifecycleId));
}

class FakeDiskProbe implements DiskFloorProbe {
  status: DataDiskHealthStatus = { state: 'ok', totalBytes: 8 * 1024 ** 3, freeBytes: 4 * 1024 ** 3, percentFree: 50 };
  fail = false;

  read(): Promise<DataDiskHealthStatus> {
    if (this.fail) return Promise.reject(new Error('Disk probe unavailable'));

    return Promise.resolve(this.status);
  }
}

class ManualGateTimer implements ContainerGateTimer {
  callback?: () => Promise<void>;
  cleared = false;

  setInterval(callback: () => Promise<void>): unknown {
    this.callback = callback;
    this.cleared = false;

    return this;
  }

  clearInterval(handle: unknown): void {
    if (handle === this) this.cleared = true;
  }

  async tick(): Promise<void> {
    await this.callback?.();
  }
}

class GateFixture {
  readonly inventory = new FakeDockerInventory();
  readonly cap = new FakeCapSettings();
  readonly diskFloor = new FakeDiskFloorSettings();
  readonly parentVerifier = new FakeLiveParentVerifier();
  readonly disk = new FakeDiskProbe();
  readonly timer = new ManualGateTimer();
  readonly gate: ContainerSlotGate;

  constructor(options: {
    ids?: readonly string[];
    cap?: unknown;
    diskFreeBytes?: number | null;
    diskState?: 'ok' | 'warning' | 'unknown';
    inventoryFailureTimeoutMs?: number;
    settingsReadTimeoutMs?: number;
    diskFloorCheckTimeoutMs?: number;
  } = {}) {
    this.inventory.ids = options.ids ?? [];
    this.cap.value = options.cap ?? 24;
    if (options.diskFreeBytes !== undefined || options.diskState === 'unknown') {
      const freeBytes = options.diskFreeBytes ?? null;
      this.disk.status = {
        state:       options.diskState ?? (freeBytes === null ? 'unknown' : 'ok'),
        totalBytes:  8 * 1024 ** 3,
        freeBytes,
        percentFree: freeBytes === null ? null : freeBytes / (8 * 1024 ** 3) * 100,
      };
    }
    this.gate = new ContainerSlotGate(
      this.inventory, this.cap, this.diskFloor, this.parentVerifier, this.disk, this.timer,
      DEFAULT_CONTAINER_SLOT_RECONCILE_INTERVAL_MS, options.inventoryFailureTimeoutMs, options.settingsReadTimeoutMs,
      options.diskFloorCheckTimeoutMs,
    );
  }

  async enqueue(ownerKey: string, parentLiveLifecycleId?: string, signal?: AbortSignal): Promise<{ promise: ReturnType<ContainerSlotGate['acquire']> }> {
    const promise = this.gate.acquire({ ownerKey, parentLiveLifecycleId, signal });
    await this.gate.reconcile();

    return { promise };
  }
}

describe('ContainerSlotGate', () => {
  // risk: startup liveness — a temporarily late Docker inventory is retried before admission is decided.
  it('retries an initially unavailable Docker inventory and starts once it answers', async() => {
    const fixture = new GateFixture({ cap: 1 });
    fixture.inventory.failAttempts = 2;

    await expect(fixture.gate.acquire({ ownerKey: 'cold-start' })).resolves.toHaveProperty('reservationId');
    expect(fixture.inventory.calls).toBe(3);
  });

  // risk: guest daemon load — overlapping periodic requests share one in-flight inventory reconciliation.
  it('coalesces overlapping reconciliations into one probe', async() => {
    const fixture = new GateFixture();
    let finishInventory!: (ids: readonly string[]) => void;
    const probe = vi.fn(() => new Promise<readonly string[]>(resolve => { finishInventory = resolve }));
    fixture.inventory.listAgentContainerIds = probe;
    const first = fixture.gate.reconcile();
    const second = fixture.gate.reconcile();
    await vi.waitFor(() => expect(typeof finishInventory).toBe('function'));

    expect(probe).toHaveBeenCalledOnce();
    finishInventory([]);
    await Promise.all([first, second]);
    expect(probe).toHaveBeenCalledOnce();
  });

  // risk: permanent startup failure — unreachable Docker must surface instead of leaving an unbounded count-cap waiter.
  it('surfaces a permanently unavailable cold Docker inventory without retaining a waiter', async() => {
    const fixture = new GateFixture({ cap: 1, inventoryFailureTimeoutMs: 50 });
    fixture.inventory.fail = true;

    await expect(fixture.gate.acquire({ ownerKey: 'docker-offline' })).rejects.toThrow('Docker must be reachable');
    expect(fixture.gate.positionOf('docker-offline')).toBeUndefined();
  });

  // risk: request cancellation — a queued caller must unlink while a shared Docker inventory probe is still pending.
  it('rejects and unlinks an aborted waiter without waiting for inventory completion', async() => {
    const fixture = new GateFixture({ cap: 1 });
    fixture.inventory.listAgentContainerIds = () => new Promise(() => {});
    const controller = new AbortController();
    const waiting = fixture.gate.acquire({ ownerKey: 'probe-independent-abort', signal: controller.signal });
    const outcome = waiting.then(() => 'granted', error => error.name as string);
    controller.abort();

    await expect(Promise.race([outcome, new Promise(resolve => setTimeout(() => resolve('still waiting'), 30))]))
      .resolves.toBe('AbortError');
    expect(fixture.gate.positionOf('probe-independent-abort')).toBeUndefined();
  });

  // risk: fail-closed inventory — even an exempt child must surface a cold-start Docker outage.
  it('does not bypass an unknown Docker inventory for a live child', async() => {
    const fixture = new GateFixture({ cap: 1, inventoryFailureTimeoutMs: 50 });
    fixture.inventory.fail = true;

    await expect(fixture.gate.acquire({ ownerKey: 'offline-child', parentLiveLifecycleId: 'parent-live' }))
      .rejects.toThrow('Docker must be reachable');
    expect(fixture.gate.positionOf('offline-child')).toBeUndefined();
  });

  // risk: concurrency isolation — aborting a later request must unlink only that waiter while FIFO preserves the earlier owner.
  it('preserves FIFO order and aborts only the selected queued owner', async() => {
    const fixture = new GateFixture({ cap: 1 });
    const occupied = await fixture.gate.acquire({ ownerKey: 'occupied' });
    const controller = new AbortController();
    const earlier = fixture.gate.acquire({ ownerKey: 'earlier' });
    const aborted = fixture.gate.acquire({ ownerKey: 'aborted', signal: controller.signal });
    const later = fixture.gate.acquire({ ownerKey: 'later' });
    await fixture.gate.reconcile();
    expect(fixture.gate.positionOf('earlier')).toMatchObject({ position: 1, of: 3, reason: 'count_cap' });
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' });
    expect(fixture.gate.positionOf('earlier')).toMatchObject({ position: 1, of: 2, reason: 'count_cap' });
    expect(fixture.gate.positionOf('later')).toMatchObject({ position: 2, of: 2, reason: 'count_cap' });

    await fixture.gate.release(occupied.reservationId);
    const earlierGrant = await earlier;
    expect(fixture.gate.positionOf('earlier')).toBeUndefined();
    expect(fixture.gate.positionOf('later')).toMatchObject({ position: 1, of: 1 });
    await fixture.gate.release(earlierGrant.reservationId);
    await expect(later).resolves.toHaveProperty('reservationId');
  });

  // risk: parent-child deadlock — a verified-live parent can start its child even when an ordinary waiter arrived first.
  it('lets a live child bypass an earlier count-blocked waiter without changing ordinary FIFO order', async() => {
    const fixture = new GateFixture({ ids: ['already-live'], cap: 1 });
    const { promise: ordinary } = await fixture.enqueue('ordinary-first');

    const child = fixture.gate.acquire({ ownerKey: 'live-child', parentLiveLifecycleId: 'parent-live' });
    const childGrant = await child;
    expect(childGrant).toHaveProperty('reservationId');
    expect(fixture.gate.positionOf('ordinary-first')).toMatchObject({ position: 1, of: 1, reason: 'count_cap' });

    await fixture.gate.release(childGrant.reservationId);
    fixture.inventory.ids = [];
    await fixture.gate.reconcile();
    await expect(ordinary).resolves.toHaveProperty('reservationId');
  });

  // risk: shutdown liveness — stopping the process-local gate must unlink and reject every queued waiter.
  it('rejects and unlinks queued waiters when the gate stops', async() => {
    const fixture = new GateFixture({ ids: ['already-live'], cap: 1 });
    await fixture.gate.start();
    const { promise: waiter } = await fixture.enqueue('stopped-waiter');

    fixture.gate.stop();
    await expect(waiter).rejects.toMatchObject({ name: 'AbortError' });
    expect(fixture.gate.positionOf('stopped-waiter')).toBeUndefined();
    expect(fixture.timer.cleared).toBe(true);
  });

  // risk: over-admission — Docker failure must retain the last successful occupancy snapshot instead of treating it as empty.
  it('does not free capacity when a Docker inventory read fails', async() => {
    const fixture = new GateFixture({ ids: ['already-live'], cap: 1 });
    const { promise: waiter } = await fixture.enqueue('next');

    fixture.inventory.fail = true;
    await fixture.gate.reconcile();
    expect(fixture.gate.positionOf('next')).toMatchObject({ reason: 'count_cap' });

    fixture.inventory.fail = false;
    fixture.inventory.ids = [];
    await fixture.gate.reconcile();
    await expect(waiter).resolves.toHaveProperty('reservationId');
  });

  // risk: stale inventory over-admission — a failed refresh must not authorize work from the last good snapshot.
  it('blocks ordinary work when a formerly known inventory becomes stale', async() => {
    const fixture = new GateFixture({ cap: 1, inventoryFailureTimeoutMs: 1_000 });
    await fixture.gate.reconcile();
    fixture.inventory.ids = ['external-container'];
    fixture.inventory.fail = true;
    const { promise: waiter } = await fixture.enqueue('stale-inventory');

    expect(fixture.gate.positionOf('stale-inventory')).toMatchObject({ reason: 'count_cap' });
    fixture.inventory.fail = false;
    fixture.inventory.ids = [];
    await fixture.gate.reconcile();
    await expect(waiter).resolves.toHaveProperty('reservationId');
  });

  // risk: false removal confirmation — a failed refresh cannot clear a reservation absent from the last good snapshot.
  it('does not confirm a reservation removal while the inventory is stale', async() => {
    const fixture = new GateFixture({ cap: 1 });
    const grant = await fixture.gate.acquire({ ownerKey: 'created' });
    await fixture.gate.bindContainer(grant.reservationId, 'full-container-id');
    fixture.inventory.fail = true;

    await expect(fixture.gate.notifyRemoved('full-container-id')).resolves.toBe(false);
    const { promise: waiter } = await fixture.enqueue('still-occupied');
    expect(fixture.gate.positionOf('still-occupied')).toMatchObject({ reason: 'count_cap' });
    fixture.gate.stop();
    await expect(waiter).rejects.toMatchObject({ name: 'AbortError' });
  });

  // risk: container cap accuracy — distinct Docker IDs with the same workload label consume distinct slots.
  it('counts two live agent container IDs separately', async() => {
    const fixture = new GateFixture({ ids: ['container-a', 'container-b'], cap: 2 });
    const { promise: waiter } = await fixture.enqueue('third');

    expect(fixture.gate.positionOf('third')).toMatchObject({ reason: 'count_cap' });
    fixture.inventory.ids = ['container-b'];
    await fixture.gate.reconcile();
    await expect(waiter).resolves.toHaveProperty('reservationId');
  });

  // risk: over-counting during create — binding a reservation to an observed Docker ID must not count it twice.
  it('replaces a bound reservation with its observed container ID', async() => {
    const fixture = new GateFixture({ ids: ['pre-existing-agent'], cap: 3 });
    const grant = await fixture.gate.acquire({ ownerKey: 'creating' });

    await fixture.gate.bindContainer(grant.reservationId, 'new-agent-container');
    await expect(fixture.gate.bindContainer(grant.reservationId, 'other-container')).rejects.toThrow('already bound');
    fixture.inventory.ids = ['pre-existing-agent', 'new-agent-container'];
    await fixture.gate.reconcile();
    const next = fixture.gate.acquire({ ownerKey: 'next' });
    await fixture.gate.reconcile();
    expect(fixture.gate.positionOf('next')).toBeUndefined();
    await expect(next).resolves.toHaveProperty('reservationId');
  });

  // risk: prepared-birth FIFO — revalidation must retain the original grant ahead of later waiters.
  it('revalidates a reservation in place without releasing it to a queued birth', async() => {
    const fixture = new GateFixture({ cap: 1 });
    const prepared = await fixture.gate.acquire({ ownerKey: 'prepared' });
    const { promise: later } = await fixture.enqueue('later');

    const revalidated = await fixture.gate.revalidate(prepared.reservationId, { ownerKey: 'prepared' });
    expect(revalidated.reservationId).toBe(prepared.reservationId);
    expect(fixture.gate.positionOf('later')).toMatchObject({ position: 1, reason: 'count_cap' });

    await fixture.gate.release(prepared.reservationId);
    await expect(later).resolves.toHaveProperty('reservationId');
  });

  // risk: slot leak — failed create/start must release its reservation so the next FIFO request can proceed.
  it('releases the reservation when container creation or start fails', async() => {
    const fixture = new GateFixture({ cap: 1 });
    const failedStart = await fixture.gate.acquire({ ownerKey: 'failed-start' });
    const { promise: waiter } = await fixture.enqueue('next');

    await fixture.gate.release(failedStart.reservationId);
    await expect(waiter).resolves.toHaveProperty('reservationId');
  });

  // risk: premature release — a removal hint alone cannot free a live container slot.
  it('wakes a waiter only after a successful inventory confirms removal', async() => {
    const fixture = new GateFixture({ ids: ['live-agent'], cap: 1 });
    const { promise: waiter } = await fixture.enqueue('next');

    await expect(fixture.gate.notifyRemoved('live-agent')).resolves.toBe(false);
    expect(fixture.gate.positionOf('next')).toMatchObject({ reason: 'count_cap' });
    fixture.inventory.ids = [];
    await expect(fixture.gate.notifyRemoved('live-agent')).resolves.toBe(true);
    await expect(waiter).resolves.toHaveProperty('reservationId');
  });

  // risk: reservation-index cleanup — every fresh absent snapshot confirms the named ID is gone.
  it('confirms an absent ID even when the previous snapshot already omitted it', async() => {
    const fixture = new GateFixture();
    await fixture.gate.reconcile();

    await expect(fixture.gate.notifyRemoved('already-absent-agent')).resolves.toBe(true);
  });

  // risk: capacity policy — raising the cap drains FIFO while lowering it never stops existing grants.
  it('drains on a cap increase and never evicts existing grants after a decrease', async() => {
    const fixture = new GateFixture({ cap: 2 });
    const first = await fixture.gate.acquire({ ownerKey: 'first' });
    const second = await fixture.gate.acquire({ ownerKey: 'second' });
    const { promise: third } = await fixture.enqueue('third');

    fixture.cap.value = 1;
    await fixture.gate.reconcile();
    expect(fixture.gate.positionOf('third')).toMatchObject({ reason: 'count_cap' });
    expect(first.reservationId).toBeTruthy();
    expect(second.reservationId).toBeTruthy();

    fixture.cap.value = 3;
    await fixture.gate.reconcile();
    await expect(third).resolves.toHaveProperty('reservationId');
  });

  // risk: admission deadlock — two births granted at the old cap must both finish revalidation after a cap decrease.
  it('grandfathers both retained grants across a cap decrease while revalidating fresh inventory', async() => {
    const fixture = new GateFixture({ cap: 2 });
    const first = await fixture.gate.acquire({ ownerKey: 'birth-a' });
    const second = await fixture.gate.acquire({ ownerKey: 'birth-b' });

    fixture.cap.value = 1;
    const [firstRecheck, secondRecheck] = await Promise.all([
      fixture.gate.revalidate(first.reservationId, { ownerKey: 'birth-a' }),
      fixture.gate.revalidate(second.reservationId, { ownerKey: 'birth-b' }),
    ]);

    expect(firstRecheck.reservationId).toBe(first.reservationId);
    expect(secondRecheck.reservationId).toBe(second.reservationId);
  });

  // risk: over-admission — bad or unavailable cap settings must retain the last valid integer.
  it('caches the last valid cap and rejects non-integers and values below one', async() => {
    const fixture = new GateFixture({ cap: 1 });
    await fixture.gate.acquire({ ownerKey: 'first' });

    fixture.cap.value = 1.5;
    const { promise: waiter } = await fixture.enqueue('second');
    expect(fixture.gate.positionOf('second')).toMatchObject({ reason: 'count_cap' });
    fixture.cap.value = 0;
    fixture.cap.fail = true;
    await fixture.gate.reconcile();
    expect(fixture.gate.positionOf('second')).toMatchObject({ reason: 'count_cap' });

    fixture.cap.fail = false;
    fixture.cap.value = 2;
    await fixture.gate.reconcile();
    await expect(waiter).resolves.toHaveProperty('reservationId');
  });

  // risk: stuck settings provider — a hung cap or floor read must not block Docker admission indefinitely.
  it('bounds settings reads and falls back to the last known thresholds', async() => {
    const fixture = new GateFixture({ cap: 1, settingsReadTimeoutMs: 10 });
    await fixture.gate.reconcile();
    fixture.inventory.ids = ['occupied'];
    fixture.cap.readCap = () => new Promise<unknown>(() => {});
    fixture.diskFloor.readFloorBytes = () => new Promise<unknown>(() => {});
    const waiter = fixture.gate.acquire({ ownerKey: 'bounded-settings' });
    const startedAt = Date.now();
    await fixture.gate.reconcile();

    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(fixture.gate.positionOf('bounded-settings')).toMatchObject({ reason: 'count_cap' });
    fixture.gate.stop();
    await expect(waiter).rejects.toMatchObject({ name: 'AbortError' });
  });

  // risk: parent-child scheduling — a verified live child bypasses only count, then occupies capacity for unrelated work.
  it('admits a verified child over count cap but charges its reservation to other owners', async() => {
    const fixture = new GateFixture({ ids: ['already-live'], cap: 1 });
    const child = await fixture.gate.acquire({ ownerKey: 'child', parentLiveLifecycleId: 'parent-live' });
    await fixture.enqueue('unrelated');

    expect(fixture.parentVerifier.isLive).toHaveBeenCalledWith('parent-live');
    expect(fixture.gate.positionOf('unrelated')).toMatchObject({ reason: 'count_cap' });
    expect(child.reservationId).toBeTruthy();
    expect(fixture.gate.positionOf('child')).toBeUndefined();
  });

  // risk: parent liveness — a stale parent ID must not bypass the count cap.
  it('does not exempt a child unless its parent is currently live', async() => {
    const fixture = new GateFixture({ ids: ['already-live'], cap: 1 });
    fixture.parentVerifier.live.clear();
    const { promise: child } = await fixture.enqueue('stale-child', 'parent-not-live');

    expect(fixture.gate.positionOf('stale-child')).toMatchObject({ reason: 'count_cap' });
    fixture.cap.value = 2;
    await fixture.gate.reconcile();
    await expect(child).resolves.toHaveProperty('reservationId');
  });

  // risk: disk protection — a verified child is still queued below the disk floor, with an actionable status reason.
  it('blocks both ordinary work and exempt children below the disk floor', async() => {
    const fixture = new GateFixture({ cap: 1, diskFreeBytes: 2.5 * 1024 ** 3 });
    const { promise: normal } = await fixture.enqueue('normal');
    const { promise: child } = await fixture.enqueue('child', 'parent-live');

    expect(fixture.gate.positionOf('normal')).toMatchObject({
      position: 1, of: 2, reason: 'disk_floor', detail: 'VM disk below floor (2.50 GB free)',
    });
    expect(fixture.gate.positionOf('child')).toMatchObject({ position: 2, reason: 'disk_floor' });

    fixture.disk.status = { state: 'ok', totalBytes: 8 * 1024 ** 3, freeBytes: 4 * 1024 ** 3, percentFree: 50 };
    await fixture.gate.reconcile();
    await expect(normal).resolves.toHaveProperty('reservationId');
    await expect(child).resolves.toHaveProperty('reservationId');
  });

  // risk: admission/cancellation — a verified child at the count cap still waits on disk, and canceling its requeue must remove it.
  it('queues a live child behind the disk floor even at cap and removes its waiter on cancellation', async() => {
    const fixture = new GateFixture({ ids: ['already-live'], cap: 1, diskFreeBytes: 2.5 * 1024 ** 3 });
    const controller = new AbortController();
    const child = fixture.gate.acquire({ ownerKey: 'canceled-live-child', parentLiveLifecycleId: 'parent-live', signal: controller.signal });
    await fixture.gate.reconcile();

    expect(fixture.parentVerifier.isLive).toHaveBeenCalledWith('parent-live');
    expect(fixture.gate.positionOf('canceled-live-child')).toMatchObject({ reason: 'disk_floor' });
    controller.abort();
    await expect(child).rejects.toMatchObject({ name: 'AbortError' });
    expect(fixture.gate.positionOf('canceled-live-child')).toBeUndefined();
    fixture.disk.status = { state: 'ok', totalBytes: 8 * 1024 ** 3, freeBytes: 4 * 1024 ** 3, percentFree: 50 };
    await fixture.gate.reconcile();
    expect(fixture.gate.positionOf('canceled-live-child')).toBeUndefined();
  });

  // risk: hard disk floor — dispatch checks must read only disk and must be bounded/abortable.
  it('runs a fresh disk-only check without refreshing Docker inventory and aborts a hung probe', async() => {
    const fixture = new GateFixture({ diskFreeBytes: 2 * 1024 ** 3, diskFloorCheckTimeoutMs: 10 });
    const inventoryCalls = fixture.inventory.calls;
    await expect(fixture.gate.checkDiskFloor()).resolves.toMatchObject({ state: 'below_floor', floorBytes: DEFAULT_AGENT_CONTAINER_DISK_FLOOR_BYTES });
    expect(fixture.inventory.calls).toBe(inventoryCalls);

    fixture.disk.read = () => new Promise(() => {});
    await expect(fixture.gate.checkDiskFloor()).resolves.toMatchObject({ state: 'unknown', warningReason: expect.stringContaining('within 10ms') });
    const controller = new AbortController();
    const checking = fixture.gate.checkDiskFloor(controller.signal);
    controller.abort();
    await expect(checking).rejects.toMatchObject({ name: 'AbortError' });
  });

  // risk: user-visible queue — the waiting caller receives the current disk reason and queue duration.
  it('reports the blocking reason and elapsed queue time to the waiter', async() => {
    const fixture = new GateFixture({ diskFreeBytes: 2 * 1024 ** 3 });
    const onWaiting = vi.fn();
    const onQueueWait = vi.fn();
    const waiter = fixture.gate.acquire({ ownerKey: 'progress-waiter', onWaiting, onQueueWait });
    await fixture.gate.reconcile();

    expect(onWaiting).toHaveBeenLastCalledWith(expect.objectContaining({
      position: 1, of: 1, reason: 'disk_floor', detail: 'VM disk below floor (2.00 GB free)',
    }));
    fixture.disk.status = { state: 'ok', totalBytes: 8 * 1024 ** 3, freeBytes: 4 * 1024 ** 3, percentFree: 50 };
    await fixture.gate.reconcile();
    await expect(waiter).resolves.toHaveProperty('reservationId');
    expect(onQueueWait).toHaveBeenCalledWith(expect.any(Number));
    expect(onQueueWait.mock.calls[0][0]).toBeGreaterThanOrEqual(0);
  });

  // risk: stale child exemption — a child queued on disk pressure must lose the bypass if its parent parks before admission.
  it('rechecks a queued child parent when the disk floor recovers', async() => {
    const fixture = new GateFixture({ ids: ['already-live'], cap: 1, diskFreeBytes: 2 * 1024 ** 3 });
    const { promise: child } = await fixture.enqueue('queued-child', 'parent-live');
    expect(fixture.gate.positionOf('queued-child')).toMatchObject({ reason: 'disk_floor' });

    fixture.parentVerifier.live.clear();
    fixture.disk.status = { state: 'ok', totalBytes: 8 * 1024 ** 3, freeBytes: 4 * 1024 ** 3, percentFree: 50 };
    await fixture.gate.reconcile();
    expect(fixture.gate.positionOf('queued-child')).toMatchObject({ reason: 'count_cap' });

    fixture.cap.value = 2;
    await fixture.gate.reconcile();
    await expect(child).resolves.toHaveProperty('reservationId');
  });

  // risk: disk policy integrity — failed floor settings keep the last valid threshold instead of silently lowering it.
  it('caches the last valid disk floor across invalid or unavailable settings', async() => {
    const fixture = new GateFixture({ diskFreeBytes: 2 * 1024 ** 3 });
    const { promise: waiter } = await fixture.enqueue('waiting-for-space');

    fixture.diskFloor.value = -1;
    fixture.diskFloor.fail = true;
    await fixture.gate.reconcile();
    expect(fixture.gate.positionOf('waiting-for-space')).toMatchObject({ reason: 'disk_floor' });

    fixture.diskFloor.fail = false;
    fixture.diskFloor.value = 1 * 1024 ** 3;
    await fixture.gate.reconcile();
    await expect(waiter).resolves.toHaveProperty('reservationId');
  });

  // risk: availability — unknown disk readings fail open but must be visible to the caller as a warning.
  it('admits on unknown disk status with a warning reason', async() => {
    const fixture = new GateFixture({ cap: 1, diskState: 'unknown' });
    const grant = await fixture.gate.acquire({ ownerKey: 'unknown-disk' });

    expect(grant.warningReason).toContain('VM disk free space is unknown');
  });

  // risk: stuck queue — timer reconciliation rechecks disk and wakes waiters after free space recovers.
  it('rechecks disk on the injected timer and drains recovered waiters', async() => {
    const fixture = new GateFixture({ diskFreeBytes: 2 * 1024 ** 3 });
    const { promise: waiter } = await fixture.enqueue('waiting-for-timer');
    await fixture.gate.start();
    expect(fixture.gate.positionOf('waiting-for-timer')).toMatchObject({ reason: 'disk_floor' });

    fixture.disk.status = { state: 'ok', totalBytes: 8 * 1024 ** 3, freeBytes: 4 * 1024 ** 3, percentFree: 50 };
    await fixture.timer.tick();
    await expect(waiter).resolves.toHaveProperty('reservationId');
    fixture.gate.stop();
    expect(fixture.timer.cleared).toBe(true);
  });

  // risk: cold-start safety — inventory failure cannot be mistaken for zero existing containers.
  it('does not admit ordinary work before the first successful Docker inventory', async() => {
    const fixture = new GateFixture({ cap: 24, inventoryFailureTimeoutMs: 1_000 });
    fixture.inventory.fail = true;
    const { promise: waiter } = await fixture.enqueue('cold-start');

    expect(fixture.gate.positionOf('cold-start')).toMatchObject({ reason: 'count_cap' });
    fixture.inventory.fail = false;
    await fixture.gate.reconcile();
    await expect(waiter).resolves.toHaveProperty('reservationId');
  });

  // risk: independent wait conditions — a known disk-floor wait must not expire as an inventory outage.
  it('keeps a waiter queued when inventory timeout expires but disk is known below floor', async() => {
    const fixture = new GateFixture({ diskFreeBytes: 2 * 1024 ** 3, inventoryFailureTimeoutMs: 1 });
    fixture.inventory.fail = true;
    const controller = new AbortController();
    const waiter = fixture.gate.acquire({ ownerKey: 'disk-floor-waiter', signal: controller.signal });
    await fixture.gate.reconcile();

    expect(fixture.gate.positionOf('disk-floor-waiter')).toMatchObject({ reason: 'disk_floor' });
    controller.abort();
    await expect(waiter).rejects.toMatchObject({ name: 'AbortError' });
  });

  // risk: cold-start capacity — invalid settings cannot replace the default cap of 24.
  it('uses the default cap when no valid setting has ever been read', async() => {
    const fixture = new GateFixture({ ids: Array.from({ length: 24 }, (_unused, index) => `agent-${ index }`), cap: 0 });
    await fixture.enqueue('twenty-fifth');

    expect(fixture.gate.positionOf('twenty-fifth')).toMatchObject({ reason: 'count_cap' });
  });
});
