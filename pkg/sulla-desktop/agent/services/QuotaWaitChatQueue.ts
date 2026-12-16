// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface QuotaWaitChatTarget {
  providerId: string;
  accountRef?: string;
  channel: string;
  threadId: string;
  agentId?: string;
}

export interface QuotaWaitChatSettings {
  get(property: string, defaultValue?: unknown): Promise<unknown>;
  set(property: string, value: unknown, cast?: string): Promise<void>;
}

/** Durable queue for human chat inputs accepted while their provider is parked. */
export class QuotaWaitChatQueue {
  private static readonly SETTING = 'providerQuotaWait:queuedChatTurns';
  private writes: Promise<void> = Promise.resolve();

  constructor(private readonly settings: QuotaWaitChatSettings) {}

  async pending(): Promise<QuotaWaitChatTarget[]> {
    let value = await this.settings.get(QuotaWaitChatQueue.SETTING, []);
    if (typeof value === 'string') {
      try { value = JSON.parse(value) } catch { value = [] }
    }
    if (!Array.isArray(value)) return [];
    return value.filter((entry): entry is QuotaWaitChatTarget => !!entry && typeof entry === 'object'
      && typeof entry.providerId === 'string' && typeof entry.channel === 'string'
      && typeof entry.threadId === 'string' && !!entry.threadId)
      .map(entry => ({ ...entry, providerId: entry.providerId.toLowerCase() }));
  }

  enqueue(target: QuotaWaitChatTarget): Promise<void> {
    return this.serialize(async() => {
      const pending = await this.pending();
      const next = pending.filter(entry => !this.same(entry, target));
      await this.settings.set(QuotaWaitChatQueue.SETTING, [...next, target], 'json');
    });
  }

  remove(target: QuotaWaitChatTarget): Promise<void> {
    return this.serialize(async() => {
      const pending = await this.pending();
      const remaining = pending.filter(entry => !this.same(entry, target));
      if (remaining.length !== pending.length) await this.settings.set(QuotaWaitChatQueue.SETTING, remaining, 'json');
    });
  }

  private serialize(operation: () => Promise<void>): Promise<void> {
    const next = this.writes.then(operation);
    this.writes = next.then(() => undefined, () => undefined);
    return next;
  }

  private same(left: QuotaWaitChatTarget, right: QuotaWaitChatTarget): boolean {
    return left.providerId.toLowerCase() === right.providerId.toLowerCase()
      && (left.accountRef ?? '') === (right.accountRef ?? '')
      && left.channel === right.channel && left.threadId === right.threadId;
  }
}
