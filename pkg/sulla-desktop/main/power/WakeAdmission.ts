// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import {
  WAKE_ADMISSION_DEFAULTS,
  type WakeAdmissionClock,
  type WakeAdmissionConfiguration,
  type WakeAdmissionLogger,
  type WakeAdmissionMemoryObservation,
  type WakeAdmissionMemoryPolicy,
  type WakeAdmissionMemoryReading,
  type WakeAdmissionMemoryState,
  type WakeAdmissionPowerState,
  type WakeAdmissionReadiness,
  type WakeAdmissionRequest,
  type WakeAdmissionStartCallback,
  type WakeAdmissionStatus,
  type WakeAdmissionQueuedLaunch,
  type WakeAdmissionSharedProbe,
  type WakeAdmissionTimers,
  type WakeAdmissionWaitReason,
} from './WakeAdmissionTypes';

export class WakeAdmission {
  private readonly maxPhysicalLaunches: number;
  private readonly maxAutomaticContainerStarts: number;
  private readonly automaticContainerWindowMs: number;
  private readonly hostMemoryFloorBytes: number;
  private readonly guestMemoryFloorBytes: number;
  private readonly wakeProtectionMs: number;
  private readonly memoryProbeIntervalMs: number;
  private readonly memorySampleMaxAgeMs: number;
  private readonly maxLaunchHoldMs: number;
  private readonly probeTimeoutMs: number;
  /** A dark-wake hold must be at least this old before human launch evidence can release it. */
  static readonly HUMAN_WAKE_EVIDENCE_MIN_DARK_WAKE_MS = 60_000;

