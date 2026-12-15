// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface CredentialCacheRead<T> {
  value: T;
  cacheHit: boolean;
}

export interface CredentialCacheHotLoaded<T> {
  status: 'loaded';
  value: T;
  cacheHit: boolean;
  /** Cache generation observed by this read; validate it again at authority delivery. */
  generation: number;
}

export interface CredentialCacheHotStale {
  status: 'stale';
  /** Generation under which the discarded load started. This result has no value. */
  generation: number;
}

export type CredentialCacheHotRead<T> = CredentialCacheHotLoaded<T> | CredentialCacheHotStale;

export interface CredentialReadCachePort {
  getOrLoad<T>(key: string, loader: () => Promise<T>): Promise<CredentialCacheRead<T>>;
  invalidateAll(): void;
}

/** Optional hot-path capability; legacy cache ports do not need to implement it. */
export interface CredentialReadCacheHotPathPort extends CredentialReadCachePort {
  getOrLoadHot<T>(key: string, loader: () => Promise<T>): Promise<CredentialCacheHotRead<T>>;
  isGenerationCurrent(generation: number): boolean;
}

export interface CredentialReadCacheOptions {
  enabled?: boolean;
  maxEntries?: number;
  ttlMs?: number;
  now?: () => number;
}

interface CredentialCacheEntry {
  value: unknown;
  /** null means the hot row lives until invalidation or bounded LRU eviction. */
  expiresAt: number | null;
}

interface CredentialCacheFill<T> {
  promise: Promise<T>;
}

/** Bounded cache for encrypted credential lookup rows; never stores plaintext values. */
export class CredentialReadCache implements CredentialReadCacheHotPathPort {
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

  getOrLoad<T>(key: string, loader: () => Promise<T>): Promise<CredentialCacheRead<T>> {
    return this.loadLegacy(this.scopedKey(key, 'legacy'), loader, 0);
  }

  /** Explicitly opts this read into invalidation-lifetime caching for positive encrypted rows. */
  getOrLoadHot<T>(key: string, loader: () => Promise<T>): Promise<CredentialCacheHotRead<T>> {
    return this.loadHot(this.scopedKey(key, 'hot'), loader, 0);
  }

  /** Validate a hot result immediately before it is used or delivered to an authority caller. */
  isGenerationCurrent(generation: number): boolean {
    return generation === this.generation;
  }

  private async loadLegacy<T>(key: string, loader: () => Promise<T>, retries: number): Promise<CredentialCacheRead<T>> {
    if (!this.enabled) return { value: await loader(), cacheHit: false };

    const cached = this.find(key);
    if (cached.found) return { value: structuredClone(cached.value) as T, cacheHit: true };

    const activeFill = this.fills.get(key) as CredentialCacheFill<CredentialCacheRead<T>> | undefined;
    if (activeFill) {
      const result = await activeFill.promise;
      return { value: structuredClone(result.value), cacheHit: true };
    }

    const generation = this.generation;
    const fill: CredentialCacheFill<CredentialCacheRead<T>> = {
      promise: Promise.resolve().then(loader).then(value => {
        if (generation !== this.generation) {
          if (retries >= CredentialReadCache.MAX_GENERATION_RETRIES) return { value, cacheHit: false };
          return this.loadLegacy(key, loader, retries + 1);
        }
        this.remember(key, value, this.ttlMs);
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

  private async loadHot<T>(key: string, loader: () => Promise<T>, retries: number): Promise<CredentialCacheHotRead<T>> {
    const generation = this.generation;
    if (!this.enabled) {
      const value = await loader();
      return this.isGenerationCurrent(generation) ? this.loaded(value, false, generation) : this.stale(generation);
    }

    const cached = this.find(key);
    if (cached.found) {
      return this.isGenerationCurrent(generation)
        ? this.loaded(structuredClone(cached.value) as T, true, generation)
        : this.stale(generation);
    }

    const activeFill = this.fills.get(key) as CredentialCacheFill<CredentialCacheHotRead<T>> | undefined;
    if (activeFill) return this.forHotJoin(await activeFill.promise);

    const fill: CredentialCacheFill<CredentialCacheHotRead<T>> = {
      promise: Promise.resolve().then(loader).then(value => {
        if (!this.isGenerationCurrent(generation)) {
          if (retries >= CredentialReadCache.MAX_GENERATION_RETRIES) return this.stale(generation);
          return this.loadHot(key, loader, retries + 1);
        }
        if (this.isHotPositive(value)) this.remember(key, value, null);
        return this.loaded(value, false, generation);
      }),
    };
    this.fills.set(key, fill as CredentialCacheFill<unknown>);
    try {
      return this.forHotOwner(await fill.promise);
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
    if (entry.expiresAt !== null && entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return { found: false };
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return { found: true, value: entry.value };
  }

  private loaded<T>(value: T, cacheHit: boolean, generation: number): CredentialCacheHotLoaded<T> {
    return { status: 'loaded', value, cacheHit, generation };
  }

  private stale(generation: number): CredentialCacheHotStale {
    return { status: 'stale', generation };
  }

  private forHotJoin<T>(result: CredentialCacheHotRead<T>): CredentialCacheHotRead<T> {
    if (result.status === 'stale' || !this.isGenerationCurrent(result.generation)) return this.stale(result.generation);
    return this.loaded(structuredClone(result.value), true, result.generation);
  }

  private forHotOwner<T>(result: CredentialCacheHotRead<T>): CredentialCacheHotRead<T> {
    if (result.status === 'stale' || !this.isGenerationCurrent(result.generation)) return this.stale(result.generation);
    return result;
  }

  private isHotPositive(value: unknown): boolean {
    return value !== null && value !== undefined;
  }

  private scopedKey(key: string, policy: 'legacy' | 'hot'): string {
    return JSON.stringify([policy, key]);
  }

  private remember(key: string, value: unknown, ttlMs: number | null): void {
    this.removeExpired();
    this.entries.delete(key);
    this.entries.set(key, { value: structuredClone(value), expiresAt: ttlMs === null ? null : this.now() + ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) return;
      this.entries.delete(oldest);
    }
  }

  private removeExpired(): void {
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt !== null && entry.expiresAt <= now) this.entries.delete(key);
    }
  }
}
