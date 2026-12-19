// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { MemoryDomain } from './MemoryDomainCatalog';

export type InboxWakeReason = 'notified' | 'settled' | 'deferred' | 'requeued' | 'reclaimed' | 'startup';
export type InboxWakeListener = (domain: MemoryDomain, reason: InboxWakeReason) => void;

export interface WakeTimerPort {
  set(callback: () => void, delayMs: number): unknown;
  clear(handle: unknown): void;
}

/** Node timers, unref'd so a pending wake never keeps the process alive. */
export class NodeWakeTimers implements WakeTimerPort {
  set(callback: () => void, delayMs: number): unknown {
    const handle = setTimeout(callback, delayMs);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  }

  clear(handle: unknown): void {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  }
}

/**
 * In-process wake fan-out for idle singleton writers. Listeners are per
 * domain; delayed wakes are deduplicated per domain so a burst of notifies
 * arms at most one timer (the earliest one wins).
 */
export class MemoryWriterInboxWakeHub {
  private readonly listeners = new Map<MemoryDomain, Set<InboxWakeListener>>();
  private readonly pendingTimers = new Map<MemoryDomain, { handle: unknown; dueAt: number }>();

  constructor(
    private readonly timers: WakeTimerPort = new NodeWakeTimers(),
    private readonly now: () => number = Date.now,
    private readonly logger: { warn: (...args: unknown[]) => void } = console,
  ) {}

  subscribe(domain: MemoryDomain, listener: InboxWakeListener): () => void {
    const set = this.listeners.get(domain) ?? new Set<InboxWakeListener>();
    set.add(listener);
    this.listeners.set(domain, set);

    return () => {
      set.delete(listener);
      if (!set.size) this.listeners.delete(domain);
    };
  }

  /** Wake listeners now. A listener that throws never affects the others or the caller. */
  wake(domain: MemoryDomain, reason: InboxWakeReason): void {
    for (const listener of [...(this.listeners.get(domain) ?? [])]) {
      try {
        listener(domain, reason);
      } catch (error) {
        this.logger.warn('[MemoryWriterInbox] wake listener failed', { domain, reason, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  /** Wake after delayMs unless an earlier wake for the domain is already armed. */
  wakeLater(domain: MemoryDomain, reason: InboxWakeReason, delayMs: number): void {
    const dueAt = this.now() + Math.max(0, delayMs);
    const existing = this.pendingTimers.get(domain);
    if (existing && existing.dueAt <= dueAt) return;
    if (existing) this.timers.clear(existing.handle);

    const handle = this.timers.set(() => {
      if (this.pendingTimers.get(domain)?.handle === handle) this.pendingTimers.delete(domain);
      this.wake(domain, reason);
    }, Math.max(0, delayMs));
    this.pendingTimers.set(domain, { handle, dueAt });
  }

  dispose(): void {
    for (const { handle } of this.pendingTimers.values()) this.timers.clear(handle);
    this.pendingTimers.clear();
    this.listeners.clear();
  }
}
