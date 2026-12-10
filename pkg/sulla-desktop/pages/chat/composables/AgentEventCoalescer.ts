/*
 * Sulla Desktop · https://sulladesktop.com
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 * "Sulla" is a trademark. See TRADEMARK.md.
 */

/**
 * Rate-limits avatar animations in the worker chart.
 *
 * Each event id is admitted once (bounded memory), and each agent gets at most
 * one avatar change per window. Events that arrive inside an agent's window are
 * coalesced into the change already showing instead of queuing behind it.
 */
export class AgentEventCoalescer {
  static readonly windowMs = 250;
  static readonly maxRememberedEventIds = 512;

  private readonly lastAdmittedAt = new Map<string, number>();
  private readonly seenEventIds = new Set<string>();

  public constructor(
    private readonly now: () => number = Date.now,
    private readonly windowMs = AgentEventCoalescer.windowMs,
    private readonly maxRememberedEventIds = AgentEventCoalescer.maxRememberedEventIds,
  ) {}

  /** Returns true when this agent may animate now for this event. */
  admit(agentId: string, eventId?: string): boolean {
    if (eventId !== undefined) {
      if (this.seenEventIds.has(eventId)) return false;
      this.rememberEventId(eventId);
    }
    const at = this.now();
    const last = this.lastAdmittedAt.get(agentId);
    if (last !== undefined && at - last < this.windowMs) return false;
    this.lastAdmittedAt.set(agentId, at);
    return true;
  }

  /** Filters a batch of agents to those that may animate now. */
  admitAll(agentIds: readonly string[]): string[] {
    return agentIds.filter(agentId => this.admit(agentId));
  }

  clear(): void {
    this.lastAdmittedAt.clear();
    this.seenEventIds.clear();
  }

  private rememberEventId(eventId: string): void {
    this.seenEventIds.add(eventId);
    if (this.seenEventIds.size <= this.maxRememberedEventIds) return;
    const oldest = this.seenEventIds.values().next().value;
    if (oldest !== undefined) this.seenEventIds.delete(oldest);
  }
}
