// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Fleet-wide cap on agent-requested foreground tabs.
 *
 * Agent-opened tabs (spawn_agent chat tabs, browser tabs) open in the
 * background by default. An agent may ask for one foreground tab when it truly
 * needs it (a site that only works in a focused tab, a demo the human must
 * see) by giving a reason. At most one agent-requested foreground tab may be
 * held at a time across every agent, so a mass spawn can never flood the
 * human's screen. Every grant and refusal is logged with its reason.
 *
 * The lease expires on its own after `ttlMs` so a crashed holder can never
 * block foreground requests forever. The holder releases it when its tab
 * closes or it is done.
 */

export interface ForegroundLeaseClock {
  now(): number;
}

export class SystemForegroundLeaseClock implements ForegroundLeaseClock {
  now(): number { return Date.now(); }
}

export interface ForegroundLeaseRequest {
  /** Stable id of the requesting agent run (job id, thread id or agent id). */
  holderId: string;
  /** Desktop tab id (chat tab contract id or browser asset id) being foregrounded. */
  tabId:    string;
  /** Why this tab must be in the foreground. Required and non-blank. */
  reason:   string;
}

export interface ForegroundLease extends ForegroundLeaseRequest {
  grantedAt: number;
  expiresAt: number;
}

export type ForegroundLeaseDecision =
  | { granted: true; lease: ForegroundLease }
  | { granted: false; refusal: 'reason_required' | 'cap_reached'; heldBy?: ForegroundLease; message: string };

export interface ForegroundLeaseLogger {
  info(message: string, data: Record<string, unknown>): void;
}

export class ConsoleForegroundLeaseLogger implements ForegroundLeaseLogger {
  info(message: string, data: Record<string, unknown>): void {
    console.log(`[AgentForegroundTabLease] ${ message }`, data);
  }
}

export const FOREGROUND_LEASE_TTL_MS = 30 * 60 * 1000;
const MIN_REASON_LENGTH = 8;

export class AgentForegroundTabLease {
  private current: ForegroundLease | null = null;

  constructor(
    private readonly clock: ForegroundLeaseClock = new SystemForegroundLeaseClock(),
    private readonly logger: ForegroundLeaseLogger = new ConsoleForegroundLeaseLogger(),
    private readonly ttlMs: number = FOREGROUND_LEASE_TTL_MS,
  ) {}

  /** Ask for the single foreground slot. Re-requesting by the same holder/tab renews it. */
  request(input: ForegroundLeaseRequest): ForegroundLeaseDecision {
    const reason = String(input.reason ?? '').trim();
    if (reason.length < MIN_REASON_LENGTH) {
      this.logger.info('foreground refused: reason required', { holderId: input.holderId, tabId: input.tabId });
      return { granted: false, refusal: 'reason_required', message: `A foreground tab needs an explicit reason (at least ${ MIN_REASON_LENGTH } characters). The tab opens in the background instead.` };
    }

    const held = this.active();
    if (held && !(held.holderId === input.holderId && held.tabId === input.tabId)) {
      this.logger.info('foreground refused: cap reached', { holderId: input.holderId, tabId: input.tabId, reason, heldBy: held.holderId, heldTab: held.tabId });
      return { granted: false, refusal: 'cap_reached', heldBy: { ...held }, message: `Another agent already holds the one foreground tab (${ held.tabId }, reason: ${ held.reason }). The tab opens in the background instead.` };
    }

    const now = this.clock.now();
    this.current = { holderId: input.holderId, tabId: input.tabId, reason, grantedAt: now, expiresAt: now + this.ttlMs };
    this.logger.info('foreground granted', { holderId: input.holderId, tabId: input.tabId, reason });
    return { granted: true, lease: { ...this.current } };
  }

  /** Release the slot when the foreground tab closes or the holder is done. */
  release(tabId: string): boolean {
    const held = this.active();
    if (!held || held.tabId !== tabId) return false;
    this.logger.info('foreground released', { holderId: held.holderId, tabId });
    this.current = null;
    return true;
  }

  /** Release every lease held by a holder (job returned, stopped or died). */
  releaseHolder(holderId: string): boolean {
    const held = this.active();
    if (!held || held.holderId !== holderId) return false;
    return this.release(held.tabId);
  }

  /** The live lease, or null when the slot is free. */
  active(): ForegroundLease | null {
    if (this.current && this.current.expiresAt <= this.clock.now()) {
      this.logger.info('foreground lease expired', { holderId: this.current.holderId, tabId: this.current.tabId });
      this.current = null;
    }
    return this.current ? { ...this.current } : null;
  }
}

/** Process-wide instance shared by spawn_agent, browser tab tools and desktop tab tools. */
export class AgentForegroundTabLeaseRegistry {
  private static instance: AgentForegroundTabLease | null = null;

  static get(): AgentForegroundTabLease {
    if (!this.instance) this.instance = new AgentForegroundTabLease();
    return this.instance;
  }

  /** Test seam: install a lease with a fake clock. */
  static install(lease: AgentForegroundTabLease | null): void {
    this.instance = lease;
  }
}
