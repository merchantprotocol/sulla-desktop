// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { CaffeinateSystemSleepAssertion, ElectronKeepAwakePowerSource } from './SystemSleepAdapters';

import type { KeepAwakeLogger, SystemSleepAssertion } from './RemoteAccessKeepAwake';

export interface InboundWakePowerSource {
  isOnBatteryPower(): boolean;
}

export interface InboundWakeTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface InboundWakeHoldOptions {
  /** Longest a single inbound may keep the Mac awake if nothing releases it. */
  maxHoldMs?: number;
  /** How long a released hold lingers so a queued follow-up turn can start. */
  releaseGraceMs?: number;
}

/**
 * Short system-sleep hold taken the moment an inbound message reaches this Mac.
 *
 * An unattended Mac in Maintenance Sleep / DarkWake wakes for a few seconds,
 * receives the relay or Agent-DM signal, and goes back to sleep before the turn
 * starts, so the sender waits out the next sleep window (~117 s observed).
 * Each inbound takes a keyed hold (AC power only) that lasts until its run ends
 * or `maxHoldMs` passes, whichever is first. Keys are independent: the shared
 * caffeinate assertion is released only when no key is held. Re-holding a key
 * extends it. It reuses the same caffeinate -i -s assertion as the opt-in
 * keep-awake, under its own label, so neither can release the other.
 */
export class InboundWakeHold {
  static readonly HOLD_LABEL = 'inbound-wake-hold';
  static readonly DEFAULT_MAX_HOLD_MS = 3 * 60_000;
  static readonly DEFAULT_RELEASE_GRACE_MS = 5_000;
  /** A body-free live-event signal only bridges the fetch; the thread hold takes over on delivery. */
  static readonly SIGNAL_HOLD_MS = 60_000;

  private readonly holds = new Map<string, { timer: unknown; expiresAt: number }>();
  private readonly maxHoldMs: number;
  private readonly releaseGraceMs: number;
  private assertionHeld = false;

  constructor(
    private readonly power: InboundWakePowerSource,
    private readonly assertion: SystemSleepAssertion,
    private readonly timers: InboundWakeTimers,
    private readonly now: () => number,
    private readonly logger: KeepAwakeLogger,
    options: InboundWakeHoldOptions = {},
  ) {
    this.maxHoldMs = options.maxHoldMs ?? InboundWakeHold.DEFAULT_MAX_HOLD_MS;
    this.releaseGraceMs = options.releaseGraceMs ?? InboundWakeHold.DEFAULT_RELEASE_GRACE_MS;
  }

  get holding(): boolean {
    return this.assertionHeld;
  }

  heldKeys(): string[] {
    return [...this.holds.keys()];
  }

  /** Takes (or extends) the hold for `key`. Never throws: a wake hold must not block delivery. */
  hold(key: string, reason: string, ttlMs = this.maxHoldMs): void {
    try {
      if (!key || this.onBattery()) return;
      this.arm(key, Math.min(Math.max(0, ttlMs), this.maxHoldMs));
      this.sync(`${ reason } (${ key })`);
    } catch (error) {
      this.logger.log(`[InboundWakeHold] hold failed: ${ error instanceof Error ? error.message : 'unknown error' }`);
    }
  }

  /** The run for `key` finished (or failed): shorten the hold to the release grace. */
  release(key: string): void {
    const current = this.holds.get(key);
    if (!current) return;
    if (this.releaseGraceMs <= 0) {
      this.drop(key, 'run ended');
      return;
    }
    if (current.expiresAt - this.now() > this.releaseGraceMs) this.arm(key, this.releaseGraceMs);
  }

  releaseAll(): void {
    for (const key of [...this.holds.keys()]) this.drop(key, 'released all', false);
    this.sync('released all');
  }

  private arm(key: string, ms: number): void {
    const existing = this.holds.get(key);
    if (existing) this.timers.clearTimeout(existing.timer);
    const timer = this.timers.setTimeout(() => this.drop(key, 'hold expired'), ms);
    this.holds.set(key, { timer, expiresAt: this.now() + ms });
  }

  private drop(key: string, reason: string, syncAfter = true): void {
    const existing = this.holds.get(key);
    if (!existing) return;
    this.timers.clearTimeout(existing.timer);
    this.holds.delete(key);
    if (syncAfter) this.sync(`${ reason } (${ key })`);
  }

  private onBattery(): boolean {
    try {
      return this.power.isOnBatteryPower();
    } catch {
      return true; // Unknown power source: don't hold.
    }
  }

  private sync(reason: string): void {
    const shouldHold = this.holds.size > 0;
    if (shouldHold === this.assertionHeld) return;
    this.assertionHeld = shouldHold;
    if (shouldHold) this.assertion.acquire(InboundWakeHold.HOLD_LABEL);
    else this.assertion.release(InboundWakeHold.HOLD_LABEL);
    this.logger.log(`[InboundWakeHold] ${ shouldHold ? 'holding' : 'released' } system-sleep assertion: ${ reason }`);
  }
}

class NodeInboundWakeTimers implements InboundWakeTimers {
  setTimeout(callback: () => void, ms: number): unknown {
    const handle = setTimeout(callback, ms);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  }

  clearTimeout(handle: unknown): void { clearTimeout(handle as ReturnType<typeof setTimeout>) }
}

/** The main process's one instance. */
export const inboundWakeHold = new InboundWakeHold(
  new ElectronKeepAwakePowerSource(),
  new CaffeinateSystemSleepAssertion(),
  new NodeInboundWakeTimers(),
  () => Date.now(),
  { log: line => console.log(line) },
);
