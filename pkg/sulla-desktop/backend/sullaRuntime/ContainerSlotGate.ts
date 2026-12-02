// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { DataDiskHealthParser } from './DataDiskHealthService';
import {
  DEFAULT_AGENT_CONTAINER_CAP, DEFAULT_AGENT_CONTAINER_DISK_FLOOR_BYTES, DEFAULT_CONTAINER_SLOT_RECONCILE_INTERVAL_MS,
  DEFAULT_CONTAINER_SLOT_INVENTORY_FAILURE_TIMEOUT_MS,
  SystemContainerGateTimer,
  type CapSettings, type ContainerGateTimer, type ContainerSlotDiskFloorCheck, type ContainerSlotPosition, type ContainerSlotRequest,
  type DiskFloorProbe, type DiskFloorSettings, type DockerInventory, type LiveParentVerifier, type SlotGrant,
} from './ContainerSlotGateContracts';
export {
  DEFAULT_AGENT_CONTAINER_CAP, DEFAULT_AGENT_CONTAINER_DISK_FLOOR_BYTES, DEFAULT_CONTAINER_SLOT_RECONCILE_INTERVAL_MS,
  DEFAULT_CONTAINER_SLOT_INVENTORY_FAILURE_TIMEOUT_MS, ContainerSlotDiskFloorDeferred,
  DataDiskHealthFloorProbe, SystemContainerGateTimer,
  type CapSettings, type ContainerGateTimer, type ContainerSlotBlockCode, type ContainerSlotPosition,
  type ContainerSlotDiskFloorCheck, type ContainerSlotRequest, type DiskFloorProbe, type DiskFloorSettings, type DockerInventory,
  type LiveParentVerifier, type SlotGrant,
} from './ContainerSlotGateContracts';
type DiskAvailability = 'available' | 'unknown' | 'below_floor';
const DEFAULT_SETTINGS_READ_TIMEOUT_MS = 1_000;
const DEFAULT_DISK_FLOOR_CHECK_TIMEOUT_MS = 5_000;

interface Reservation {
  dockerId?: string;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

interface Waiter {
  request:       ContainerSlotRequest;
  reservationId?: string;
  deferred:      Deferred<SlotGrant>;
  queuedAtMs:    number;
  inventoryDeadlineAt: number;
  state:         'queued' | 'granted' | 'aborted' | 'failed';
  block?:        ContainerSlotPosition;
  abortHandler?: () => void;
  queueWaitNotified: boolean;
}

/**
 * Process-local admission owner for one guest Docker daemon. The serialized queue
 * protects snapshots, reservations, and FIFO grants; it never writes durable state.
 */
export class ContainerSlotGate {
  #serial:           Promise<void> = Promise.resolve();
  #reconcileInFlight?: Promise<void>;
  #waiters:          Waiter[] = [];
  #reservations = new Map<string, Reservation>();
  #liveContainerIds = new Set<string>();
  #inventoryFresh = false;
  #cap = DEFAULT_AGENT_CONTAINER_CAP;
  #diskFloorBytes = DEFAULT_AGENT_CONTAINER_DISK_FLOOR_BYTES;
  #diskAvailability: DiskAvailability = 'unknown';
  #diskBlockDetail?: string;
  #started = false;
  #timerHandle?:     unknown;
  #nextReservationId = 0;

  constructor(
    private readonly inventory: DockerInventory,
    private readonly capSettings: CapSettings,
    private readonly diskFloorSettings: DiskFloorSettings,
    private readonly parentVerifier: LiveParentVerifier,
    private readonly diskProbe: DiskFloorProbe,
    private readonly timer: ContainerGateTimer = new SystemContainerGateTimer(),
    private readonly reconcileIntervalMs = DEFAULT_CONTAINER_SLOT_RECONCILE_INTERVAL_MS,
    private readonly inventoryFailureTimeoutMs = DEFAULT_CONTAINER_SLOT_INVENTORY_FAILURE_TIMEOUT_MS,
    private readonly settingsReadTimeoutMs = DEFAULT_SETTINGS_READ_TIMEOUT_MS,
    private readonly diskFloorCheckTimeoutMs = DEFAULT_DISK_FLOOR_CHECK_TIMEOUT_MS,
  ) {}

