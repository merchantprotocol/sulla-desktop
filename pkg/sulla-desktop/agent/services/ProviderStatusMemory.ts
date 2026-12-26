// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Shares provider status probes, caches definite results, and keeps a provider's last
 * definite status when a later probe is transient. Call clear(providerId) when the
 * provider's credentials or installation are explicitly changed.
 */
export class ProviderStatusMemory<T> {
  private readonly cache = new Map<string, { generation: number; status: T; expiresAt: number }>();
  private readonly lastDefinite = new Map<string, T>();
  private readonly inFlight = new Map<string, { generation: number; promise: Promise<T> }>();
  private readonly generations = new Map<string, number>();

  constructor(
    private readonly load: (providerId: string) => Promise<T>,
    private readonly isDefinite: (status: T) => boolean,
    private readonly unknownStatus: (providerId: string, error: unknown) => T,
    private readonly definiteTtlMs = 45_000,
    private readonly transientTtlMs = 5_000,
    private readonly now: () => number = Date.now,
  ) {}

  get(providerId: string): Promise<T> {
    const generation = this.generationFor(providerId);
    const cached = this.cache.get(providerId);
    if (cached?.generation === generation && cached.expiresAt > this.now()) return Promise.resolve(cached.status);

    const currentFlight = this.inFlight.get(providerId);
    if (currentFlight?.generation === generation) return currentFlight.promise;

    const promise = this.loadStatus(providerId, generation).finally(() => {
      const active = this.inFlight.get(providerId);
      if (active?.generation === generation && active.promise === promise) this.inFlight.delete(providerId);
    });
    this.inFlight.set(providerId, { generation, promise });
    return promise;
  }

  clear(providerId: string): void {
    this.generations.set(providerId, this.generationFor(providerId) + 1);
    this.cache.delete(providerId);
    this.lastDefinite.delete(providerId);
  }

  /**
   * Force the next get() to re-probe without forgetting the last definite status.
   * Use for refreshes that are not credential or installation changes.
   */
  expire(providerId: string): void {
    this.cache.delete(providerId);
  }

  private async loadStatus(providerId: string, generation: number): Promise<T> {
    let status: T;
    try {
      status = await this.load(providerId);
    } catch (error) {
      status = this.unknownStatus(providerId, error);
    }

    // A credential-change invalidation makes any in-flight probe stale. It must not
    // repopulate the cache or re-assert the pre-change status to the caller.
    if (generation !== this.generationFor(providerId)) {
      return this.unknownStatus(providerId, new Error('Provider status was invalidated during its check.'));
    }

    if (this.isDefinite(status)) {
      this.lastDefinite.set(providerId, status);
      this.cache.set(providerId, { generation, status, expiresAt: this.now() + this.definiteTtlMs });
      return status;
    }

    const lastDefinite = this.lastDefinite.get(providerId);
    const remembered = lastDefinite ?? status;
    this.cache.set(providerId, { generation, status: remembered, expiresAt: this.now() + this.transientTtlMs });
    return remembered;
  }

  private generationFor(providerId: string): number {
    return this.generations.get(providerId) ?? 0;
  }
}
