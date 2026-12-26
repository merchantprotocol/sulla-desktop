// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface WakeAdmissionClock {
  now(): number;
}

export interface WakeAdmissionTimers {
  setTimeout(callback: () => void, milliseconds: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
}

/**
 * Background pacing knobs for the one drainer. By default background starts drain on
 * memory alone: the next queued start is admitted whenever the drainer's one memory
 * reading shows headroom above vmMemoryFloorBytes. Concurrency and rate limits are off
 * by default and nothing caps the total number of running agents. Each pacing limit
 * (maxPhysicalLaunches, maxAutomaticContainerStartsPerWindow, automaticContainerWindowMs,
 * startupProtectionMs, wakeProtectionMs) is disabled by 0 or Infinity.
 */
export interface WakeAdmissionConfiguration {
  maxPhysicalLaunches?: number;
  maxAutomaticContainerStartsPerWindow?: number;
  automaticContainerWindowMs?: number;
  startupProtectionMs?: number;
  wakeProtectionMs?: number;
  /** Longest a launch callback may hold a physical slot before the slot is reclaimed. */
  maxLaunchHoldMs?: number;
  /**
   * Memory set aside for each background start still in flight, subtracted from the
   * one cached reading before it is compared to the floor. 0 disables the reservation.
   */
  inFlightStartReservationBytes?: number;
}

export interface WakeAdmissionLogger {
  warn(message: string, details?: Record<string, unknown>): void;
}

export type WakeAdmissionMemoryReadResult =
  | { status: 'available'; availableBytes: number; ageMs: number }
  | { status: 'unavailable'; reason: string };

/** VM-only memory observation used before admitting a physical start. */
export interface WakeAdmissionMemoryProbe {
  read(signal?: AbortSignal): Promise<WakeAdmissionMemoryReadResult>;
}

export type WakeAdmissionLaunchKind = 'container' | 'model-cli';
export type WakeAdmissionPriority = 'automatic' | 'human';
export type WakeAdmissionPowerState = 'awake' | 'suspended' | 'dark-wake';
export type WakeAdmissionWaitReason = Exclude<WakeAdmissionPowerState, 'awake'> | 'slot' | 'wake-rate' | 'memory';
export type WakeAdmissionMemoryWaitReason = 'memory_low' | 'memory_unreadable';

export interface WakeAdmissionRequest {
  kind: WakeAdmissionLaunchKind;
  priority?: WakeAdmissionPriority;
  signal?: AbortSignal;
  /**
   * Job or thread identity. An automatic start whose key is already queued joins that
   * entry instead of adding a second one; each joined caller still runs its own start
   * inside the entry's one slot.
   */
  key?: string;
  onMemoryWait?: (waiting: boolean, reason?: WakeAdmissionMemoryWaitReason) => void;
}

/** Starts immediately; settle after launch/provisioning, never a graph or CLI lifetime. */
export type WakeAdmissionStartCallback<T> = (signal: AbortSignal) => T | Promise<T>;

export interface WakeAdmissionReadiness {
  awake: boolean;
  powerState: WakeAdmissionPowerState;
  ready: boolean;
  waitingFor?: WakeAdmissionWaitReason;
}

export interface WakeAdmissionStatus extends WakeAdmissionReadiness {
  memoryWaitReason?: WakeAdmissionMemoryWaitReason;
  activeLaunches: number;
  maxPhysicalLaunches: number;
  queuedLaunches: number;
  automaticStartsInWindow: number;
  protectionUntilMs: number;
  maintenance: {
    defer: boolean;
    reasons: Array<'power' | 'wake-protection' | 'backlog' | 'launch-active' | 'memory'>;
  };
}

/**
 * @internal Immutable drainer defaults. Memory headroom is the only default gate:
 * concurrency and rate limits are off (Infinity) so the queue never becomes a fleet cap.
 * The protection windows only defer maintenance and scope an opt-in rate window.
 */
export const WAKE_ADMISSION_DEFAULTS = Object.freeze({
  /** Concurrent physical starts; Infinity (default) or 0 = unlimited. */
  maxPhysicalLaunches: Number.POSITIVE_INFINITY,
  /** Background starts per rolling automaticContainerWindowMs; Infinity (default) or 0 = no rate window. */
  maxAutomaticContainerStarts: Number.POSITIVE_INFINITY,
  automaticContainerWindowMs: 10_000,
  vmMemoryFloorBytes: 500 * 1024 * 1024,
  /**
   * Reserved per in-flight background start, so a burst admitted on one cached reading
   * cannot all start at once. Not a count cap: the reservation is released when the
   * start settles (or its slot is reclaimed) and the queue re-checks memory. 0 disables it.
   */
  inFlightStartReservationBytes: 400 * 1024 * 1024,
  memoryProbeTimeoutMs: 3_000,
  startupProtectionMs: 60_000,
  wakeProtectionMs: 60_000,
  maxLaunchHoldMs: 90_000,
  /** Continuously unreadable VM memory stops holding background starts after this long. */
  memoryUnreadableAdmitAfterMs: 30_000,
});

/**
 * A start that was cancelled (Stop, a superseding run, or app shutdown) before or
 * while it waited for admission. Cancellation is not a failure: callers end the run
 * as cancelled and never show this to a person. The message is deliberately neutral
 * so no gate wording can reach a chat even if a caller prints it.
 */
export class WakeAdmissionCancelledError extends Error {
  static readonly MESSAGE = 'Start was cancelled.';

  constructor(readonly cancelReason: 'aborted' | 'shutdown', readonly signalReason?: unknown) {
    super(WakeAdmissionCancelledError.MESSAGE);
    this.name = 'AbortError';
  }
}
