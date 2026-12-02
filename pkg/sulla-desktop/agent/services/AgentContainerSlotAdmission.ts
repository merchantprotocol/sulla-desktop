// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';

import type { BaseThreadState } from '../nodes/Graph';
import {
  ContainerSlotGate,
  DEFAULT_AGENT_CONTAINER_CAP,
  DEFAULT_AGENT_CONTAINER_DISK_FLOOR_BYTES,
  type CapSettings,
  ContainerSlotDiskFloorDeferred,
  type ContainerSlotDiskFloorCheck,
  type DiskFloorSettings,
  type DiskFloorProbe,
  type DockerInventory,
  type SlotGrant,
} from '@pkg/backend/sullaRuntime/ContainerSlotGate';

export const AGENT_CONTAINER_SLOT_SETTINGS = {
  softCap: {
    property: 'agentContainerSoftCap',
    defaultValue: DEFAULT_AGENT_CONTAINER_CAP,
    description: 'Soft count cap for newly born agent containers. Children of a verified-live parent may exceed this count; the disk-free floor remains a hard safety limit for every birth.',
  },
  diskFloorBytes: {
    property: 'agentContainerDiskFloorBytes',
    defaultValue: DEFAULT_AGENT_CONTAINER_DISK_FLOOR_BYTES,
    description: 'Hard minimum free space on the VM data disk for every new agent container, including children.',
  },
} as const;

export interface AgentContainerSlotAdmissionDependencies {
  inventory: DockerInventory;
  capSettings: CapSettings;
  diskFloorSettings: DiskFloorSettings;
  diskProbe: DiskFloorProbe;
}

/**
 * Process-local admission and current-turn identity for the single guest Docker daemon.
 * Parent exemptions are bound to the actual in-memory state object and a live lifecycle
 * token; durable job rows and ancestry are deliberately not consulted.
 */
export class AgentContainerSlotAdmission {
  private readonly gate: ContainerSlotGate;
  private readonly lifecycleIdsByState = new WeakMap<object, string>();
  private readonly liveLifecycleIds = new Set<string>();
  private readonly reservationsByContainerId = new Map<string, string>();

  constructor(dependencies: AgentContainerSlotAdmissionDependencies) {
    this.gate = new ContainerSlotGate(
      dependencies.inventory,
      dependencies.capSettings,
      dependencies.diskFloorSettings,
      this,
      dependencies.diskProbe,
    );
  }

  isLive(lifecycleId: string): boolean {
    return this.liveLifecycleIds.has(lifecycleId);
  }

  async reconcile(): Promise<void> {
    await this.gate.reconcile();
  }

  checkDiskFloor(signal?: AbortSignal): Promise<ContainerSlotDiskFloorCheck> {
    return this.gate.checkDiskFloor(signal);
  }

  /** Check immediately before dispatch, then invoke without another asynchronous gap. */
  async dispatchWithDiskFloor<T>(
    signal: AbortSignal | undefined,
    assertCredentialsFresh: (() => void) | undefined,
    dispatch: () => T | Promise<T>,
    onUnknown?: (warning: string) => void,
  ): Promise<T> {
    await this.assertDiskFloorForDispatch(signal, assertCredentialsFresh, onUnknown);
    return await dispatch();
  }

  async assertDiskFloorForDispatch(
    signal: AbortSignal | undefined,
    assertCredentialsFresh: (() => void) | undefined,
    onUnknown?: (warning: string) => void,
  ): Promise<void> {
    const check = await this.gate.checkDiskFloor(signal);
    if (signal?.aborted) {
      const error = new Error('Agent container birth was aborted during disk-floor check');
      error.name = 'AbortError';
      throw error;
    }
    assertCredentialsFresh?.();
    if (check.warningReason) onUnknown?.(check.warningReason);
    if (check.state === 'below_floor') throw new ContainerSlotDiskFloorDeferred(check.detail ?? 'VM disk below floor');
  }

  stop(): void {
    this.gate.stop();
  }

