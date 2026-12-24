// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import {
  WAKE_ADMISSION_DEFAULTS,
  WakeAdmissionCancelledError,
  type WakeAdmissionClock,
  type WakeAdmissionConfiguration,
  type WakeAdmissionLaunchKind,
  type WakeAdmissionLogger,
  type WakeAdmissionMemoryProbe,
  type WakeAdmissionMemoryReadResult,
  type WakeAdmissionMemoryWaitReason,
  type WakeAdmissionPowerState,
  type WakeAdmissionReadiness,
  type WakeAdmissionRequest,
  type WakeAdmissionStartCallback,
  type WakeAdmissionStatus,
  type WakeAdmissionTimers,
  type WakeAdmissionWaitReason,
} from './WakeAdmissionTypes';
import { WakeAwakeGate } from './WakeAwakeGate';
import { WakeStartEntry, WakeStartQueue, type WakeStartWaiter } from './WakeStartQueue';

/**
 * The one owner of background start pacing. By default it drains on memory headroom
 * alone (no concurrency or rate cap; see WAKE_ADMISSION_DEFAULTS). Automatic starts enqueue once (per key) in
 * a single FIFO, and the queue drains only on events: enqueue, a power change, a slot
 * freeing, or the drainer's own bounded timers (wake-rate window, one memory backoff
 * retry, one slot-hold watchdog). No timer is ever created per waiting launch.
 */
export class WakeAdmission {
  /** First memory backoff retry; doubles per consecutive held probe up to MEMORY_RETRY_MAX_MS. */
  private static readonly MEMORY_RETRY_MS = 2_000;
  private static readonly MEMORY_RETRY_MAX_MS = 8_000;
  private static readonly MEMORY_UNREADABLE_WARNING_AFTER_MS = 10_000;
  private static readonly MAX_MEMORY_AGE_MS = 5_000;
  private readonly maxPhysicalLaunches: number;
  private readonly maxWakeStartsPerWindow: number;
  private readonly wakeStartWindowMs: number;
  private readonly wakeProtectionMs: number;
  private readonly maxLaunchHoldMs: number;
  /** Memory set aside per background start still in flight (see WAKE_ADMISSION_DEFAULTS). */
  private readonly inFlightStartReservationBytes: number;
  /** A dark-wake hold must be at least this old before human launch evidence can release it. */
  static readonly HUMAN_WAKE_EVIDENCE_MIN_DARK_WAKE_MS = 60_000;

