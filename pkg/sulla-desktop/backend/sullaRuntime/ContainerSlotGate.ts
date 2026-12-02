// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { DataDiskHealthParser } from './DataDiskHealthService';
import {
  DEFAULT_AGENT_CONTAINER_CAP, DEFAULT_AGENT_CONTAINER_DISK_FLOOR_BYTES, DEFAULT_CONTAINER_SLOT_RECONCILE_INTERVAL_MS,
  DEFAULT_CONTAINER_SLOT_INVENTORY_FAILURE_TIMEOUT_MS,
  SystemContainerGateTimer,
  type CapSettings, type ContainerGateTimer, type ContainerSlotPosition, type ContainerSlotRequest,
  type DiskFloorProbe, type DiskFloorSettings, type DockerInventory, type LiveParentVerifier, type SlotGrant,
} from './ContainerSlotGateContracts';
export {
  DEFAULT_AGENT_CONTAINER_CAP, DEFAULT_AGENT_CONTAINER_DISK_FLOOR_BYTES, DEFAULT_CONTAINER_SLOT_RECONCILE_INTERVAL_MS,
  DEFAULT_CONTAINER_SLOT_INVENTORY_FAILURE_TIMEOUT_MS,
  DataDiskHealthFloorProbe, SystemContainerGateTimer,
  type CapSettings, type ContainerGateTimer, type ContainerSlotBlockCode, type ContainerSlotPosition,
  type ContainerSlotRequest, type DiskFloorProbe, type DiskFloorSettings, type DockerInventory,
  type LiveParentVerifier, type SlotGrant,
} from './ContainerSlotGateContracts';
type DiskAvailability = 'available' | 'unknown' | 'below_floor';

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
  deferred:      Deferred<SlotGrant>;
  inventoryDeadlineAt: number;
  state:         'queued' | 'granted' | 'aborted' | 'failed';
  block?:        ContainerSlotPosition;
  abortHandler?: () => void;
}

/**
 * Process-local admission owner for one guest Docker daemon. The serialized queue
 * protects snapshots, reservations, and FIFO grants; it never writes durable state.
 */
