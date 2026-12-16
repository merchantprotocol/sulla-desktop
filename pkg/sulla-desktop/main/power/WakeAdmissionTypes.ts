// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface WakeAdmissionMemoryReading {
  hostAvailableBytes?: number | null;
  guestAvailableBytes?: number | null;
}

export interface WakeAdmissionMemoryPolicy {
  probe(): Promise<WakeAdmissionMemoryReading>;
}

export interface WakeAdmissionClock {
  now(): number;
}

export interface WakeAdmissionTimers {
  setTimeout(callback: () => void, milliseconds: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
}

export interface WakeAdmissionConfiguration {
  hostMemoryFloorBytes: number;
  guestMemoryFloorBytes: number;
  maxPhysicalLaunches?: number;
  maxAutomaticContainerStartsPerWindow?: number;
  automaticContainerWindowMs?: number;
  startupProtectionMs?: number;
  wakeProtectionMs?: number;
  memoryProbeIntervalMs?: number;
  memorySampleMaxAgeMs?: number;
  /** Longest a launch callback may hold a physical slot before the slot is reclaimed. */
  maxLaunchHoldMs?: number;
  /** A memory probe that has not settled by then counts as an unknown (fail-closed) reading. */
  probeTimeoutMs?: number;
}

export interface WakeAdmissionLogger {
  warn(message: string, details?: Record<string, unknown>): void;
}

export type WakeAdmissionLaunchKind = 'container' | 'model-cli';
export type WakeAdmissionPriority = 'automatic' | 'human';
export type WakeAdmissionPowerState = 'awake' | 'suspended' | 'dark-wake';
export type WakeAdmissionMemoryState = 'unknown' | 'below-floor' | 'ready';
export type WakeAdmissionWaitReason = Exclude<WakeAdmissionPowerState, 'awake'> | 'memory' | 'slot' | 'wake-rate';

export interface WakeAdmissionRequest {
  kind: WakeAdmissionLaunchKind;
  priority?: WakeAdmissionPriority;
  signal?: AbortSignal;
}

/** Starts immediately; settle after launch/provisioning, never a graph or CLI lifetime. */
export type WakeAdmissionStartCallback<T> = (signal: AbortSignal) => T | Promise<T>;

export interface WakeAdmissionReadiness {
  awake: boolean;
  powerState: WakeAdmissionPowerState;
  ready: boolean;
  waitingFor?: WakeAdmissionWaitReason;
  memory: {
    state: WakeAdmissionMemoryState;
    hostAvailableBytes?: number;
    guestAvailableBytes?: number;
    sampledAtMs?: number;
  };
}

export interface WakeAdmissionStatus extends WakeAdmissionReadiness {
  activeLaunches: number;
  maxPhysicalLaunches: number;
  queuedLaunches: number;
  automaticStartsInWindow: number;
  protectionUntilMs: number;
  maintenance: {
    defer: boolean;
    reasons: Array<'power' | 'wake-protection' | 'backlog' | 'launch-active'>;
  };
}

/** @internal Single-flight observation used only inside the admission service. */
export interface WakeAdmissionMemoryObservation {
  hostAvailableBytes?: number;
  guestAvailableBytes?: number;
  sampledAtMs: number;
  generation: number;
}

/** @internal Queued callback owns one slot from invocation through settlement. */
export interface WakeAdmissionQueuedLaunch {
  sequence: number;
  kind: WakeAdmissionLaunchKind;
  priority: WakeAdmissionPriority;
  signal: AbortSignal;
  abortListener?: () => void;
  start(signal: AbortSignal): unknown;
  resolve(value: unknown): void;
  reject(error: unknown): void;
  state: 'queued' | 'starting' | 'complete' | 'cancelled';
  slotHeld: boolean;
  holdTimer?: ReturnType<typeof setTimeout>;
}

/** @internal */
export interface WakeAdmissionSharedProbe {
  generation: number;
  promise: Promise<WakeAdmissionMemoryObservation>;
}

/** @internal Immutable defaults keep startup and wake throttling conservative. */
export const WAKE_ADMISSION_DEFAULTS = Object.freeze({
  maxPhysicalLaunches: 3,
  maxAutomaticContainerStarts: 2,
  automaticContainerWindowMs: 10_000,
  startupProtectionMs: 60_000,
  wakeProtectionMs: 60_000,
  memoryProbeIntervalMs: 1_000,
  memorySampleMaxAgeMs: 1_000,
  maxLaunchHoldMs: 90_000,
  probeTimeoutMs: 3_000,
});