  /** Start the periodic reconcile loop and immediately refresh the process-local snapshot. */
  async start(): Promise<void> {
    if (this.#started) return;
    this.#started = true;
    this.#timerHandle = this.timer.setInterval(() => this.reconcile(), this.reconcileIntervalMs);
    await this.reconcile();
  }

  stop(): void {
    if (this.#started) {
      this.#started = false;
      this.timer.clearInterval(this.#timerHandle);
      this.#timerHandle = undefined;
    }
    for (const waiter of this.#waiters.splice(0)) {
      waiter.state = 'aborted';
      this.cleanupAbortListener(waiter);
      this.notifyQueueWait(waiter);
      waiter.deferred.reject(this.createAbortError());
    }
  }

  acquire(request: ContainerSlotRequest): Promise<SlotGrant> {
    if (!request.ownerKey) return Promise.reject(new TypeError('ownerKey is required'));
    const waiter = this.createWaiter(request);
    waiter.abortHandler = () => this.removeAbortedWaiter(waiter);
    if (request.signal?.aborted) {
      this.removeAbortedWaiter(waiter);
      return waiter.deferred.promise;
    }
    request.signal?.addEventListener('abort', waiter.abortHandler, { once: true });

    // Return the caller's promise immediately. A prior slow inventory probe
    // must not keep this caller's abort from unlinking its own waiter.
    void this.serialize(async() => {
      if (waiter.state !== 'queued') return;
      this.#waiters.push(waiter);
      await this.refreshAndDrain();
    }).catch(error => {
      if (waiter.state !== 'queued') return;
      this.removeWaiter(waiter);
      waiter.state = 'failed';
      this.cleanupAbortListener(waiter);
      this.notifyQueueWait(waiter);
      waiter.deferred.reject(error);
    });

    return waiter.deferred.promise;
  }

  /** Revalidate a prepared birth without releasing its grant or losing its FIFO priority. */
  revalidate(reservationId: string, request: ContainerSlotRequest): Promise<SlotGrant> {
    if (!request.ownerKey) return Promise.reject(new TypeError('ownerKey is required'));
    const waiter = this.createWaiter(request, reservationId);
    waiter.abortHandler = () => this.removeAbortedWaiter(waiter);
    if (request.signal?.aborted) {
      this.removeAbortedWaiter(waiter);
      return waiter.deferred.promise;
    }
    request.signal?.addEventListener('abort', waiter.abortHandler, { once: true });

    void this.serialize(async() => {
      if (waiter.state !== 'queued') return;
      if (!this.#reservations.has(reservationId)) {
        waiter.state = 'failed';
        this.cleanupAbortListener(waiter);
        waiter.deferred.reject(new Error(`Unknown or released container reservation: ${ reservationId }`));
        return;
      }
      // The caller already owns a slot; insert it ahead of queued births while
      // retaining that reservation, so workspace preparation cannot lose FIFO.
      this.#waiters.unshift(waiter);
      await this.refreshAndDrain();
    }).catch(error => {
      if (waiter.state !== 'queued') return;
      this.removeWaiter(waiter);
      waiter.state = 'failed';
      this.cleanupAbortListener(waiter);
      this.notifyQueueWait(waiter);
      waiter.deferred.reject(error);
    });

    return waiter.deferred.promise;
  }

  /** Bind a granted slot to its Docker ID exactly once; the inventory later replaces its reservation count. */
  async bindContainer(reservationId: string, dockerId: string): Promise<void> {
    await this.serialize(() => {
      const reservation = this.#reservations.get(reservationId);

      if (!reservation) throw new Error(`Unknown or released container reservation: ${ reservationId }`);
      if (reservation.dockerId) throw new Error(`Container reservation is already bound: ${ reservationId }`);
      if (!dockerId.trim()) throw new TypeError('dockerId is required');
      reservation.dockerId = dockerId;
    });
  }

  /** Release a reservation after container creation or start fails. */
  async release(reservationId: string): Promise<void> {
    await this.serialize(async() => {
      this.#reservations.delete(reservationId);
      await this.refreshAndDrain();
    });
  }

  /** A removal notification is only a hint; a successful inventory must verify disappearance. */
  async notifyRemoved(dockerId: string): Promise<boolean> {
    return this.serialize(async() => {
      await this.refreshInputs();
      const confirmedAbsent = this.#inventoryFresh && !this.#liveContainerIds.has(dockerId);
      if (confirmedAbsent) {
        for (const [reservationId, reservation] of this.#reservations) {
          if (reservation.dockerId === dockerId) this.#reservations.delete(reservationId);
        }
      }
      await this.drainWaiters();
      this.rejectExpiredInventoryWaiters();

      return confirmedAbsent;
    });
  }

  /** Re-read inventory/settings/disk and drain eligible waiters in FIFO order. */
  reconcile(): Promise<void> {
    if (!this.#reconcileInFlight) {
      const tracked = this.serialize(() => this.refreshAndDrain()).finally(() => {
        if (this.#reconcileInFlight === tracked) this.#reconcileInFlight = undefined;
      });
      this.#reconcileInFlight = tracked;
    }

    return this.#reconcileInFlight;
  }

  /** Fresh bounded disk-only check for a dispatch edge; it deliberately keeps the caller's count grant untouched. */
  async checkDiskFloor(signal?: AbortSignal): Promise<ContainerSlotDiskFloorCheck> {
    if (signal?.aborted) throw this.createAbortError();
    const read = Promise.all([
      this.readSettingWithTimeout(() => this.diskFloorSettings.readFloorBytes()),
      this.diskProbe.read().catch(() => DataDiskHealthParser.unknown()),
    ] as const);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let abortHandler: (() => void) | undefined;
    let timedOut = false;
    const result = await new Promise<Awaited<typeof read> | undefined>((resolve, reject) => {
      let settled = false;
      const finish = (value?: Awaited<typeof read>) => {
        if (settled) return;
        settled = true;
        if (timeout) clearTimeout(timeout);
        if (abortHandler) signal?.removeEventListener('abort', abortHandler);
        resolve(value);
      };
      abortHandler = () => {
        if (settled) return;
        settled = true;
        if (timeout) clearTimeout(timeout);
        signal?.removeEventListener('abort', abortHandler);
        reject(this.createAbortError());
      };
      timeout = setTimeout(() => {
        timedOut = true;
        finish();
      }, this.diskFloorCheckTimeoutMs);
      if (typeof timeout === 'object' && timeout !== null && 'unref' in timeout) {
        (timeout as { unref?: () => void }).unref?.();
      }
      signal?.addEventListener('abort', abortHandler, { once: true });
      if (signal?.aborted) {
        abortHandler();
        return;
      }
      read.then(value => finish(value), error => {
        if (settled) return;
        settled = true;
        if (timeout) clearTimeout(timeout);
        if (abortHandler) signal?.removeEventListener('abort', abortHandler);
        reject(error);
      });
    });
    if (signal?.aborted) throw this.createAbortError();

    const [rawFloorBytes, status] = result ?? [undefined, DataDiskHealthParser.unknown()];
    const floorBytes = Number.isSafeInteger(rawFloorBytes) && (rawFloorBytes as number) >= 0
      ? rawFloorBytes as number
      : this.#diskFloorBytes;
    if (timedOut || status.state === 'unknown' || !Number.isSafeInteger(status.freeBytes) || status.freeBytes === null) {
      return {
        state: 'unknown', freeBytes: null, floorBytes,
        warningReason: timedOut
          ? `VM disk free space could not be checked within ${ this.diskFloorCheckTimeoutMs }ms; admission allowed fail-open.`
          : 'VM disk free space is unknown; admission allowed fail-open.',
      };
    }
    if (status.freeBytes < floorBytes) {
      return {
        state: 'below_floor', freeBytes: status.freeBytes, floorBytes,
        detail: `VM disk below floor (${ (status.freeBytes / 1024 ** 3).toFixed(2) } GB free)`,
      };
    }

    return { state: 'available', freeBytes: status.freeBytes, floorBytes };
  }

  /** Returns the first queued position for an owner, or undefined after it has a grant. */
  positionOf(ownerKey: string): ContainerSlotPosition | undefined {
    const index = this.#waiters.findIndex(waiter => waiter.request.ownerKey === ownerKey && waiter.state === 'queued');

    if (index < 0) return undefined;
    const waiter = this.#waiters[index];
    const block = waiter.block;

    return {
      position: index + 1,
      of:       this.#waiters.length,
      reason:   block?.reason ?? 'count_cap',
      ...(block?.detail ? { detail: block.detail } : {}),
    };
  }

  private createWaiter(request: ContainerSlotRequest, reservationId?: string): Waiter {
    let resolveWaiter!: (grant: SlotGrant) => void;
    let rejectWaiter!: (reason: unknown) => void;
    const promise = new Promise<SlotGrant>((resolve, reject) => {
      resolveWaiter = resolve;
      rejectWaiter = reject;
    });
    // The serialized inventory probe can outlast the caller's first await.
    // Attach an internal observer so a bounded inventory-timeout rejection
    // cannot become an unhandled rejection before acquire returns it.
    void promise.catch(() => {});

    return {
      request,
      reservationId,
      deferred: { promise, resolve: resolveWaiter, reject: rejectWaiter },
      queuedAtMs: Date.now(),
      inventoryDeadlineAt: Date.now() + this.inventoryFailureTimeoutMs,
      state: 'queued',
      queueWaitNotified: false,
    };
  }

  private async removeAbortedWaiter(waiter: Waiter): Promise<void> {
    if (waiter.state !== 'queued') return;
    this.removeWaiter(waiter);
    waiter.state = 'aborted';
    this.cleanupAbortListener(waiter);
    this.notifyQueueWait(waiter);
    waiter.deferred.reject(this.createAbortError());
  }

  private async refreshAndDrain(): Promise<void> {
    await this.refreshInputs();
    await this.drainWaiters();
    this.rejectExpiredInventoryWaiters();
  }

  private rejectExpiredInventoryWaiters(): void {
    // Disk pressure is an independent, known wait condition. Do not turn that
    // wait into an inventory error merely because Docker is still unavailable.
    if (this.#inventoryFresh || this.#diskAvailability === 'below_floor') return;
    const error = new Error('Agent container inventory is unavailable; Docker must be reachable before a container can start.');

    for (const waiter of [...this.#waiters]) {
      if (Date.now() < waiter.inventoryDeadlineAt) continue;
      this.removeWaiter(waiter);
      waiter.state = 'failed';
      this.cleanupAbortListener(waiter);
      this.notifyQueueWait(waiter);
      waiter.deferred.reject(error);
    }
  }

  private async refreshInputs(): Promise<void> {
    // Keep the last successful ID set for occupancy, but never use it as proof
    // that current capacity or a removal is safe after a failed refresh.
    this.#inventoryFresh = false;
    const [containerIds, rawCap, rawDiskFloorBytes, diskStatus] = await Promise.all([
      this.listInventoryWithRetry(),
      this.readSettingWithTimeout(() => this.capSettings.readCap()),
      this.readSettingWithTimeout(() => this.diskFloorSettings.readFloorBytes()),
      this.diskProbe.read().catch(() => DataDiskHealthParser.unknown()),
    ]);

    if (Array.isArray(containerIds) && containerIds.every(id => typeof id === 'string' && id.length > 0)) {
      this.#liveContainerIds = new Set(containerIds);
      this.#inventoryFresh = true;
      // An observed Docker ID now represents occupancy itself; discard the matching reservation.
      for (const [reservationId, reservation] of this.#reservations) {
        if (reservation.dockerId && this.#liveContainerIds.has(reservation.dockerId)) {
          this.#reservations.delete(reservationId);
        }
      }
    }

    if (Number.isSafeInteger(rawCap) && (rawCap as number) >= 1) this.#cap = rawCap as number;
    if (Number.isSafeInteger(rawDiskFloorBytes) && (rawDiskFloorBytes as number) >= 0) {
      this.#diskFloorBytes = rawDiskFloorBytes as number;
    }

    if (diskStatus.state === 'unknown' || !Number.isSafeInteger(diskStatus.freeBytes) || diskStatus.freeBytes === null) {
      this.#diskAvailability = 'unknown';
      this.#diskBlockDetail = undefined;
    } else if (diskStatus.freeBytes < this.#diskFloorBytes) {
      this.#diskAvailability = 'below_floor';
      this.#diskBlockDetail = `VM disk below floor (${ (diskStatus.freeBytes / 1024 ** 3).toFixed(2) } GB free)`;
    } else {
      this.#diskAvailability = 'available';
      this.#diskBlockDetail = undefined;
    }
  }

  private async readSettingWithTimeout(read: () => Promise<unknown>): Promise<unknown> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.resolve().then(read),
        new Promise<undefined>(resolve => {
          timeout = setTimeout(() => resolve(undefined), this.settingsReadTimeoutMs);
          if (typeof timeout === 'object' && timeout !== null && 'unref' in timeout) {
            (timeout as { unref?: () => void }).unref?.();
          }
        }),
      ]);
    } catch {
      return undefined;
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  private async listInventoryWithRetry(): Promise<readonly string[] | undefined> {
    let delayMs = 100;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await this.inventory.listAgentContainerIds();
      } catch {
        if (attempt < 2) {
          await new Promise(resolve => setTimeout(resolve, delayMs));
          delayMs *= 2;
        }
      }
    }

    return undefined;
  }

  private async drainWaiters(): Promise<void> {
    while (this.#waiters.length > 0) {
      let waiter = this.#waiters[0];

      if (waiter.request.signal?.aborted) {
        this.removeWaiter(waiter);
        waiter.state = 'aborted';
        this.cleanupAbortListener(waiter);
        this.notifyQueueWait(waiter);
        waiter.deferred.reject(this.createAbortError());
        continue;
      }

      if (!this.#inventoryFresh) {
        const blocked = this.blockReason(false, waiter.reservationId);
        if (blocked) this.setWaiterBlocks(blocked);

        return;
      }

      let exempt = this.isVerifiedLiveChild(waiter.request.parentLiveLifecycleId);

      // The lifecycle verifier is in-memory and synchronous, so the liveness
      // check remains adjacent to the admission decision.
      if (waiter.request.signal?.aborted) {
        this.removeWaiter(waiter);
        waiter.state = 'aborted';
        this.cleanupAbortListener(waiter);
        this.notifyQueueWait(waiter);
        waiter.deferred.reject(this.createAbortError());
        continue;
      }

      const blocked = this.blockReason(exempt, waiter.reservationId);
      if (blocked) {
        // A verified-live parent must be able to start its child at a full pool
        // even if an ordinary waiter arrived first. Inventory freshness is a
        // separate hard block; the exemption is count-only and cannot bypass it.
        const bypassIndex = this.#inventoryFresh && blocked.reason === 'count_cap'
          ? this.#waiters.findIndex((candidate, index) => index > 0
            && !candidate.request.signal?.aborted
            && this.isVerifiedLiveChild(candidate.request.parentLiveLifecycleId))
          : -1;
        if (bypassIndex >= 0) {
          waiter = this.#waiters[bypassIndex];
          exempt = this.isVerifiedLiveChild(waiter.request.parentLiveLifecycleId);
          if (waiter.request.signal?.aborted || !exempt || this.blockReason(exempt, waiter.reservationId)) continue;
        } else {
          this.setWaiterBlocks(blocked);

          return;
        }
      }

      // This final check is adjacent to reservation creation: a canceled waiter never steals a grant.
      if (waiter.request.signal?.aborted) {
        this.removeWaiter(waiter);
        waiter.state = 'aborted';
        this.cleanupAbortListener(waiter);
        this.notifyQueueWait(waiter);
        waiter.deferred.reject(this.createAbortError());
        continue;
      }
      this.removeWaiter(waiter);
      waiter.state = 'granted';
      this.cleanupAbortListener(waiter);
      this.notifyQueueWait(waiter);
      const reservationId = waiter.reservationId ?? `agent-slot-${ ++this.#nextReservationId }`;
      if (waiter.reservationId && !this.#reservations.has(waiter.reservationId)) {
        waiter.state = 'failed';
        waiter.deferred.reject(new Error(`Unknown or released container reservation: ${ waiter.reservationId }`));
        continue;
      }
      if (!waiter.reservationId) this.#reservations.set(reservationId, {});
      waiter.deferred.resolve({
        reservationId,
        ...(this.#diskAvailability === 'unknown'
          ? { warningReason: 'VM disk free space is unknown; admission allowed fail-open.' }
          : {}),
      });
    }
  }