  async acquire(
    ownerKey: string,
    state: BaseThreadState,
    signal?: AbortSignal,
    onWaiting?: (message: string) => void,
    onQueueWait?: (durationMs: number) => void,
  ): Promise<SlotGrant> {
    // Attach the waiter before awaiting the initial probe so its abort signal
    // can unlink it even when Docker or the disk probe is still pending.
    void this.gate.start().catch(() => {});
    const parentLiveLifecycleId = this.lifecycleIdsByState.get(state as object);

    return await this.gate.acquire({
      ownerKey, parentLiveLifecycleId, signal, onQueueWait,
      onWaiting: position => {
        if (position.reason === 'disk_floor') {
          onWaiting?.(`Waiting for agent container capacity: ${ position.detail ?? 'VM disk below floor' }.`);
          return;
        }
        onWaiting?.(`Waiting for agent container capacity: count cap, position ${ position.position } of ${ position.of }.`);
      },
    });
  }

  /** Refresh admission after workspace preparation, replacing the early reservation with a fresh grant. */
  async recheck(
    ownerKey: string,
    state: BaseThreadState,
    earlyGrant: SlotGrant,
    signal?: AbortSignal,
    onWaiting?: (message: string) => void,
    onQueueWait?: (durationMs: number) => void,
  ): Promise<SlotGrant> {
    const parentLiveLifecycleId = this.lifecycleIdsByState.get(state as object);
    void this.gate.start().catch(() => {});

    return await this.gate.revalidate(earlyGrant.reservationId, {
      ownerKey,
      parentLiveLifecycleId,
      signal,
      onQueueWait,
      onWaiting: position => {
        if (position.reason === 'disk_floor') {
          onWaiting?.(`Waiting for agent container capacity: ${ position.detail ?? 'VM disk below floor' }.`);
          return;
        }
        onWaiting?.(`Waiting for agent container capacity: count cap, position ${ position.position } of ${ position.of }.`);
      },
    });
  }

  async bindContainer(reservationId: string, dockerId: string): Promise<void> {
    await this.gate.bindContainer(reservationId, dockerId);
    this.reservationsByContainerId.set(dockerId, reservationId);
  }

  async release(reservationId: string): Promise<void> {
    for (const [dockerId, current] of this.reservationsByContainerId) {
      if (current === reservationId) this.reservationsByContainerId.delete(dockerId);
    }
    await this.gate.release(reservationId);
  }

  async releaseContainerReservation(dockerId: string): Promise<void> {
    const reservationId = this.reservationsByContainerId.get(dockerId);
    if (!reservationId) return;
    this.reservationsByContainerId.delete(dockerId);
    await this.gate.release(reservationId);
  }

  /** A successful removal hint only releases occupancy after the inventory sees the ID gone. */
  async notifyRemoved(dockerId: string): Promise<boolean> {
    const removed = await this.gate.notifyRemoved(dockerId);
    if (removed) this.reservationsByContainerId.delete(dockerId);

    return removed;
  }

  registerLiveLifecycle(state: BaseThreadState): string {
    const lifecycleId = crypto.randomUUID();
    const previous = this.lifecycleIdsByState.get(state as object);
    if (previous) this.liveLifecycleIds.delete(previous);
    this.lifecycleIdsByState.set(state as object, lifecycleId);
    this.liveLifecycleIds.add(lifecycleId);

    return lifecycleId;
  }

  unregisterLiveLifecycle(state: BaseThreadState, lifecycleId: string): void {
    this.liveLifecycleIds.delete(lifecycleId);
    if (this.lifecycleIdsByState.get(state as object) === lifecycleId) this.lifecycleIdsByState.delete(state as object);
  }

  status(ownerKey: string): string | undefined {
    const position = this.gate.positionOf(ownerKey);
    if (!position) return undefined;
    if (position.reason === 'disk_floor') {
      return `waiting: ${ position.detail ?? 'VM disk below floor' }`;
    }

    return `queued: position ${ position.position } of ${ position.of }`;
  }
}

/** Owns the single admission instance for this Desktop process / guest Docker daemon. */
class AgentContainerSlotAdmissionRegistry {
  private admission?: AgentContainerSlotAdmission;

  get(create?: () => AgentContainerSlotAdmission): AgentContainerSlotAdmission | undefined {
    if (!this.admission && create) this.admission = create();

    return this.admission;
  }
}

const admissionRegistry = new AgentContainerSlotAdmissionRegistry();

export function getAgentContainerSlotAdmission(
  create?: () => AgentContainerSlotAdmission,
): AgentContainerSlotAdmission | undefined {
  return admissionRegistry.get(create);
}

export function agentContainerSlotOwnerKey(jobId: string, taskIndex: number): string {
  return `${ jobId }#${ taskIndex }`;
}