  private powerState: WakeAdmissionPowerState = 'awake';
  private darkWakeSinceMs = Number.NEGATIVE_INFINITY;
  private protectionUntilMs: number;
  private nextSequence = 0;
  private protectedThroughSequence = 0;
  private lastObservedNow: number;
  private readonly queue = new WakeStartQueue();
  private readonly awakeGate = new WakeAwakeGate();
  /** Every admitted physical start inside the protected rolling wake window. */
  private readonly wakeStarts: number[] = [];
  private readonly activeItems = new Set<WakeStartEntry>();
  private activeLaunches = 0;
  /** Human starts run outside the gate; tracked only so maintenance waits for them. */
  private humanLaunchesInFlight = 0;
  private pumpRunning = false;
  private pumpRequested = false;
  private disposed = false;
  private memoryProbeInFlight = false;
  private memoryProbeController: AbortController | null = null;
  private memoryProbeItem: WakeStartEntry | null = null;
  private memoryWaitHead: WakeStartEntry | null = null;
  private memoryWaitReason: WakeAdmissionMemoryWaitReason | null = null;
  private memoryRetryItem: WakeStartEntry | null = null;
  private memoryRetryDelayMs = WakeAdmission.MEMORY_RETRY_MS;
  private unreadableSinceMs: number | undefined;
  private unreadableFailures = 0;
  private unreadableWarningLogged = false;
  private unreadableAdmitLogged = false;
  private memoryRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private wakeWindowTimer: ReturnType<typeof setTimeout> | null = null;
  /** One watchdog for every held slot, aimed at the earliest hold deadline. */
  private holdWatchdogTimer: ReturnType<typeof setTimeout> | null = null;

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
    this.maxPhysicalLaunches = this.pacingLimit('maxPhysicalLaunches', configuration.maxPhysicalLaunches ?? WAKE_ADMISSION_DEFAULTS.maxPhysicalLaunches);
    const wakeStartWindowMs = this.pacingDuration('automaticContainerWindowMs', configuration.automaticContainerWindowMs ?? WAKE_ADMISSION_DEFAULTS.automaticContainerWindowMs);
    const maxWakeStartsPerWindow = this.pacingLimit('maxAutomaticContainerStartsPerWindow', configuration.maxAutomaticContainerStartsPerWindow ?? WAKE_ADMISSION_DEFAULTS.maxAutomaticContainerStarts);
    // A zero-length window means no rate window at all.
    this.maxWakeStartsPerWindow = wakeStartWindowMs === 0 ? Number.POSITIVE_INFINITY : maxWakeStartsPerWindow;
    this.wakeStartWindowMs = wakeStartWindowMs;
    this.wakeProtectionMs = this.pacingDuration('wakeProtectionMs', configuration.wakeProtectionMs ?? WAKE_ADMISSION_DEFAULTS.wakeProtectionMs);
    this.maxLaunchHoldMs = this.positive('maxLaunchHoldMs', configuration.maxLaunchHoldMs ?? WAKE_ADMISSION_DEFAULTS.maxLaunchHoldMs, true);
    this.inFlightStartReservationBytes = this.nonNegative('inFlightStartReservationBytes',
      configuration.inFlightStartReservationBytes ?? WAKE_ADMISSION_DEFAULTS.inFlightStartReservationBytes);
    this.lastObservedNow = this.readClock();
    this.protectionUntilMs = this.lastObservedNow + this.pacingDuration('startupProtectionMs', configuration.startupProtectionMs ?? WAKE_ADMISSION_DEFAULTS.startupProtectionMs);
  }

  /**
   * Queue one physical start. Safe to call from anywhere, including a previously
   * admitted child's close/exit/data handler or a promise chain from it.
   *
   * A human start is never gated: it starts at once and uses no rate, slot or
   * memory budget. An automatic start may wait, but it only ever rejects with
   * WakeAdmissionCancelledError when it is truly cancelled (its signal aborted or
   * the app shut down) — the gate itself never fails a start.
   */
  admitStart<T>(request: WakeAdmissionRequest, start: WakeAdmissionStartCallback<T>): Promise<T> {
    if (request.kind !== 'container' && request.kind !== 'model-cli') return Promise.reject(new TypeError('Unsupported launch kind.'));

    const priority = request.priority ?? 'automatic';
    if (priority !== 'automatic' && priority !== 'human') return Promise.reject(new TypeError('Unsupported launch priority.'));

    if (this.disposed) return Promise.reject(this.cancelled(request.kind, priority, 'shutdown', 'admit-after-dispose'));
    if (request.signal?.aborted) return Promise.reject(this.cancelled(request.kind, priority, 'aborted', 'signal-aborted-before-admit', request.signal.reason));
    if (priority === 'human') return this.startHuman(request, start);

    return new Promise<T>((resolve, reject) => {
      const now = this.readClock();
      const waiter: WakeStartWaiter = {
        signal: request.signal ?? new AbortController().signal,
        onMemoryWait: request.onMemoryWait,
        memoryWaitNotified: false,
        start: signal => start(signal),
        resolve: value => resolve(value as T),
        reject,
      };
      // Scope the key by kind so a container start never joins a model CLI start.
      const key = request.key ? `${ request.kind }:${ request.key }` : undefined;
      const joined = this.queue.find(key);
      const entry = joined ?? new WakeStartEntry(key, ++this.nextSequence, request.kind);
      entry.add(waiter);
      if (request.signal) {
        waiter.abortListener = () => this.cancelWaiter(entry, waiter);
        request.signal.addEventListener('abort', waiter.abortListener, { once: true });
      }
      if (!joined) {
        this.queue.push(entry);
        if (now < this.protectionUntilMs) this.protectedThroughSequence = entry.sequence;
      }
      this.syncMemoryWaitHead(this.queue.head ?? null);
      if (waiter.signal.aborted) this.cancelWaiter(entry, waiter);
      this.requestPump();
    });
  }

  /**
   * Resolve once the power state is awake. Released by the awake event (resume, unlock
   * fallback, or human wake evidence), never by a timer. Rejects only on abort or shutdown.
   */
  waitUntilAwake(kind: WakeAdmissionLaunchKind, signal?: AbortSignal): Promise<void> {
    if (this.disposed) return Promise.reject(this.cancelled(kind, 'automatic', 'shutdown', 'wait-for-wake-after-dispose'));
    if (signal?.aborted) return Promise.reject(this.cancelled(kind, 'automatic', 'aborted', 'signal-aborted-before-wake-wait', signal.reason));
    if (this.powerState === 'awake') return Promise.resolve();
    return this.awakeGate.wait(signal, signalReason => this.cancelled(kind, 'automatic', 'aborted', 'signal-aborted-while-waiting-for-wake', signalReason));
  }

  /** Human starts bypass the queue, power hold, rate window, slots and memory probe. */
  private async startHuman<T>(request: WakeAdmissionRequest, start: WakeAdmissionStartCallback<T>): Promise<T> {
    this.humanLaunchesInFlight += 1;
    try {
      return await start(request.signal ?? new AbortController().signal);
    } finally {
      this.humanLaunchesInFlight -= 1;
      // Maintenance may have deferred on this launch; let queued work re-check.
      this.requestPump();
    }
  }

  readiness(): WakeAdmissionReadiness {
    const awake = this.powerState === 'awake';
    return { ready: awake, awake, powerState: this.powerState, waitingFor: this.powerState === 'awake' ? undefined : this.powerState };
  }

  status(): WakeAdmissionStatus {
    const now = this.readClock();
    this.pruneWakeStarts(now);
    const head = this.queue.head;
    const waitingFor = this.blockedReason(head, now);
    const maintenance = this.maintenanceDeferral();
    return {
      ...this.readiness(),
      waitingFor,
      memoryWaitReason: waitingFor === 'memory' && head !== undefined && this.memoryWaitHead === head ? this.memoryWaitReason ?? undefined : undefined,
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
    if (this.activeLaunches > 0 || this.humanLaunchesInFlight > 0) reasons.push('launch-active');
    if (this.memoryWaitHead !== null && this.queue.head === this.memoryWaitHead) reasons.push('memory');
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
    this.clearMemoryRetryTimer();
    this.protectWakeBacklog();
    this.awakeGate.release();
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
    this.protectWakeBacklog();
    if (this.powerState === 'awake') this.requestPump();
  }

  /** Wake-rate protection covers the backlog queued across a wake; disabled when wakeProtectionMs is 0. */
  private protectWakeBacklog(): void {
    if (this.wakeProtectionMs === 0) return;
    this.protectedThroughSequence = Math.max(this.protectedThroughSequence, this.nextSequence);
    this.extendProtection(this.wakeProtectionMs);
  }

  /** Cancel queued requests and release all admission timers during app shutdown. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.queue.length > 0) {
      this.logger.warn('Wake admission cancelled queued starts at shutdown.', { queuedLaunches: this.queue.length });
    }
    this.clearWakeWindowTimer();
    this.clearMemoryRetryTimer();
    this.clearHoldWatchdog();
    this.memoryProbeController?.abort();
    this.memoryProbeController = null;
    this.memoryProbeInFlight = false;
    this.memoryProbeItem = null;
    this.awakeGate.cancelAll(() => new WakeAdmissionCancelledError('shutdown'));
    for (const entry of this.queue.drain()) {
      entry.state = 'cancelled';
      for (const waiter of entry.takeAll()) {
        this.detachAbortListener(waiter);
        this.setMemoryWait(waiter, false);
        waiter.reject(new WakeAdmissionCancelledError('shutdown'));
      }
    }
    this.syncMemoryWaitHead(null);
    this.memoryWaitHead = null;
    this.pumpRequested = false;
  }

  private pump(): void {
    if (this.disposed) return;
    while (this.queue.length > 0) {
      const next = this.queue.head;
      if (!next) return;
      this.syncMemoryWaitHead(next);
      if (this.powerState !== 'awake') return;
      if (next.abandoned) {
        this.cancelEntry(next);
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
    this.syncMemoryWaitHead(null);
  }

  /** The drainer's only memory probe: at most one is ever in flight. */
  private checkMemoryBeforeStart(item: WakeStartEntry): void {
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
    item: WakeStartEntry,
    result: WakeAdmissionMemoryReadResult,
    controller: AbortController,
  ): void {
    this.memoryProbeInFlight = false;
    if (this.memoryProbeItem === item) this.memoryProbeItem = null;
    if (this.memoryProbeController === controller) this.memoryProbeController = null;
    if (this.disposed) return;
    if (item.state !== 'queued' || this.queue.head !== item) {
      this.requestPump();
      return;
    }
    if (this.powerState !== 'awake') return;
    if (item.abandoned) {
      this.cancelEntry(item);
      return;
    }

    let admitted = false;
    if (result.status === 'unavailable' && (result.reason === 'backend_not_started' || result.reason === 'not_applicable')) {
      // No owned VM is available to protect, even if an earlier reading was low.
      this.resetUnreadableMemoryTracking();
      admitted = true;
    } else if (result.status === 'available') {
      this.resetUnreadableMemoryTracking();
      // One cached reading can serve a whole burst, so every start still in flight holds
      // a reservation against it. Released when that start settles (releaseSlot).
      admitted = this.headroomAfterReservations(result.availableBytes) >= WAKE_ADMISSION_DEFAULTS.vmMemoryFloorBytes;
    } else {
      const now = this.readClock();
      const firstUnavailableAtMs = this.unreadableSinceMs ?? now;
      const consecutiveFailures = this.unreadableFailures + 1;
      this.unreadableSinceMs = firstUnavailableAtMs;
      this.unreadableFailures = consecutiveFailures;
      const unavailableDurationMs = Math.max(0, now - firstUnavailableAtMs);
      this.warnForUnavailableMemory(result.reason, unavailableDurationMs, consecutiveFailures);
      // A probe that keeps failing is not evidence of low memory; never hold a start on it forever.
      if (unavailableDurationMs >= WAKE_ADMISSION_DEFAULTS.memoryUnreadableAdmitAfterMs) {
        admitted = true;
        this.logUnreadableAdmit(result.reason, unavailableDurationMs, consecutiveFailures);
      }
    }

    if (!admitted) {
      const reason: WakeAdmissionMemoryWaitReason = result.status === 'available' ? 'memory_low' : 'memory_unreadable';
      this.setMemoryWaitForQueuedItems(reason);
      if (!this.disposed && item.state === 'queued' && this.queue.head === item) this.scheduleMemoryRetry(item);
      return;
    }

    this.memoryRetryDelayMs = WakeAdmission.MEMORY_RETRY_MS;
    this.clearMemoryWaitForQueuedItems();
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

  /** Reading minus one reservation per admitted background start that has not settled yet. */
  private headroomAfterReservations(availableBytes: number): number {
    return availableBytes - this.activeItems.size * this.inFlightStartReservationBytes;
  }

  private isFreshMemoryReading(result: WakeAdmissionMemoryReadResult): boolean {
    return result.status === 'available' && Number.isSafeInteger(result.availableBytes) && result.availableBytes >= 0 &&
      Number.isFinite(result.ageMs) && result.ageMs >= 0 && result.ageMs <= WakeAdmission.MAX_MEMORY_AGE_MS;
  }

  /**
   * One drainer-owned backoff retry while the head is held on memory (low or unreadable).
   * There is no memory-change event source, so without this a low reading with no other
   * activity would hold the backlog forever. It doubles up to MEMORY_RETRY_MAX_MS, so the
   * 30s unreadable-admit rule is still reached, and resets after any admit or power event.
   */
  private scheduleMemoryRetry(item: WakeStartEntry): void {
    if (this.memoryRetryTimer !== null || this.disposed) return;
    this.memoryRetryItem = item;
    const delayMs = this.memoryRetryDelayMs;
    this.memoryRetryDelayMs = Math.min(delayMs * 2, WakeAdmission.MEMORY_RETRY_MAX_MS);
    this.memoryRetryTimer = this.timers.setTimeout(() => {
      this.memoryRetryTimer = null;
      this.memoryRetryItem = null;
      if (!this.disposed) this.requestPump();
    }, delayMs);
  }

  private beginLaunch(item: WakeStartEntry): void {
    if (item.state !== 'queued' || !this.queue.remove(item)) return;
    item.state = 'starting';
    for (const waiter of item.waiters) this.setMemoryWait(waiter, false);
    this.clearMemoryWait(item);
    // Joined waiters run one after another; each keeps listening for its own abort
    // until its start begins, so a waiter cancelled behind a slow start is rejected at once.
    for (const waiter of item.beginStarting()) {
      this.attachAbortListener(waiter, () => this.cancelStarter(item, waiter));
    }
    this.syncMemoryWaitHead(this.queue.head ?? null);
    item.slotHeld = true;
    this.activeItems.add(item);
    this.activeLaunches += 1;
    const now = this.readClock();
    this.wakeStarts.push(now);
    item.holdDeadlineMs = now + this.maxLaunchHoldMs;
    this.scheduleHoldWatchdog();
    this.clearWakeWindowTimer();
    void this.completeLaunch(item);
  }

  /**
   * Runs each joined waiter's own start, in join order, inside the entry's one slot. A
   * waiter that aborted before its turn is cancelled quietly and never started.
   */
  private async completeLaunch(item: WakeStartEntry): Promise<void> {
    try {
      for (let waiter = item.nextStarter(); waiter !== undefined; waiter = item.nextStarter()) {
        this.detachAbortListener(waiter);
        if (waiter.signal.aborted) {
          waiter.reject(this.cancelled(item.kind, 'automatic', 'aborted', 'signal-aborted-before-start', waiter.signal.reason));
          continue;
        }
        try {
          waiter.resolve(await waiter.start(waiter.signal));
        } catch (error) {
          waiter.reject(error);
        }
      }
    } finally {
      item.state = 'complete';
      this.releaseSlot(item);
    }
  }

  /** A joined waiter aborted after its entry was admitted but before its own start began. */
  private cancelStarter(item: WakeStartEntry, waiter: WakeStartWaiter): void {
    if (!item.removeStarter(waiter)) return;
    this.detachAbortListener(waiter);
    waiter.reject(this.cancelled(item.kind, 'automatic', 'aborted', 'signal-aborted-before-start', waiter.signal.reason));
  }

  /**
   * Idempotent: a late settle after the hold bound fired never releases twice. Freeing a
   * slot also frees its memory reservation, so a head held on memory re-checks now
   * (event-driven) instead of waiting out the backoff timer.
   */
  private releaseSlot(item: WakeStartEntry): void {
    if (!item.slotHeld) return;
    item.slotHeld = false;
    this.activeItems.delete(item);
    this.activeLaunches -= 1;
    this.scheduleHoldWatchdog();
    if (this.inFlightStartReservationBytes > 0 && this.memoryRetryTimer !== null) this.clearMemoryRetryTimer();
    this.requestPump();
  }

  /**
   * Joined waiters stranded behind a start that never settled go back in the queue as
   * their own entry (or join the key's queued one), so they are admitted normally.
   */
  private requeueStarters(item: WakeStartEntry, waiters: WakeStartWaiter[]): void {
    if (waiters.length === 0 || this.disposed) return;
    const joined = this.queue.find(item.key);
    const entry = joined ?? new WakeStartEntry(item.key, ++this.nextSequence, item.kind);
    for (const waiter of waiters) {
      this.detachAbortListener(waiter);
      entry.add(waiter);
      this.attachAbortListener(waiter, () => this.cancelWaiter(entry, waiter));
    }
    if (!joined) this.queue.push(entry);
    for (const waiter of waiters) {
      if (waiter.signal.aborted) this.cancelWaiter(entry, waiter);
    }
    this.syncMemoryWaitHead(this.queue.head ?? null);
    this.requestPump();
  }

  /** Aim the single hold watchdog at the earliest held slot's deadline. */
  private scheduleHoldWatchdog(): void {
    this.clearHoldWatchdog();
    if (this.disposed) return;
    let earliest = Number.POSITIVE_INFINITY;
    for (const item of this.activeItems) {
      if (item.slotHeld) earliest = Math.min(earliest, item.holdDeadlineMs);
    }
    if (!Number.isFinite(earliest)) return;
    this.holdWatchdogTimer = this.timers.setTimeout(() => {
      this.holdWatchdogTimer = null;
      this.reclaimExpiredSlots();
    }, Math.max(0, earliest - this.readClock()));
  }

  private reclaimExpiredSlots(): void {
    if (this.disposed) return;
    const now = this.readClock();
    for (const item of [...this.activeItems]) {
      if (!item.slotHeld || item.holdDeadlineMs > now) continue;
      const stranded = item.takeStarters();
      this.logger.warn('Wake admission reclaimed a launch slot held past maxLaunchHoldMs.', {
        kind: item.kind, priority: 'automatic', maxLaunchHoldMs: this.maxLaunchHoldMs, requeuedWaiters: stranded.length,
      });
      this.releaseSlot(item);
      this.requeueStarters(item, stranded);
    }
    this.scheduleHoldWatchdog();
  }

  private clearHoldWatchdog(): void {
    if (this.holdWatchdogTimer === null) return;
    this.timers.clearTimeout(this.holdWatchdogTimer);
    this.holdWatchdogTimer = null;
  }

  private blockedReason(item: WakeStartEntry | undefined, now: number): WakeAdmissionWaitReason | undefined {
    if (this.powerState !== 'awake') return this.powerState;
    if (this.activeLaunches >= this.maxPhysicalLaunches) return 'slot';
    if (!item) return undefined;
    if (this.isWakeRateLimited(item, now)) return 'wake-rate';
    return this.memoryWaitHead === item ? 'memory' : undefined;
  }

  private isWakeRateLimited(item: WakeStartEntry, now = this.readClock()): boolean {
    if (!Number.isFinite(this.maxWakeStartsPerWindow)) return false;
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

  /**
   * One waiter aborted while queued: reject only that waiter, quietly and without retry.
   * The entry leaves the queue only once its last waiter is gone.
   */
  private cancelWaiter(entry: WakeStartEntry, waiter: WakeStartWaiter): void {
    if (entry.state !== 'queued' || !entry.remove(waiter)) return;
    this.detachAbortListener(waiter);
    this.setMemoryWait(waiter, false);
    waiter.reject(this.cancelled(entry.kind, 'automatic', 'aborted', 'signal-aborted-while-queued', waiter.signal.reason));
    if (entry.empty) this.removeEntry(entry);
    this.requestPump();
  }

  /** Every waiter on this entry aborted: cancel them all and drop the entry. */
  private cancelEntry(entry: WakeStartEntry): void {
    if (entry.state !== 'queued') return;
    for (const waiter of [...entry.waiters]) this.cancelWaiter(entry, waiter);
    if (entry.state === 'queued') this.removeEntry(entry);
  }

  private removeEntry(entry: WakeStartEntry): void {
    if (!this.queue.remove(entry)) return;
    entry.state = 'cancelled';
    this.clearMemoryWait(entry);
    this.syncMemoryWaitHead(this.queue.head ?? null);
    if (this.queue.length === 0) this.clearWakeWindowTimer();
    this.requestPump();
  }

  private attachAbortListener(waiter: WakeStartWaiter, listener: () => void): void {
    this.detachAbortListener(waiter);
    waiter.abortListener = listener;
    waiter.signal.addEventListener('abort', listener, { once: true });
  }

  private detachAbortListener(waiter: WakeStartWaiter): void {
    if (!waiter.abortListener) return;
    waiter.signal.removeEventListener('abort', waiter.abortListener);
    waiter.abortListener = undefined;
  }

  private setMemoryWait(
    item: WakeStartWaiter,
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

  private clearMemoryWait(item: WakeStartEntry): void {
    for (const waiter of item.waiters) this.setMemoryWait(waiter, false);
    if (this.memoryWaitHead === item) this.memoryWaitHead = null;
    if (this.memoryRetryItem === item) this.clearMemoryRetryTimer();
  }

  private syncMemoryWaitHead(item: WakeStartEntry | null): void {
    if (!item) {
      this.clearMemoryWaitForQueuedItems();
      this.resetUnreadableMemoryTracking();
      return;
    }
    if (this.memoryWaitReason === null) {
      this.memoryWaitHead = null;
      return;
    }
    this.memoryWaitHead = item;
    for (const queuedItem of this.queue) {
      for (const waiter of queuedItem.waiters) this.setMemoryWait(waiter, true, this.memoryWaitReason);
    }
  }

  private setMemoryWaitForQueuedItems(reason: WakeAdmissionMemoryWaitReason): void {
    this.memoryWaitReason = reason;
    this.memoryWaitHead = this.queue.head ?? null;
    for (const queuedItem of this.queue) {
      for (const waiter of queuedItem.waiters) this.setMemoryWait(waiter, true, reason);
    }
  }

  private clearMemoryWaitForQueuedItems(): void {
    this.memoryWaitReason = null;
    this.memoryWaitHead = null;
    for (const queuedItem of this.queue) {
      for (const waiter of queuedItem.waiters) this.setMemoryWait(waiter, false);
    }
  }

  private resetUnreadableMemoryTracking(): void {
    this.unreadableSinceMs = undefined;
    this.unreadableFailures = 0;
    this.unreadableWarningLogged = false;
    this.unreadableAdmitLogged = false;
  }

  private logUnreadableAdmit(reason: string, durationMs: number, consecutiveFailures: number): void {
    if (this.unreadableAdmitLogged) return;
    this.unreadableAdmitLogged = true;
    this.logger.warn('Wake admission is admitting starts because VM memory stayed unreadable.', {
      reason,
      unavailableDurationMs: durationMs,
      consecutiveFailures,
      admitAfterMs: WAKE_ADMISSION_DEFAULTS.memoryUnreadableAdmitAfterMs,
    });
  }

  private warnForUnavailableMemory(reason: string, durationMs: number, consecutiveFailures: number): void {
    if (durationMs < WakeAdmission.MEMORY_UNREADABLE_WARNING_AFTER_MS || this.unreadableWarningLogged) return;
    this.unreadableWarningLogged = true;
    this.logger.warn('Wake admission is waiting after continuous unreadable VM memory probes.', {
      reason,
      unavailableDurationMs: durationMs,
      consecutiveFailures,
    });
  }

  private invalidateMemoryProbeStateForPowerEvent(): void {
    this.resetUnreadableMemoryTracking();
    this.memoryRetryDelayMs = WakeAdmission.MEMORY_RETRY_MS;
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

  /** A count limit; 0 or Infinity disables it (returns Infinity). */
  private pacingLimit(name: string, value: number): number {
    if (value === 0 || value === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY;
    return this.positive(name, value, true);
  }

  /** A pacing duration; 0 or Infinity disables it (returns 0). */
  private pacingDuration(name: string, value: number): number {
    if (value === 0 || value === Number.POSITIVE_INFINITY) return 0;
    return this.positive(name, value, true);
  }

  /** A byte amount; 0 disables it. */
  private nonNegative(name: string, value: number): number {
    if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${ name } must be a non-negative safe integer.`);
    return value;
  }

  private positive(name: string, value: number, integer = false): number {
    if (!Number.isFinite(value) || value <= 0 || integer && !Number.isSafeInteger(value)) {
      throw new TypeError(`${ name } must be a positive ${ integer ? 'safe integer' : 'finite number' }.`);
    }
    return value;
  }

  /** Builds the neutral cancellation and names its cause in the log so an incident is traceable. */
  private cancelled(
    kind: WakeAdmissionRequest['kind'],
    priority: string,
    cancelReason: 'aborted' | 'shutdown',
    where: string,
    signalReason?: unknown,
  ): WakeAdmissionCancelledError {
    this.logger.warn('Wake admission start cancelled.', {
      kind,
      priority,
      cancelReason,
      where,
      signalReason: this.describeReason(signalReason),
      powerState: this.powerState,
      activeLaunches: this.activeLaunches,
      queuedLaunches: this.queue.length,
    });
    return new WakeAdmissionCancelledError(cancelReason, signalReason);
  }

  private describeReason(reason: unknown): string | undefined {
    if (reason === undefined) return undefined;
    if (reason instanceof Error) return `${ reason.name }: ${ reason.message }`;
    try {
      return typeof reason === 'string' ? reason : JSON.stringify(reason);
    } catch {
      return String(reason);
    }
  }
}