  private isVerifiedLiveChild(parentLiveLifecycleId?: string): boolean {
    if (!parentLiveLifecycleId) return false;
    try {
      return this.parentVerifier.isLive(parentLiveLifecycleId);
    } catch {
      return false;
    }
  }

  private blockReason(exempt: boolean, excludingReservationId?: string): ContainerSlotPosition | undefined {
    if (this.#diskAvailability === 'below_floor') {
      return { position: 0, of: this.#waiters.length, reason: 'disk_floor', detail: this.#diskBlockDetail };
    }
    // A prepared birth already owns a count grant. Cap decreases only stop
    // future grants; revalidation still requires current inventory and disk.
    const retainedGrant = excludingReservationId !== undefined && this.#reservations.has(excludingReservationId);
    if (!this.#inventoryFresh || (!exempt && !retainedGrant && this.occupancy(excludingReservationId) >= this.#cap)) {
      return {
        position: 0,
        of:       this.#waiters.length,
        reason:   'count_cap',
        ...(!this.#inventoryFresh ? { detail: 'Agent container inventory is unavailable or stale.' } : {}),
      };
    }

    return undefined;
  }

  private occupancy(excludingReservationId?: string): number {
    const unmatchedReservations = Array.from(this.#reservations.entries()).filter(([reservationId, reservation]) =>
      reservationId !== excludingReservationId && (!reservation.dockerId || !this.#liveContainerIds.has(reservation.dockerId)),
    ).length;

    return this.#liveContainerIds.size + unmatchedReservations;
  }

  private removeWaiter(waiter: Waiter): void {
    const index = this.#waiters.indexOf(waiter);
    if (index >= 0) this.#waiters.splice(index, 1);
  }

  private setWaiterBlocks(blocked: ContainerSlotPosition): void {
    const count = this.#waiters.length;
    this.#waiters.forEach((waiter, index) => {
      const position = { ...blocked, position: index + 1, of: count };
      const previous = waiter.block;
      if (previous?.position === position.position && previous.of === position.of && previous.reason === position.reason && previous.detail === position.detail) return;
      waiter.block = position;
      try { waiter.request.onWaiting?.(position) } catch { /* progress callbacks cannot break admission */ }
    });
  }

  private notifyQueueWait(waiter: Waiter): void {
    if (waiter.queueWaitNotified) return;
    waiter.queueWaitNotified = true;
    try { waiter.request.onQueueWait?.(Math.max(0, Date.now() - waiter.queuedAtMs)) } catch { /* accounting callbacks cannot break admission */ }
  }

  private cleanupAbortListener(waiter: Waiter): void {
    if (waiter.abortHandler) waiter.request.signal?.removeEventListener('abort', waiter.abortHandler);
    waiter.abortHandler = undefined;
  }

  private createAbortError(): Error {
    const error = new Error('Container slot request was aborted');
    error.name = 'AbortError';

    return error;
  }

  private serialize<T>(operation: () => Promise<T> | T): Promise<T> {
    const result = this.#serial.then(() => operation(), () => operation());
    this.#serial = result.then(() => undefined, () => undefined);

    return result;
  }
}