export class ContainerSlotGate {
  #serial:           Promise<void> = Promise.resolve();
  #waiters:          Waiter[] = [];
  #reservations = new Map<string, Reservation>();
  #liveContainerIds = new Set<string>();
  #inventoryKnown = false;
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
      waiter.deferred.reject(this.createAbortError());
    }
  }

  async acquire(request: ContainerSlotRequest): Promise<SlotGrant> {
    if (!request.ownerKey) throw new TypeError('ownerKey is required');
    const waiter = this.createWaiter(request);

    await this.serialize(async() => {
      if (request.signal?.aborted) throw this.createAbortError();
      waiter.abortHandler = () => {
        this.removeAbortedWaiter(waiter).catch(error => console.warn('[Sulla] Agent container gate abort cleanup failed:', (error as Error)?.message));
      };
      request.signal?.addEventListener('abort', waiter.abortHandler, { once: true });
      this.#waiters.push(waiter);
      await this.refreshAndDrain();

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
      const wasPresent = this.#liveContainerIds.has(dockerId);
      const hadReservation = Array.from(this.#reservations.values()).some(reservation => reservation.dockerId === dockerId);

      await this.refreshInputs();
      const confirmedAbsent = this.#inventoryKnown && !this.#liveContainerIds.has(dockerId);
      if (confirmedAbsent) {
        for (const [reservationId, reservation] of this.#reservations) {
          if (reservation.dockerId === dockerId) this.#reservations.delete(reservationId);
        }
      }
      await this.drainWaiters();
      this.rejectExpiredInventoryWaiters();

      return confirmedAbsent && (wasPresent || hadReservation);
    });
  }

  /** Re-read inventory/settings/disk and drain eligible waiters in FIFO order. */
  async reconcile(): Promise<void> {
    await this.serialize(() => this.refreshAndDrain());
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

  private createWaiter(request: ContainerSlotRequest): Waiter {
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
      deferred: { promise, resolve: resolveWaiter, reject: rejectWaiter },
      inventoryDeadlineAt: Date.now() + this.inventoryFailureTimeoutMs,
      state: 'queued',
    };
  }

  private async removeAbortedWaiter(waiter: Waiter): Promise<void> {
    await this.serialize(async() => {
      if (waiter.state !== 'queued') return;
      this.removeWaiter(waiter);
      waiter.state = 'aborted';
      this.cleanupAbortListener(waiter);
      waiter.deferred.reject(this.createAbortError());
      await this.refreshAndDrain();
    });
  }

  private async refreshAndDrain(): Promise<void> {
    await this.refreshInputs();
    await this.drainWaiters();
    this.rejectExpiredInventoryWaiters();
  }

  private rejectExpiredInventoryWaiters(): void {
    if (this.#inventoryKnown) return;
    const error = new Error('Agent container inventory is unavailable; Docker must be reachable before a container can start.');

    for (const waiter of [...this.#waiters]) {
      if (Date.now() < waiter.inventoryDeadlineAt) continue;
      this.removeWaiter(waiter);
      waiter.state = 'failed';
      this.cleanupAbortListener(waiter);
      waiter.deferred.reject(error);
    }
  }

  private async refreshInputs(): Promise<void> {
    const [containerIds, rawCap, rawDiskFloorBytes, diskStatus] = await Promise.all([
      this.listInventoryWithRetry(),
      this.capSettings.readCap().catch(() => undefined),
      this.diskFloorSettings.readFloorBytes().catch(() => undefined),
      this.diskProbe.read().catch(() => DataDiskHealthParser.unknown()),
    ]);

    if (Array.isArray(containerIds) && containerIds.every(id => typeof id === 'string' && id.length > 0)) {
      this.#liveContainerIds = new Set(containerIds);
      this.#inventoryKnown = true;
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
        waiter.deferred.reject(this.createAbortError());
        continue;
      }

      let exempt = this.isVerifiedLiveChild(waiter.request.parentLiveLifecycleId);

      // The lifecycle verifier is in-memory and synchronous, so the liveness
      // check remains adjacent to the admission decision.
      if (waiter.request.signal?.aborted) {
        this.removeWaiter(waiter);
        waiter.state = 'aborted';
        this.cleanupAbortListener(waiter);
        waiter.deferred.reject(this.createAbortError());
        continue;
      }

      const blocked = this.blockReason(exempt);
      if (blocked) {
        // A verified-live parent must be able to start its child at a full pool
        // even if an ordinary waiter arrived first. Keep FIFO for ordinary work,
        // but let the first currently-live child bypass a count-only block.
        const bypassIndex = blocked.reason === 'count_cap'
          ? this.#waiters.findIndex((candidate, index) => index > 0
            && !candidate.request.signal?.aborted
            && this.isVerifiedLiveChild(candidate.request.parentLiveLifecycleId))
          : -1;
        if (bypassIndex >= 0) {
          waiter = this.#waiters[bypassIndex];
          exempt = this.isVerifiedLiveChild(waiter.request.parentLiveLifecycleId);
          if (waiter.request.signal?.aborted || !exempt || this.blockReason(exempt)) continue;
        } else {
          for (const remaining of this.#waiters) remaining.block = blocked;

          return;
        }
      }

      // This final check is adjacent to reservation creation: a canceled waiter never steals a grant.
      if (waiter.request.signal?.aborted) {
        this.removeWaiter(waiter);
        waiter.state = 'aborted';
        this.cleanupAbortListener(waiter);
        waiter.deferred.reject(this.createAbortError());
        continue;
      }
      this.removeWaiter(waiter);
      waiter.state = 'granted';
      this.cleanupAbortListener(waiter);
      const reservationId = `agent-slot-${ ++this.#nextReservationId }`;

      this.#reservations.set(reservationId, {});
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

  private blockReason(exempt: boolean): ContainerSlotPosition | undefined {
    if (this.#diskAvailability === 'below_floor') {
      return { position: 0, of: this.#waiters.length, reason: 'disk_floor', detail: this.#diskBlockDetail };
    }
    if (!this.#inventoryKnown || (!exempt && this.occupancy() >= this.#cap)) {
      return {
        position: 0,
        of:       this.#waiters.length,
        reason:   'count_cap',
        ...(!this.#inventoryKnown ? { detail: 'Agent container inventory is unavailable.' } : {}),
      };
    }

    return undefined;
  }

  private occupancy(): number {
    const unmatchedReservations = Array.from(this.#reservations.values()).filter(reservation =>
      !reservation.dockerId || !this.#liveContainerIds.has(reservation.dockerId),
    ).length;

    return this.#liveContainerIds.size + unmatchedReservations;
  }

  private removeWaiter(waiter: Waiter): void {
    const index = this.#waiters.indexOf(waiter);
    if (index >= 0) this.#waiters.splice(index, 1);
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
