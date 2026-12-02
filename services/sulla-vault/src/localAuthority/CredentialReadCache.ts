// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface CredentialCacheRead<T> {
  value: T;
  cacheHit: boolean;
}

export interface CredentialReadCachePort {
  getOrLoad<T>(key: string, loader: () => Promise<T>): Promise<CredentialCacheRead<T>>;
  invalidateAll(): void;
}

export interface CredentialReadCacheOptions {
  enabled?: boolean;
  maxEntries?: number;
  ttlMs?: number;
  now?: () => number;
}

interface CredentialCacheEntry {
  value: unknown;
  expiresAt: number;
}

interface CredentialCacheFill<T> {
  promise: Promise<CredentialCacheRead<T>>;
}

/** Bounded, short-lived cache for encrypted credential lookup rows; never stores plaintext values. */
export class CredentialReadCache implements CredentialReadCachePort {
  private static readonly MAX_TTL_MS = 5_000;
  private static readonly MAX_ENTRIES = 512;
  private static readonly MAX_GENERATION_RETRIES = 2;

  private readonly entries = new Map<string, CredentialCacheEntry>();
  private readonly fills = new Map<string, CredentialCacheFill<unknown>>();
  private readonly enabled: boolean;
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private generation = 0;

  constructor(options: CredentialReadCacheOptions = {}) {
    this.enabled = options.enabled ?? true;
    const maxEntries = Math.floor(options.maxEntries ?? 256);
    const ttlMs = Math.floor(options.ttlMs ?? CredentialReadCache.MAX_TTL_MS);
    this.maxEntries = Number.isFinite(maxEntries)
      ? Math.min(CredentialReadCache.MAX_ENTRIES, Math.max(1, maxEntries))
      : 256;
    this.ttlMs = Number.isFinite(ttlMs)
      ? Math.min(CredentialReadCache.MAX_TTL_MS, Math.max(1, ttlMs))
      : CredentialReadCache.MAX_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    this.removeExpired();
    return this.entries.size;
  }

  async getOrLoad<T>(key: string, loader: () => Promise<T>): Promise<CredentialCacheRead<T>> {
    return this.load(key, loader, 0);
  }

  private async load<T>(key: string, loader: () => Promise<T>, retries: number): Promise<CredentialCacheRead<T>> {
    if (!this.enabled) return { value: await loader(), cacheHit: false };

    const cached = this.find(key);
    if (cached.found) return { value: structuredClone(cached.value) as T, cacheHit: true };

    const activeFill = this.fills.get(key) as CredentialCacheFill<T> | undefined;
    if (activeFill) {
      const result = await activeFill.promise;
      return { value: structuredClone(result.value), cacheHit: true };
    }

    const generation = this.generation;
    const fill: CredentialCacheFill<T> = {
      promise: Promise.resolve().then(loader).then(value => {
        if (generation !== this.generation) {
          if (retries >= CredentialReadCache.MAX_GENERATION_RETRIES) return { value, cacheHit: false };
          return this.load(key, loader, retries + 1);
        }
        this.remember(key, value);
        return { value, cacheHit: false };
      }),
    };
    this.fills.set(key, fill as CredentialCacheFill<unknown>);
    try {
      return await fill.promise;
    } finally {
      if (this.fills.get(key) === fill) this.fills.delete(key);
    }
  }

  /** Invalidates cached rows and makes every earlier in-flight fill generation-stale. */
  invalidateAll(): void {
    this.generation++;
    this.entries.clear();
    this.fills.clear();
  }

  private find(key: string): { found: true; value: unknown } | { found: false } {
    const entry = this.entries.get(key);
    if (!entry) return { found: false };
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return { found: false };
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return { found: true, value: entry.value };
  }

  private remember(key: string, value: unknown): void {
    this.removeExpired();
    this.entries.delete(key);
    this.entries.set(key, { value: structuredClone(value), expiresAt: this.now() + this.ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) return;
      this.entries.delete(oldest);
    }
  }

  private removeExpired(): void {
    const now = this.now();
    for (const [key, entry] of this.entries) if (entry.expiresAt <= now) this.entries.delete(key);
  }
}
