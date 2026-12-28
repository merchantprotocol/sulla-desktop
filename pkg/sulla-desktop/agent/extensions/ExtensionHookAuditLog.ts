// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { HookAuditEvent } from './HookRegistry';

/** Durable home of the bounded extension-hook audit trail. */
export interface ExtensionHookAuditStorage {
  read(): Promise<HookAuditEvent[]>;
  write(events: HookAuditEvent[]): Promise<void>;
}

/** Keeps the audit trail in the `extensionHookAuditEvents` setting, where the permissions UI reads it. */
export class SettingsExtensionHookAuditStorage implements ExtensionHookAuditStorage {
  private static readonly property = 'extensionHookAuditEvents';

  async read(): Promise<HookAuditEvent[]> {
    const { SullaSettingsModel } = await import('../database/models/SullaSettingsModel');
    const events = await SullaSettingsModel.get(SettingsExtensionHookAuditStorage.property, []);

    return Array.isArray(events) ? events : [];
  }

  async write(events: HookAuditEvent[]): Promise<void> {
    const { SullaSettingsModel } = await import('../database/models/SullaSettingsModel');
    await SullaSettingsModel.set(SettingsExtensionHookAuditStorage.property, events, 'json');
  }
}

export interface ExtensionHookAuditLogOptions {
  /** Last N events kept durably. */
  limit?: number;
  /** Batching delay between the first unpersisted event and its write. */
  flushDelayMs?: number;
  /** An event identical to one persisted within this window is delivered live but not persisted again. */
  repeatWindowMs?: number;
  now?: () => number;
}

/**
 * Batches hook audit events into the durable trail without rewriting it on every hook call.
 *
 * Every hook invocation emits an event, so with a registered-but-ungranted hook each tool
 * or model call produced an identical `permission_denied` event, and the trail's settings
 * row (read + rewrite of up to 500 events) was rewritten every second while agents ran.
 * Live listeners still receive every event; the durable trail records an identical event
 * (same extension, hook, outcome and detail) at most once per repeat window, so an idle
 * or unchanged stream queues nothing and writes nothing.
 */
export class ExtensionHookAuditLog {
  private readonly listeners = new Set<(event: HookAuditEvent) => void>();
  private readonly lastPersistedAt = new Map<string, number>();
  private pending: HookAuditEvent[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private writeChain: Promise<void> = Promise.resolve();
  private readonly limit: number;
  private readonly flushDelayMs: number;
  private readonly repeatWindowMs: number;
  private readonly now: () => number;

  constructor(private readonly storage: ExtensionHookAuditStorage, options: ExtensionHookAuditLogOptions = {}) {
    this.limit = options.limit ?? 500;
    this.flushDelayMs = options.flushDelayMs ?? 1_000;
    this.repeatWindowMs = options.repeatWindowMs ?? 60_000;
    this.now = options.now ?? Date.now;
  }

  subscribe(listener: (event: HookAuditEvent) => void): () => void {
    this.listeners.add(listener);

    return () => { this.listeners.delete(listener) };
  }

  record(event: HookAuditEvent): void {
    for (const listener of this.listeners) {
      try { listener(event) } catch { /* listeners never affect hooks */ }
    }
    if (this.isRecentRepeat(event)) return;
    this.pending.push(event);
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), this.flushDelayMs);
  }

  async list(): Promise<HookAuditEvent[]> {
    return await this.storage.read();
  }

  private isRecentRepeat(event: HookAuditEvent): boolean {
    const key = JSON.stringify([event.extensionId, event.hook, event.outcome, event.detail ?? null]);
    const now = this.now();
    const last = this.lastPersistedAt.get(key);
    if (last !== undefined && now - last < this.repeatWindowMs) return true;
    this.lastPersistedAt.set(key, now);
    // Keys only matter inside the window; drop stale ones so the map stays bounded.
    if (this.lastPersistedAt.size > this.limit) {
      for (const [staleKey, at] of this.lastPersistedAt) if (now - at >= this.repeatWindowMs) this.lastPersistedAt.delete(staleKey);
    }

    return false;
  }

  private flush(): void {
    this.timer = undefined;
    const batch = this.pending.splice(0);
    if (batch.length === 0) return;
    this.writeChain = this.writeChain
      .then(() => this.persist(batch))
      .catch(error => console.warn('[ExtensionHookAudit] Could not persist events', error));
  }

  private async persist(batch: HookAuditEvent[]): Promise<void> {
    const current = await this.storage.read();
    await this.storage.write([...current, ...batch].slice(-this.limit));
  }
}