  private powerState: WakeAdmissionPowerState = 'awake';
  private darkWakeSinceMs = Number.NEGATIVE_INFINITY;
  private protectionUntilMs: number;
  private generation = 0;
  private nextSequence = 0;
  private protectedThroughSequence = 0;
  private lastObservedNow: number;
  /** Bumped by every physical launch so no later launch reuses a pre-launch memory sample. */
  private launchEpoch = 0;
  private memoryObservation?: WakeAdmissionMemoryObservation;
  private memoryProbe?: WakeAdmissionSharedProbe;
  private readonly queue: WakeAdmissionQueuedLaunch[] = [];
  /** Automatic starts of either kind (container or model CLI) inside the rolling wake window. */
  private readonly automaticWakeStarts: number[] = [];
  private activeLaunches = 0;
  private pumpRunning = false;
  private pumpRequested = false;
  private memoryRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private wakeWindowTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly memory: WakeAdmissionMemoryPolicy,
    configuration: WakeAdmissionConfiguration,
    private readonly clock: WakeAdmissionClock = { now: () => performance.now() },
    private readonly timers: WakeAdmissionTimers = {
      setTimeout:   (callback, milliseconds) => setTimeout(callback, milliseconds),
      clearTimeout: timer => clearTimeout(timer),
    },
    private readonly logger: WakeAdmissionLogger = { warn: (message, details) => console.warn(message, details) },
  ) {
    this.hostMemoryFloorBytes = this.positive('hostMemoryFloorBytes', configuration.hostMemoryFloorBytes);
    this.guestMemoryFloorBytes = this.positive('guestMemoryFloorBytes', configuration.guestMemoryFloorBytes);
    this.maxPhysicalLaunches = this.positive('maxPhysicalLaunches', configuration.maxPhysicalLaunches ?? WAKE_ADMISSION_DEFAULTS.maxPhysicalLaunches, true);
    this.maxAutomaticContainerStarts = this.positive('maxAutomaticContainerStartsPerWindow', configuration.maxAutomaticContainerStartsPerWindow ?? WAKE_ADMISSION_DEFAULTS.maxAutomaticContainerStarts, true);
    this.automaticContainerWindowMs = this.positive('automaticContainerWindowMs', configuration.automaticContainerWindowMs ?? WAKE_ADMISSION_DEFAULTS.automaticContainerWindowMs, true);
    if (this.maxPhysicalLaunches > WAKE_ADMISSION_DEFAULTS.maxPhysicalLaunches) throw new TypeError('maxPhysicalLaunches cannot exceed 3.');
    if (this.maxAutomaticContainerStarts > 2 || this.automaticContainerWindowMs < this.maxAutomaticContainerStarts * 5_000) {
      throw new TypeError('Automatic container starts cannot exceed 2 per rolling 10 seconds.');
    }
    this.wakeProtectionMs = this.positive('wakeProtectionMs', configuration.wakeProtectionMs ?? WAKE_ADMISSION_DEFAULTS.wakeProtectionMs, true);
    this.memoryProbeIntervalMs = this.positive('memoryProbeIntervalMs', configuration.memoryProbeIntervalMs ?? WAKE_ADMISSION_DEFAULTS.memoryProbeIntervalMs, true);
    this.memorySampleMaxAgeMs = this.positive('memorySampleMaxAgeMs', configuration.memorySampleMaxAgeMs ?? WAKE_ADMISSION_DEFAULTS.memorySampleMaxAgeMs, true);
    this.maxLaunchHoldMs = this.positive('maxLaunchHoldMs', configuration.maxLaunchHoldMs ?? WAKE_ADMISSION_DEFAULTS.maxLaunchHoldMs, true);
    this.probeTimeoutMs = this.positive('probeTimeoutMs', configuration.probeTimeoutMs ?? WAKE_ADMISSION_DEFAULTS.probeTimeoutMs, true);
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

  async readiness(): Promise<WakeAdmissionReadiness> {
    if (this.powerState !== 'awake') return this.readinessSnapshot(this.memoryObservation);
    const generation = this.generation;
    const observation = await this.ensureMemoryObservation();
    if (generation !== this.generation || this.powerState !== 'awake') {
      return this.readinessSnapshot(this.memoryObservation);
    }
    return this.readinessSnapshot(observation);
  }

  status(): WakeAdmissionStatus {
    const now = this.readClock();
    this.pruneAutomaticStarts(now);
    const head = this.queue[0];
    const waitingFor = this.blockedReason(head, now);
    const readiness = this.readinessSnapshot(this.memoryObservation, waitingFor);
    const maintenance = this.maintenanceDeferral();
    return {
      ...readiness,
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
    this.invalidateMemoryObservation();
    this.clearTimer('wake');
    this.requestPump();
  }

  onDarkWake(): void {
    if (this.powerState !== 'dark-wake') this.darkWakeSinceMs = this.readClock();
    this.powerState = 'dark-wake';
    this.invalidateMemoryObservation();
    this.clearTimer('wake');
    this.requestPump();
  }

  onResume(): void {
    this.powerState = 'awake';
    this.invalidateMemoryObservation();
    this.protectedThroughSequence = Math.max(this.protectedThroughSequence, this.nextSequence);
    this.extendProtection(this.wakeProtectionMs);
    this.requestPump();
  }

  /**
   * A verified human container launch proves the session is fully awake when Electron
   * missed resume after a DarkWake. Real DarkWakes last seconds, so only a dark-wake
   * hold older than humanWakeEvidenceMinDarkWakeMs is released (a retried pre-sleep
   * launch inside a real DarkWake cannot release the backlog). Never releases a
   * suspend. Memory floors still apply.
   */
  onHumanWakeEvidence(): void {
    if (this.powerState !== 'dark-wake') return;
    if (this.readClock() - this.darkWakeSinceMs < WakeAdmission.HUMAN_WAKE_EVIDENCE_MIN_DARK_WAKE_MS) return;
    this.onResume();
  }

  onUnlock(): void {
    this.invalidateMemoryObservation();
    this.protectedThroughSequence = Math.max(this.protectedThroughSequence, this.nextSequence);
    this.extendProtection(this.wakeProtectionMs);
    if (this.powerState === 'awake') this.requestPump();
  }
  private async pump(): Promise<void> {
    while (this.queue.length > 0) {
      if (this.powerState !== 'awake') return;
      const generation = this.generation;
      const observation = await this.ensureMemoryObservation();
      if (generation !== this.generation || this.powerState !== 'awake') return;
      if (!this.isMemoryReady(observation)) {
        this.scheduleMemoryRetry();
        return;
      }
      this.clearTimer('memory');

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
    // Every launch changes memory pressure: the next launch needs a fresh probe.
    this.launchEpoch += 1;
    this.memoryObservation = undefined;
    this.memoryProbe = undefined;
    this.clearTimer('wake');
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

  private async ensureMemoryObservation(): Promise<WakeAdmissionMemoryObservation> {
    const now = this.readClock();
    const existing = this.memoryObservation;
    if (existing && existing.generation === this.generation && now - existing.sampledAtMs < this.memorySampleMaxAgeMs) {
      return existing;
    }
    if (this.memoryProbe?.generation === this.generation) return this.memoryProbe.promise;

    const generation = this.generation;
    const launchEpoch = this.launchEpoch;
    const store = (observation: WakeAdmissionMemoryObservation) => {
      if (generation === this.generation && launchEpoch === this.launchEpoch) this.memoryObservation = observation;
      return observation;
    };
    const unknown = () => store({ sampledAtMs: this.readClock(), generation });
    const promise = this.probeWithTimeout().then(reading => store({
      hostAvailableBytes: this.validMemoryValue(reading?.hostAvailableBytes),
      guestAvailableBytes: this.validMemoryValue(reading?.guestAvailableBytes),
      sampledAtMs: this.readClock(),
      generation,
    }), unknown);
    this.memoryProbe = { generation, promise };
    try {
      return await promise;
    } finally {
      if (this.memoryProbe?.promise === promise) this.memoryProbe = undefined;
    }
  }

  /** A wedged probe rejects after probeTimeoutMs so the pump never stays stuck on it. */
  private probeWithTimeout(): Promise<WakeAdmissionMemoryReading> {
    return new Promise<WakeAdmissionMemoryReading>((resolve, reject) => {
      const timer = this.timers.setTimeout(() => reject(new Error('Wake-admission memory probe timed out.')), this.probeTimeoutMs);
      Promise.resolve().then(() => this.memory.probe()).then(resolve, reject).finally(() => this.timers.clearTimeout(timer));
    });
  }

  private isMemoryReady(observation?: WakeAdmissionMemoryObservation): boolean {
    if (!observation || observation.generation !== this.generation || this.readClock() - observation.sampledAtMs >= this.memorySampleMaxAgeMs
      || observation.hostAvailableBytes === undefined || observation.guestAvailableBytes === undefined) return false;
    return observation.hostAvailableBytes >= this.hostMemoryFloorBytes && observation.guestAvailableBytes >= this.guestMemoryFloorBytes;
  }

  private memoryState(observation?: WakeAdmissionMemoryObservation): WakeAdmissionMemoryState {
    if (!observation || observation.generation !== this.generation || observation.hostAvailableBytes === undefined
      || observation.guestAvailableBytes === undefined || this.readClock() - observation.sampledAtMs >= this.memorySampleMaxAgeMs) return 'unknown';
    return this.isMemoryReady(observation) ? 'ready' : 'below-floor';
  }

  private readinessSnapshot(observation?: WakeAdmissionMemoryObservation, waitingFor?: WakeAdmissionWaitReason): WakeAdmissionReadiness {
    const memoryState = this.memoryState(observation);
    const awake = this.powerState === 'awake';
    const blocked: WakeAdmissionWaitReason | undefined = this.powerState === 'suspended' || this.powerState === 'dark-wake'
      ? this.powerState : memoryState !== 'ready' ? 'memory' : undefined;
    return {
      awake,
      powerState: this.powerState,
      ready: awake && memoryState === 'ready',
      waitingFor: waitingFor ?? blocked,
      memory: {
        state: memoryState,
        hostAvailableBytes: observation?.hostAvailableBytes,
        guestAvailableBytes: observation?.guestAvailableBytes,
        sampledAtMs: observation?.sampledAtMs,
      },
    };
  }

  private blockedReason(item: WakeAdmissionQueuedLaunch | undefined, now: number): WakeAdmissionWaitReason | undefined {
    if (this.powerState !== 'awake') return this.powerState;
    if (!this.isMemoryReady(this.memoryObservation)) return 'memory';
    if (this.activeLaunches >= this.maxPhysicalLaunches) return 'slot';
    return item && this.isWakeRateLimited(item, now) ? 'wake-rate' : undefined;
  }

  private isWakeRateLimited(item: WakeAdmissionQueuedLaunch, now = this.readClock()): boolean {
    if (item.priority !== 'automatic') return false;
    this.pruneAutomaticStarts(now);
    const rateProtected = now < this.protectionUntilMs || item.sequence <= this.protectedThroughSequence;
    return rateProtected && this.automaticWakeStarts.length >= this.maxAutomaticContainerStarts;
  }

  private scheduleMemoryRetry(): void {
    if (this.memoryRetryTimer !== null || this.powerState !== 'awake' || this.queue.length === 0) return;
    this.memoryRetryTimer = this.timers.setTimeout(() => { this.memoryRetryTimer = null; this.requestPump() }, this.memoryProbeIntervalMs);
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
    if (this.queue.length === 0) { this.clearTimer('memory'); this.clearTimer('wake') }
    this.requestPump();
  }

  private detachAbortListener(item: WakeAdmissionQueuedLaunch): void {
    if (!item.abortListener) return;
    item.signal.removeEventListener('abort', item.abortListener);
    item.abortListener = undefined;
  }

  private invalidateMemoryObservation(): void {
    this.generation += 1;
    this.memoryObservation = undefined;
    this.memoryProbe = undefined;
    this.clearTimer('memory');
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
    void this.pump().catch(() => {
      this.memoryObservation = undefined;
      this.scheduleMemoryRetry();
    }).finally(() => {
      this.pumpRunning = false;
      if (this.pumpRequested) this.requestPump();
    });
  }

  private clearTimer(kind: 'memory' | 'wake'): void {
    const timer = kind === 'memory' ? this.memoryRetryTimer : this.wakeWindowTimer;
    if (timer === null) return;
    this.timers.clearTimeout(timer);
    if (kind === 'memory') this.memoryRetryTimer = null;
    else this.wakeWindowTimer = null;
  }

  private readClock(): number {
    const value = this.clock.now();
    if (!Number.isFinite(value)) throw new Error('Wake-admission clock must return a finite monotonic value.');
    this.lastObservedNow = Math.max(this.lastObservedNow ?? value, value);
    return this.lastObservedNow;
  }

  private validMemoryValue(value: number | null | undefined): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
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
