// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DataDiskHealthService, DataDiskHealthStatus } from './DataDiskHealthService';

export const DEFAULT_AGENT_CONTAINER_CAP = 24;
export const DEFAULT_AGENT_CONTAINER_DISK_FLOOR_BYTES = 3 * 1024 ** 3;
export const DEFAULT_CONTAINER_SLOT_RECONCILE_INTERVAL_MS = 5_000;
export const DEFAULT_CONTAINER_SLOT_INVENTORY_FAILURE_TIMEOUT_MS = 15_000;

export interface DockerInventory {
  /** IDs of distinct live containers carrying com.sulla.workload=agent. */
  listAgentContainerIds(): Promise<readonly string[]>;
}

export interface CapSettings {
  readCap(): Promise<unknown>;
}

export interface DiskFloorSettings {
  readFloorBytes(): Promise<unknown>;
}

export interface LiveParentVerifier {
  /** Current in-memory lifecycle identity; synchronous so the check is adjacent to admission. */
  isLive(lifecycleId: string): boolean;
}

export interface DiskFloorProbe {
  read(): Promise<DataDiskHealthStatus>;
}

export interface ContainerGateTimer {
  setInterval(callback: () => Promise<void>, intervalMs: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface ContainerSlotRequest {
  ownerKey:               string;
  parentLiveLifecycleId?: string;
  signal?:                AbortSignal;
  onWaiting?:             (position: ContainerSlotPosition) => void;
  onQueueWait?:            (durationMs: number) => void;
}

export interface SlotGrant {
  reservationId:  string;
  /** Set when free space was unknown and admission therefore failed open. */
  warningReason?: string;
}

export type ContainerSlotBlockCode = 'count_cap' | 'disk_floor';

export interface ContainerSlotPosition {
  position: number;
  of:       number;
  reason:   ContainerSlotBlockCode;
  detail?:  string;
}

export interface ContainerSlotDiskFloorCheck {
  state: 'available' | 'unknown' | 'below_floor';
  freeBytes: number | null;
  floorBytes: number;
  detail?: string;
  warningReason?: string;
}

/** A launch attempt must re-enter admission rather than retrying a side effect while disk is below floor. */
export class ContainerSlotDiskFloorDeferred extends Error {
  readonly code = 'AGENT_CONTAINER_DISK_FLOOR_DEFERRED';

  constructor(readonly detail: string) {
    super(`Agent container birth deferred: ${ detail }`);
    this.name = 'ContainerSlotDiskFloorDeferred';
  }
}

/** Adapts the existing VM data-disk health reader without coupling the gate to its executor. */
export class DataDiskHealthFloorProbe implements DiskFloorProbe {
  constructor(private readonly health: Pick<DataDiskHealthService, 'read'>) {}

  read(): Promise<DataDiskHealthStatus> {
    return this.health.read();
  }
}

/** The default timer owns only this gate's reconcile callback. */
export class SystemContainerGateTimer implements ContainerGateTimer {
  setInterval(callback: () => Promise<void>, intervalMs: number): unknown {
    const handle = globalThis.setInterval(() => {
      callback().catch(error => console.warn('[Sulla] Agent container gate reconcile failed:', (error as Error)?.message));
    }, intervalMs);

    if (typeof handle === 'object' && handle !== null && 'unref' in handle) {
      (handle as { unref?: () => void }).unref?.();
    }

    return handle;
  }

  clearInterval(handle: unknown): void {
    globalThis.clearInterval(handle as ReturnType<typeof globalThis.setInterval>);
  }
}
