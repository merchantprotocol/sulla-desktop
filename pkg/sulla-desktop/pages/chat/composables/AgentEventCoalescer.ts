/*
 * Sulla Desktop · https://sulladesktop.com
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 * "Sulla" is a trademark. See TRADEMARK.md.
 */

/**
 * Rate-limits avatar animations in the worker chart.
 *
 * Each event id is considered once (bounded memory), and each key gets at most
 * one avatar change per window. An event that arrives inside its key's window is
 * dropped, not queued: the change already showing stands in for it, and its id
 * is still consumed so a later re-delivery cannot replay it as a late blink.
 *
 * Keys are opaque. Callers own their key space: in the worker chart, action
 * blips are keyed by agent-state row key and snippet ticks by the status
 * event's agent id, so the two streams are rate-limited independently and do
 * not suppress each other. Both drive the same avatar, which is acceptable
 * because each is an animation-only tick with no state behind it.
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

  /** True when `agentId` may animate now. A rejected event is dropped and its id stays consumed. */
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

  /** Filters a batch of keys to those that may animate now; the rest are dropped. */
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
