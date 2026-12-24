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

export interface WakeAdmissionConfiguration {
  maxPhysicalLaunches?: number;
  maxAutomaticContainerStartsPerWindow?: number;
  automaticContainerWindowMs?: number;
  startupProtectionMs?: number;
  wakeProtectionMs?: number;
  /** Longest a launch callback may hold a physical slot before the slot is reclaimed. */
  maxLaunchHoldMs?: number;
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

/** @internal Queued callback owns one slot from invocation through settlement. */
export interface WakeAdmissionQueuedLaunch {
  sequence: number;
  kind: WakeAdmissionLaunchKind;
  priority: WakeAdmissionPriority;
  signal: AbortSignal;
  onMemoryWait?: (waiting: boolean, reason?: WakeAdmissionMemoryWaitReason) => void;
  memoryWaitNotified: boolean;
  memoryWaitReason?: WakeAdmissionMemoryWaitReason;
  abortListener?: () => void;
  start(signal: AbortSignal): unknown;
  resolve(value: unknown): void;
  reject(error: unknown): void;
  state: 'queued' | 'starting' | 'complete' | 'cancelled';
  slotHeld: boolean;
  holdTimer?: ReturnType<typeof setTimeout>;
}

/** @internal Immutable defaults keep startup and wake throttling conservative. */
export const WAKE_ADMISSION_DEFAULTS = Object.freeze({
  maxPhysicalLaunches: 3,
  maxAutomaticContainerStarts: 2,
  automaticContainerWindowMs: 10_000,
  vmMemoryFloorBytes: 500 * 1024 * 1024,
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
