// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import {
  WAKE_ADMISSION_DEFAULTS,
  type WakeAdmissionClock,
  type WakeAdmissionConfiguration,
  type WakeAdmissionLogger,
  type WakeAdmissionPowerState,
  type WakeAdmissionReadiness,
  type WakeAdmissionRequest,
  type WakeAdmissionStartCallback,
  type WakeAdmissionStatus,
  type WakeAdmissionQueuedLaunch,
  type WakeAdmissionTimers,
  type WakeAdmissionWaitReason,
} from './WakeAdmissionTypes';

export class WakeAdmission {
  private readonly maxPhysicalLaunches: number;
  private readonly maxAutomaticContainerStarts: number;
  private readonly automaticContainerWindowMs: number;
  private readonly wakeProtectionMs: number;
  private readonly maxLaunchHoldMs: number;
  /** A dark-wake hold must be at least this old before human launch evidence can release it. */
  static readonly HUMAN_WAKE_EVIDENCE_MIN_DARK_WAKE_MS = 60_000;

  private powerState: WakeAdmissionPowerState = 'awake';
  private darkWakeSinceMs = Number.NEGATIVE_INFINITY;
  private protectionUntilMs: number;
  private nextSequence = 0;
  private protectedThroughSequence = 0;
  private lastObservedNow: number;
  private readonly queue: WakeAdmissionQueuedLaunch[] = [];
  /** Automatic starts of either kind (container or model CLI) inside the rolling wake window. */
  private readonly automaticWakeStarts: number[] = [];
  private activeLaunches = 0;
  private pumpRunning = false;
  private pumpRequested = false;
  private wakeWindowTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    configuration: WakeAdmissionConfiguration = {},
    private readonly clock: WakeAdmissionClock = { now: () => performance.now() },
    private readonly timers: WakeAdmissionTimers = {
      setTimeout:   (callback, milliseconds) => setTimeout(callback, milliseconds),
      clearTimeout: timer => clearTimeout(timer),
    },
    private readonly logger: WakeAdmissionLogger = { warn: (message, details) => console.warn(message, details) },
  ) {
    this.maxPhysicalLaunches = this.positive('maxPhysicalLaunches', configuration.maxPhysicalLaunches ?? WAKE_ADMISSION_DEFAULTS.maxPhysicalLaunches, true);
    this.maxAutomaticContainerStarts = this.positive('maxAutomaticContainerStartsPerWindow', configuration.maxAutomaticContainerStartsPerWindow ?? WAKE_ADMISSION_DEFAULTS.maxAutomaticContainerStarts, true);
    this.automaticContainerWindowMs = this.positive('automaticContainerWindowMs', configuration.automaticContainerWindowMs ?? WAKE_ADMISSION_DEFAULTS.automaticContainerWindowMs, true);
    if (this.maxPhysicalLaunches > WAKE_ADMISSION_DEFAULTS.maxPhysicalLaunches) throw new TypeError('maxPhysicalLaunches cannot exceed 3.');
    if (this.maxAutomaticContainerStarts > 2 || this.automaticContainerWindowMs < this.maxAutomaticContainerStarts * 5_000) {
      throw new TypeError('Automatic container starts cannot exceed 2 per rolling 10 seconds.');
    }
    this.wakeProtectionMs = this.positive('wakeProtectionMs', configuration.wakeProtectionMs ?? WAKE_ADMISSION_DEFAULTS.wakeProtectionMs, true);
    this.maxLaunchHoldMs = this.positive('maxLaunchHoldMs', configuration.maxLaunchHoldMs ?? WAKE_ADMISSION_DEFAULTS.maxLaunchHoldMs, true);
    this.lastObservedNow = this.readClock();
    this.protectionUntilMs = this.lastObservedNow + this.positive('startupProtectionMs', configuration.startupProtectionMs ?? WAKE_ADMISSION_DEFAULTS.startupProtectionMs, true);
  }

  /**
   * Queue one physical start. Safe to call from anywhere, including a previously
   * admitted child's close/exit/data handler or a promise chain from it.
   */
  admitStart<T>(request: WakeAdmissionRequest, start: WakeAdmissionStartCallback<T>): Promise<T> {
    if (request.signal?.aborted) return Promise.reject(this.abortError());
    if (request.kind !== 'container' && request.kind !== 'model-cli') return Promise.reject(new TypeError('Unsupported launch kind.'));

    const priority = request.priority ?? 'automatic';
    if (priority !== 'automatic' && priority !== 'human') return Promise.reject(new TypeError('Unsupported launch priority.'));

    return new Promise<T>((resolve, reject) => {
      const now = this.readClock();
      const item: WakeAdmissionQueuedLaunch = {
        sequence: ++this.nextSequence,
        kind: request.kind,
        priority,
        signal: request.signal ?? new AbortController().signal,
        start: signal => start(signal),
        resolve: value => resolve(value as T),
        reject,
        state: 'queued',
        slotHeld: false,
      };
      if (request.signal) {
        item.abortListener = () => this.cancelQueued(item);
        request.signal.addEventListener('abort', item.abortListener, { once: true });
      }
      this.queue.push(item);
      this.queue.sort((left, right) => Number(right.priority === 'human') - Number(left.priority === 'human') || left.sequence - right.sequence);
      if (now < this.protectionUntilMs) this.protectedThroughSequence = item.sequence;
      if (item.signal.aborted) this.cancelQueued(item);
      this.requestPump();
    });
  }

  readiness(): WakeAdmissionReadiness {
    const awake = this.powerState === 'awake';
    return { ready: awake, awake, powerState: this.powerState, waitingFor: this.powerState === 'awake' ? undefined : this.powerState };
  }

  status(): WakeAdmissionStatus {
    const now = this.readClock();
    this.pruneAutomaticStarts(now);
    const head = this.queue[0];
    const maintenance = this.maintenanceDeferral();
    return {
      ...this.readiness(),
      waitingFor: this.blockedReason(head, now),
      activeLaunches: this.activeLaunches,
      maxPhysicalLaunches: this.maxPhysicalLaunches,
      queuedLaunches: this.queue.length,
      automaticStartsInWindow: this.automaticWakeStarts.length,
      protectionUntilMs: this.protectionUntilMs,
      maintenance,
    };
  }

  maintenanceDeferral(): WakeAdmissionStatus['maintenance'] {
    const now = this.readClock();
    const reasons: WakeAdmissionStatus['maintenance']['reasons'] = [];
    if (this.powerState !== 'awake') reasons.push('power');
    if (now < this.protectionUntilMs) reasons.push('wake-protection');
    if (this.queue.length > 0) reasons.push('backlog');
    if (this.activeLaunches > 0) reasons.push('launch-active');
    return { defer: reasons.length > 0, reasons };
  }

  onSuspend(): void {
    this.powerState = 'suspended';
    this.clearWakeWindowTimer();
    this.requestPump();
  }

  onDarkWake(): void {
    if (this.powerState !== 'dark-wake') this.darkWakeSinceMs = this.readClock();
    this.powerState = 'dark-wake';
    this.clearWakeWindowTimer();
    this.requestPump();
  }

  onResume(): void {
    this.powerState = 'awake';
    this.protectedThroughSequence = Math.max(this.protectedThroughSequence, this.nextSequence);
    this.extendProtection(this.wakeProtectionMs);
    this.requestPump();
  }

  /**
   * A verified human container launch proves the session is fully awake when Electron
   * missed resume after a DarkWake. Real DarkWakes last seconds, so only a dark-wake
   * hold older than humanWakeEvidenceMinDarkWakeMs is released (a retried pre-sleep
   * launch inside a real DarkWake cannot release the backlog). Never releases a
   * suspend.
   */
  onHumanWakeEvidence(): void {
    if (this.powerState !== 'dark-wake') return;
    if (this.readClock() - this.darkWakeSinceMs < WakeAdmission.HUMAN_WAKE_EVIDENCE_MIN_DARK_WAKE_MS) return;
    this.onResume();
  }

  onUnlock(): void {
    this.protectedThroughSequence = Math.max(this.protectedThroughSequence, this.nextSequence);
    this.extendProtection(this.wakeProtectionMs);
    if (this.powerState === 'awake') this.requestPump();
  }

  private pump(): void {
    while (this.queue.length > 0) {
      if (this.powerState !== 'awake') return;

      const next = this.queue[0];
      if (!next) return;
      if (next.signal.aborted) {
        this.cancelQueued(next);
        continue;
      }
      if (this.activeLaunches >= this.maxPhysicalLaunches) return;
      if (this.isWakeRateLimited(next)) {
        this.scheduleWakeWindowTimer();
        return;
      }
      this.beginLaunch(next);
    }
  }

  private beginLaunch(item: WakeAdmissionQueuedLaunch): void {
    const index = this.queue.indexOf(item);
    if (item.state !== 'queued' || index < 0) return;
    this.queue.splice(index, 1);
    this.detachAbortListener(item);
    item.state = 'starting';
    item.slotHeld = true;
    this.activeLaunches += 1;
    if (item.priority === 'automatic') this.automaticWakeStarts.push(this.readClock());
    this.clearWakeWindowTimer();
    void this.completeLaunch(item);
  }

  private async completeLaunch(item: WakeAdmissionQueuedLaunch): Promise<void> {
    item.holdTimer = this.timers.setTimeout(() => {
      item.holdTimer = undefined;
      if (!item.slotHeld) return;
      this.logger.warn('Wake admission reclaimed a launch slot held past maxLaunchHoldMs.', {
        kind: item.kind, priority: item.priority, maxLaunchHoldMs: this.maxLaunchHoldMs,
      });
      this.releaseSlot(item);
    }, this.maxLaunchHoldMs);
    try {
      item.resolve(await item.start(item.signal));
    } catch (error) {
      item.reject(error);
    } finally {
      if (item.holdTimer !== undefined) {
        this.timers.clearTimeout(item.holdTimer);
        item.holdTimer = undefined;
      }
      item.state = 'complete';
      this.releaseSlot(item);
    }
  }

  /** Idempotent: a late settle after the hold bound fired never releases twice. */
  private releaseSlot(item: WakeAdmissionQueuedLaunch): void {
    if (!item.slotHeld) return;
    item.slotHeld = false;
    this.activeLaunches -= 1;
    this.requestPump();
  }

  private blockedReason(item: WakeAdmissionQueuedLaunch | undefined, now: number): WakeAdmissionWaitReason | undefined {
    if (this.powerState !== 'awake') return this.powerState;
    if (this.activeLaunches >= this.maxPhysicalLaunches) return 'slot';
    return item && this.isWakeRateLimited(item, now) ? 'wake-rate' : undefined;
  }

  private isWakeRateLimited(item: WakeAdmissionQueuedLaunch, now = this.readClock()): boolean {
    if (item.priority !== 'automatic') return false;
    this.pruneAutomaticStarts(now);
    const rateProtected = now < this.protectionUntilMs || item.sequence <= this.protectedThroughSequence;
    return rateProtected && this.automaticWakeStarts.length >= this.maxAutomaticContainerStarts;
  }

  private scheduleWakeWindowTimer(): void {
    if (this.wakeWindowTimer !== null || this.queue.length === 0) return;
    const nextStart = this.automaticWakeStarts[0];
    if (nextStart === undefined) return;
    const delay = Math.max(0, nextStart + this.automaticContainerWindowMs - this.readClock());
    this.wakeWindowTimer = this.timers.setTimeout(() => { this.wakeWindowTimer = null; this.requestPump() }, delay);
  }

  private cancelQueued(item: WakeAdmissionQueuedLaunch): void {
    if (item.state !== 'queued') return;
    const index = this.queue.indexOf(item);
    if (index < 0) return;
    this.queue.splice(index, 1);
    item.state = 'cancelled';
    this.detachAbortListener(item);
    item.reject(this.abortError());
    if (this.queue.length === 0) this.clearWakeWindowTimer();
    this.requestPump();
  }

  private detachAbortListener(item: WakeAdmissionQueuedLaunch): void {
    if (!item.abortListener) return;
    item.signal.removeEventListener('abort', item.abortListener);
    item.abortListener = undefined;
  }

  private extendProtection(durationMs: number): void { this.protectionUntilMs = Math.max(this.protectionUntilMs, this.readClock() + durationMs) }

  private pruneAutomaticStarts(now: number): void {
    const cutoff = now - this.automaticContainerWindowMs;
    while (this.automaticWakeStarts[0] !== undefined && this.automaticWakeStarts[0] <= cutoff) {
      this.automaticWakeStarts.shift();
    }
  }

  private requestPump(): void {
    if (this.pumpRunning) {
      this.pumpRequested = true;
      return;
    }
    this.pumpRunning = true;
    this.pumpRequested = false;
    // Deferred one turn so starts requested together are ordered by priority first.
    void Promise.resolve().then(() => this.pump()).catch((error: unknown) => {
      this.logger.warn('Wake admission queue pass failed.', { error: String(error) });
    }).finally(() => {
      this.pumpRunning = false;
      if (this.pumpRequested) this.requestPump();
    });
  }

  private clearWakeWindowTimer(): void {
    if (this.wakeWindowTimer === null) return;
    this.timers.clearTimeout(this.wakeWindowTimer);
    this.wakeWindowTimer = null;
  }

  private readClock(): number {
    const value = this.clock.now();
    if (!Number.isFinite(value)) throw new Error('Wake-admission clock must return a finite monotonic value.');
    this.lastObservedNow = Math.max(this.lastObservedNow ?? value, value);
    return this.lastObservedNow;
  }

  private positive(name: string, value: number, integer = false): number {
    if (!Number.isFinite(value) || value <= 0 || integer && !Number.isSafeInteger(value)) {
      throw new TypeError(`${ name } must be a positive ${ integer ? 'safe integer' : 'finite number' }.`);
    }
    return value;
  }

  private abortError(): Error {
    const error = new Error('Wake-admission request was cancelled.');
    error.name = 'AbortError';
    return error;
  }
}
