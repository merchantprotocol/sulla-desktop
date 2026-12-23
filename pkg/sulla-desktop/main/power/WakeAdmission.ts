// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import {
  WAKE_ADMISSION_DEFAULTS,
  type WakeAdmissionClock,
  type WakeAdmissionConfiguration,
  type WakeAdmissionLogger,
  type WakeAdmissionMemoryProbe,
  type WakeAdmissionMemoryReadResult,
  type WakeAdmissionMemoryWaitReason,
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
  private static readonly MEMORY_RETRY_MS = 2_000;
  private static readonly MEMORY_UNREADABLE_WARNING_AFTER_MS = 10_000;
  private static readonly MAX_MEMORY_AGE_MS = 5_000;
  private readonly maxPhysicalLaunches: number;
  private readonly maxWakeStartsPerWindow: number;
  private readonly wakeStartWindowMs: number;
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
  /** Every admitted physical start inside the protected rolling wake window. */
  private readonly wakeStarts: number[] = [];
  private readonly activeItems = new Set<WakeAdmissionQueuedLaunch>();
  private activeLaunches = 0;
  private pumpRunning = false;
  private pumpRequested = false;
  private disposed = false;
  private memoryProbeInFlight = false;
  private memoryProbeController: AbortController | null = null;
  private memoryProbeItem: WakeAdmissionQueuedLaunch | null = null;
  private memoryWaitHead: WakeAdmissionQueuedLaunch | null = null;
  private memoryRetryItem: WakeAdmissionQueuedLaunch | null = null;
  private memoryUnavailableHead: WakeAdmissionQueuedLaunch | null = null;
  private memoryUnavailableWarningLogged = false;
  private memoryRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private wakeWindowTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    configuration: WakeAdmissionConfiguration = {},
    private readonly clock: WakeAdmissionClock = { now: () => performance.now() },
    private readonly timers: WakeAdmissionTimers = {
      setTimeout:   (callback, milliseconds) => setTimeout(callback, milliseconds),
      clearTimeout: timer => clearTimeout(timer),
    },
    private readonly logger: WakeAdmissionLogger = { warn: (message, details) => console.warn(message, details) },
    private readonly memoryProbe?: WakeAdmissionMemoryProbe,
  ) {
    this.maxPhysicalLaunches = this.positive('maxPhysicalLaunches', configuration.maxPhysicalLaunches ?? WAKE_ADMISSION_DEFAULTS.maxPhysicalLaunches, true);
    this.maxWakeStartsPerWindow = this.positive('maxAutomaticContainerStartsPerWindow', configuration.maxAutomaticContainerStartsPerWindow ?? WAKE_ADMISSION_DEFAULTS.maxAutomaticContainerStarts, true);
    this.wakeStartWindowMs = this.positive('automaticContainerWindowMs', configuration.automaticContainerWindowMs ?? WAKE_ADMISSION_DEFAULTS.automaticContainerWindowMs, true);
    if (this.maxPhysicalLaunches > WAKE_ADMISSION_DEFAULTS.maxPhysicalLaunches) throw new TypeError('maxPhysicalLaunches cannot exceed 3.');
    if (this.maxWakeStartsPerWindow > 2 || this.wakeStartWindowMs < this.maxWakeStartsPerWindow * 5_000) {
      throw new TypeError('Wake starts cannot exceed 2 per rolling 10 seconds.');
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
    if (this.disposed) return Promise.reject(this.abortError());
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
        onMemoryWait: request.onMemoryWait,
        memoryWaitNotified: false,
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
      this.syncMemoryUnavailableHead(this.queue[0] ?? null);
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
    this.pruneWakeStarts(now);
    const head = this.queue[0];
    const waitingFor = this.blockedReason(head, now);
    const maintenance = this.maintenanceDeferral();
    return {
      ...this.readiness(),
      waitingFor,
      memoryWaitReason: waitingFor === 'memory' && this.memoryWaitHead === head ? head?.memoryWaitReason : undefined,
      activeLaunches: this.activeLaunches,
      maxPhysicalLaunches: this.maxPhysicalLaunches,
      queuedLaunches: this.queue.length,
      automaticStartsInWindow: this.wakeStarts.length,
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
    if (this.memoryWaitHead !== null && this.queue[0] === this.memoryWaitHead) reasons.push('memory');
    return { defer: reasons.length > 0, reasons };
  }

  onSuspend(): void {
    this.powerState = 'suspended';
    this.invalidateMemoryProbeStateForPowerEvent();
    this.clearWakeWindowTimer();
    this.clearMemoryRetryTimer();
    this.requestPump();
  }

  onDarkWake(): void {
    if (this.powerState !== 'dark-wake') this.darkWakeSinceMs = this.readClock();
    this.powerState = 'dark-wake';
    this.invalidateMemoryProbeStateForPowerEvent();
    this.clearWakeWindowTimer();
    this.clearMemoryRetryTimer();
    this.requestPump();
  }

  onResume(): void {
    this.powerState = 'awake';
    this.invalidateMemoryProbeStateForPowerEvent();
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

  /** Reject queued requests and release all admission timers during app shutdown. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearWakeWindowTimer();
    this.clearMemoryRetryTimer();
    this.memoryProbeController?.abort();
    this.memoryProbeController = null;
    this.memoryProbeInFlight = false;
    this.memoryProbeItem = null;
    for (const item of this.queue.splice(0)) {
      item.state = 'cancelled';
      this.detachAbortListener(item);
      this.clearMemoryWait(item);
      item.reject(this.abortError());
    }
    this.syncMemoryUnavailableHead(null);
    for (const item of this.activeItems) {
      if (item.holdTimer !== undefined) {
        this.timers.clearTimeout(item.holdTimer);
        item.holdTimer = undefined;
      }
    }
    this.memoryWaitHead = null;
    this.pumpRequested = false;
  }

  private pump(): void {
    if (this.disposed) return;
    while (this.queue.length > 0) {
      const next = this.queue[0];
      if (!next) return;
      this.syncMemoryUnavailableHead(next);
      if (this.powerState !== 'awake') return;
      if (next.signal.aborted) {
        this.cancelQueued(next);
        continue;
      }
      if (this.activeLaunches >= this.maxPhysicalLaunches) return;
      if (this.isWakeRateLimited(next)) {
        this.scheduleWakeWindowTimer();
        return;
      }
      if (this.memoryProbe) {
        if (this.memoryRetryTimer !== null && this.memoryRetryItem === next) return;
        if (this.memoryRetryTimer !== null) this.clearMemoryRetryTimer();
        if (this.memoryProbeInFlight) return;
        this.checkMemoryBeforeStart(next);
        return;
      }
      this.beginLaunch(next);
    }
    this.syncMemoryUnavailableHead(null);
  }

  private checkMemoryBeforeStart(item: WakeAdmissionQueuedLaunch): void {
    if (!this.memoryProbe || this.memoryProbeInFlight || this.disposed) return;
    this.memoryProbeInFlight = true;
    this.memoryProbeItem = item;
    const controller = new AbortController();
    this.memoryProbeController = controller;
    void this.readFreshMemory(controller).then(
      result => this.finishMemoryProbe(item, result, controller),
      () => this.finishMemoryProbe(item, { status: 'unavailable', reason: 'probe_failed' }, controller),
    );
  }

  private async readFreshMemory(controller: AbortController): Promise<WakeAdmissionMemoryReadResult> {
    if (!this.memoryProbe) return { status: 'unavailable', reason: 'probe_not_configured' };
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.readFreshMemoryValue(controller.signal),
        new Promise<WakeAdmissionMemoryReadResult>(resolve => {
          timeout = this.timers.setTimeout(() => {
            resolve({ status: 'unavailable', reason: 'probe_timeout' });
            controller.abort();
          }, WAKE_ADMISSION_DEFAULTS.memoryProbeTimeoutMs);
        }),
      ]);
    } catch {
      return { status: 'unavailable', reason: 'probe_failed' };
    } finally {
      if (timeout !== undefined) this.timers.clearTimeout(timeout);
    }
  }

  private async readFreshMemoryValue(signal: AbortSignal): Promise<WakeAdmissionMemoryReadResult> {
    if (!this.memoryProbe) return { status: 'unavailable', reason: 'probe_not_configured' };
    const first = await this.memoryProbe.read(signal);
    if (first.status === 'unavailable' || this.isFreshMemoryReading(first)) return first;

    // Never make an admission decision from a stale or malformed cache entry.
    const fresh = await this.memoryProbe.read(signal);
    if (fresh.status === 'unavailable' || this.isFreshMemoryReading(fresh)) return fresh;
    return { status: 'unavailable', reason: 'stale_reading' };
  }

  private finishMemoryProbe(
    item: WakeAdmissionQueuedLaunch,
    result: WakeAdmissionMemoryReadResult,
    controller: AbortController,
  ): void {
    this.memoryProbeInFlight = false;
    if (this.memoryProbeItem === item) this.memoryProbeItem = null;
    if (this.memoryProbeController === controller) this.memoryProbeController = null;
    if (this.disposed) return;
    if (item.state !== 'queued' || this.queue[0] !== item) {
      this.requestPump();
      return;
    }
    if (this.powerState !== 'awake') return;
    if (item.signal.aborted) {
      this.cancelQueued(item);
      return;
    }

    let admitted = false;
    if (result.status === 'unavailable' && (result.reason === 'backend_not_started' || result.reason === 'not_applicable')) {
      // No owned VM is available to protect, even if an earlier reading was low.
      this.resetMemoryUnavailableTracking(item);
      admitted = true;
    } else if (result.status === 'available') {
      item.memoryProbeLastAvailableBytes = result.availableBytes;
      this.resetMemoryUnavailableTracking(item);
      admitted = result.availableBytes >= WAKE_ADMISSION_DEFAULTS.vmMemoryFloorBytes;
    } else {
      const now = this.readClock();
      const firstUnavailableAtMs = item.memoryProbeUnavailableSinceMs ?? now;
      const consecutiveFailures = (item.memoryProbeUnavailableFailures ?? 0) + 1;
      item.memoryProbeUnavailableSinceMs = firstUnavailableAtMs;
      item.memoryProbeUnavailableFailures = consecutiveFailures;
      const unavailableDurationMs = Math.max(0, now - firstUnavailableAtMs);
      this.warnForUnavailableMemory(result.reason, unavailableDurationMs, consecutiveFailures);
    }

    if (!admitted) {
      if (result.status === 'available') {
        this.memoryWaitHead = item;
        this.setMemoryWait(item, true, 'memory_low');
      } else {
        this.memoryWaitHead = item;
        this.setMemoryWait(item, true, 'memory_unreadable');
      }
      if (!this.disposed && item.state === 'queued' && this.queue[0] === item) this.scheduleMemoryRetry(item);
      return;
    }

    this.clearMemoryWait(item);
    if (this.activeLaunches >= this.maxPhysicalLaunches) {
      this.requestPump();
      return;
    }
    if (this.isWakeRateLimited(item)) {
      this.scheduleWakeWindowTimer();
      return;
    }
    this.beginLaunch(item);
    this.requestPump();
  }

  private isFreshMemoryReading(result: WakeAdmissionMemoryReadResult): boolean {
    return result.status === 'available' && Number.isSafeInteger(result.availableBytes) && result.availableBytes >= 0 &&
      Number.isFinite(result.ageMs) && result.ageMs >= 0 && result.ageMs <= WakeAdmission.MAX_MEMORY_AGE_MS;
  }

  private scheduleMemoryRetry(item: WakeAdmissionQueuedLaunch): void {
    if (this.memoryRetryTimer !== null || this.disposed) return;
    this.memoryRetryItem = item;
    this.memoryRetryTimer = this.timers.setTimeout(() => {
      this.memoryRetryTimer = null;
      this.memoryRetryItem = null;
      if (!this.disposed) this.requestPump();
    }, WakeAdmission.MEMORY_RETRY_MS);
  }

  private beginLaunch(item: WakeAdmissionQueuedLaunch): void {
    const index = this.queue.indexOf(item);
    if (item.state !== 'queued' || index < 0) return;
    this.queue.splice(index, 1);
    this.detachAbortListener(item);
    item.state = 'starting';
    this.clearMemoryWait(item);
    this.syncMemoryUnavailableHead(this.queue[0] ?? null);
    item.slotHeld = true;
    this.activeItems.add(item);
    this.activeLaunches += 1;
    this.wakeStarts.push(this.readClock());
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
    this.activeItems.delete(item);
    this.activeLaunches -= 1;
    this.requestPump();
  }

  private blockedReason(item: WakeAdmissionQueuedLaunch | undefined, now: number): WakeAdmissionWaitReason | undefined {
    if (this.powerState !== 'awake') return this.powerState;
    if (this.activeLaunches >= this.maxPhysicalLaunches) return 'slot';
    if (!item) return undefined;
    if (this.isWakeRateLimited(item, now)) return 'wake-rate';
    return this.memoryWaitHead === item ? 'memory' : undefined;
  }

  private isWakeRateLimited(item: WakeAdmissionQueuedLaunch, now = this.readClock()): boolean {
    this.pruneWakeStarts(now);
    const rateProtected = now < this.protectionUntilMs || item.sequence <= this.protectedThroughSequence;
    return rateProtected && this.wakeStarts.length >= this.maxWakeStartsPerWindow;
  }

  private scheduleWakeWindowTimer(): void {
    if (this.wakeWindowTimer !== null || this.queue.length === 0) return;
    const nextStart = this.wakeStarts[0];
    if (nextStart === undefined) return;
    const delay = Math.max(0, nextStart + this.wakeStartWindowMs - this.readClock());
    this.wakeWindowTimer = this.timers.setTimeout(() => { this.wakeWindowTimer = null; this.requestPump() }, delay);
  }

  private cancelQueued(item: WakeAdmissionQueuedLaunch): void {
    if (item.state !== 'queued') return;
    const index = this.queue.indexOf(item);
    if (index < 0) return;
    this.queue.splice(index, 1);
    item.state = 'cancelled';
    this.detachAbortListener(item);
    this.clearMemoryWait(item);
    this.syncMemoryUnavailableHead(this.queue[0] ?? null);
    item.reject(this.abortError());
    if (this.queue.length === 0) this.clearWakeWindowTimer();
    this.requestPump();
  }

  private detachAbortListener(item: WakeAdmissionQueuedLaunch): void {
    if (!item.abortListener) return;
    item.signal.removeEventListener('abort', item.abortListener);
    item.abortListener = undefined;
  }

  private setMemoryWait(
    item: WakeAdmissionQueuedLaunch,
    waiting: boolean,
    reason?: WakeAdmissionMemoryWaitReason,
  ): void {
    const reasonChanged = waiting && item.memoryWaitNotified && item.memoryWaitReason !== reason;
    if (item.memoryWaitNotified === waiting && !reasonChanged) return;
    item.memoryWaitNotified = waiting;
    item.memoryWaitReason = waiting ? reason : undefined;
    try {
      item.onMemoryWait?.(waiting, item.memoryWaitReason);
    } catch {
      // A notice observer must never affect admission or cancellation.
    }
  }

  private clearMemoryWait(item: WakeAdmissionQueuedLaunch): void {
    this.setMemoryWait(item, false);
    if (this.memoryWaitHead === item) this.memoryWaitHead = null;
    if (this.memoryRetryItem === item) this.clearMemoryRetryTimer();
  }

  private syncMemoryUnavailableHead(item: WakeAdmissionQueuedLaunch | null): void {
    if (this.memoryUnavailableHead === item) return;
    if (this.memoryUnavailableHead) {
      this.resetMemoryUnavailableTracking(this.memoryUnavailableHead);
      this.memoryUnavailableHead.memoryProbeLastAvailableBytes = undefined;
      this.clearMemoryWait(this.memoryUnavailableHead);
    }
    this.memoryUnavailableHead = item;
    if (item) {
      this.resetMemoryUnavailableTracking(item);
      item.memoryProbeLastAvailableBytes = undefined;
    }
  }

  private resetMemoryUnavailableTracking(item: WakeAdmissionQueuedLaunch): void {
    item.memoryProbeUnavailableSinceMs = undefined;
    item.memoryProbeUnavailableFailures = 0;
    this.memoryUnavailableWarningLogged = false;
  }

  private warnForUnavailableMemory(reason: string, durationMs: number, consecutiveFailures: number): void {
    if (durationMs < WakeAdmission.MEMORY_UNREADABLE_WARNING_AFTER_MS || this.memoryUnavailableWarningLogged) return;
    this.memoryUnavailableWarningLogged = true;
    this.logger.warn('Wake admission is waiting after continuous unreadable VM memory probes.', {
      reason,
      unavailableDurationMs: durationMs,
      consecutiveFailures,
    });
  }

  private invalidateMemoryProbeStateForPowerEvent(): void {
    const head = this.queue[0];
    if (!head) return;
    this.resetMemoryUnavailableTracking(head);
    head.memoryProbeLastAvailableBytes = undefined;
    head.memoryWaitReason = undefined;
  }

  private extendProtection(durationMs: number): void { this.protectionUntilMs = Math.max(this.protectionUntilMs, this.readClock() + durationMs) }

  private pruneWakeStarts(now: number): void {
    const cutoff = now - this.wakeStartWindowMs;
    while (this.wakeStarts[0] !== undefined && this.wakeStarts[0] <= cutoff) {
      this.wakeStarts.shift();
    }
  }

  private requestPump(): void {
    if (this.disposed) return;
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

  private clearMemoryRetryTimer(): void {
    if (this.memoryRetryTimer !== null) this.timers.clearTimeout(this.memoryRetryTimer);
    this.memoryRetryTimer = null;
    this.memoryRetryItem = null;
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
