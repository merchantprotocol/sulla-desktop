// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface ConsumedInputStore {
  recordConsumed(inputIds: readonly string[]): Promise<void>;
  findConsumed(inputIds: readonly string[]): Promise<ReadonlySet<string>>;
  recordAcknowledged(inputIds: readonly string[]): Promise<void>;
}

/** In-memory store for isolated runtimes and deterministic repository fakes. */
export class InMemoryConsumedInputStore implements ConsumedInputStore {
  private readonly consumed = new Set<string>();

  async recordConsumed(inputIds: readonly string[]): Promise<void> {
    for (const inputId of inputIds) if (inputId) this.consumed.add(String(inputId));
  }

  async findConsumed(inputIds: readonly string[]): Promise<ReadonlySet<string>> {
    return new Set(inputIds.map(id => String(id)).filter(id => this.consumed.has(id)));
  }

  async recordAcknowledged(inputIds: readonly string[]): Promise<void> {
    for (const inputId of inputIds) this.consumed.delete(String(inputId));
  }
}

/**
 * Tracks inputs a provider has consumed but whose source-row acknowledgement
 * has not yet succeeded. It caches IDs per instance and can persist them in an
 * outbox so a later run/restart can ack the source without rerunning the model.
 */
export class ConsumedInputRegistry {
  private readonly consumed = new Set<string>();

  constructor(
    private readonly store?: ConsumedInputStore,
    initialIds: readonly string[] = [],
  ) {
    this.recordConsumed(initialIds);
  }

  recordConsumed(inputIds: string | readonly string[]): void {
    for (const inputId of this.ids(inputIds)) this.consumed.add(inputId);
  }

  async isConsumed(inputId: string): Promise<boolean> {
    return (await this.findConsumed([inputId])).has(String(inputId));
  }

  async findConsumed(inputIds: readonly string[]): Promise<ReadonlySet<string>> {
    const ids = this.ids(inputIds);
    const found = new Set(ids.filter(inputId => this.consumed.has(inputId)));
    const unresolved = ids.filter(inputId => !found.has(inputId));
    if (unresolved.length && this.store) {
      for (const inputId of await this.store.findConsumed(unresolved)) {
        this.consumed.add(inputId);
        found.add(inputId);
      }
    }
    return found;
  }

  async persistConsumed(inputIds: string | readonly string[]): Promise<void> {
    const ids = this.ids(inputIds);
    this.recordConsumed(ids);
    if (ids.length && this.store) await this.store.recordConsumed(ids);
  }

  async recordAcknowledged(inputIds: string | readonly string[]): Promise<void> {
    const ids = this.ids(inputIds);
    if (ids.length && this.store) await this.store.recordAcknowledged(ids);
    for (const inputId of ids) this.consumed.delete(inputId);
  }

  private ids(inputIds: string | readonly string[]): string[] {
    const values = typeof inputIds === 'string' ? [inputIds] : inputIds;
    return [...new Set(values.map(value => String(value)).filter(Boolean))];
  }
}
