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
  /**
   * True when this caller joined another caller's in-flight cold fill instead of
   * reading a warm entry. Such a read is neither a warm hit nor its own miss.
   */
  joinedFill?: boolean;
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

/**
 * Adapter for an opt-in disposable managed value. A concrete holder stays out of
 * this module's dependency graph; its owner supplies projection and disposal.
 */
export interface CredentialReadCacheManagedValueOwner<TManaged extends object, TCaller> {
  /**
   * Synchronously derive a caller-owned immutable projection from the cached
   * material. On a warm read this must not query SQL or decrypt, and must not
   * retain/return holder-owned objects or buffers, serialize material, or cache
   * authorization decisions. Only bytes owned by the caller may be copied.
   */
  copyForCaller(value: Readonly<TManaged>): Readonly<TCaller>;
  /** Wipe only the managed value's bytes. This callback must not throw. */
  dispose(value: TManaged): void;
  /** Wipe an undelivered projection if a re-entrant invalidation makes it stale. */
  disposeCallerCopy(value: Readonly<TCaller>): void;
}

/** Optional opt-in for callers that own disposable encrypted-row material. */
export interface CredentialReadCacheManagedHotPathPort extends CredentialReadCacheHotPathPort {
  isEnabled(): boolean;
  getOrLoadManaged<TManaged extends object, TCaller>(
    key: string,
    loader: () => Promise<TManaged>,
    owner: CredentialReadCacheManagedValueOwner<TManaged, TCaller>,
  ): Promise<CredentialCacheHotRead<Readonly<TCaller>>>;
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
  /** Present only for a value whose bytes have an explicit cache owner. */
  dispose?: () => void;
}

interface CredentialCacheFill<T> {
  promise: Promise<T>;
}

/**
 * A cache-owned material handle. Active synchronous projections pin the bytes so
 * invalidation/eviction can request disposal without wiping an in-progress read.
 */
class CredentialCacheManagedValue<TManaged extends object, TCaller> {
  private activeUses = 0;
  private disposalRequested = false;
  private disposed = false;

  constructor(
    private readonly material: TManaged,
    private readonly owner: CredentialReadCacheManagedValueOwner<TManaged, TCaller>,
  ) {}

  acquire(): boolean {
    // Once eviction/invalidation requests disposal, only leases acquired before
    // that point may finish using the material. Pending readers must retry.
    if (this.disposalRequested || this.disposed) return false;
    this.activeUses++;
    return true;
  }

  copyForCaller(): Readonly<TCaller> {
    if (this.disposed || this.activeUses === 0) {
      throw new Error('Managed credential cache value used without an active lease');
    }
    return this.owner.copyForCaller(this.material);
  }

  disposeCallerCopy(value: Readonly<TCaller>): void {
    this.owner.disposeCallerCopy(value);
  }

  release(): void {
    if (this.activeUses === 0) return;
    this.activeUses--;
    this.disposeWhenUnused();
  }

  dispose(): void {
    if (this.disposalRequested || this.disposed) return;
    this.disposalRequested = true;
    this.disposeWhenUnused();
  }

  private disposeWhenUnused(): void {
    if (!this.disposalRequested || this.activeUses > 0 || this.disposed) return;
    // Set first so re-entrancy or a throwing disposer cannot invoke it twice.
    this.disposed = true;
    this.owner.dispose(this.material);
  }
}

/** Bounded cache for encrypted credential rows and explicitly managed projections. */
export class CredentialReadCache implements CredentialReadCacheManagedHotPathPort {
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

  isEnabled(): boolean {
    return this.enabled;
  }

  getOrLoad<T>(key: string, loader: () => Promise<T>): Promise<CredentialCacheRead<T>> {
    return this.loadLegacy(this.scopedKey(key, 'legacy'), loader, 0);
  }

  /** Explicitly opts this read into invalidation-lifetime caching for positive encrypted rows. */
  getOrLoadHot<T>(key: string, loader: () => Promise<T>): Promise<CredentialCacheHotRead<T>> {
    return this.loadHot(this.scopedKey(key, 'hot'), loader, 0);
  }

  /**
   * Opts one positive managed value into the existing bounded cache. The cache
   * owns the loaded material; each caller receives a fresh owner-derived view.
   * A key must always identify one managed/projection type; the first owner kept
   * by that entry remains responsible for its projection and disposal.
   */
  getOrLoadManaged<TManaged extends object, TCaller>(
    key: string,
    loader: () => Promise<TManaged>,
    owner: CredentialReadCacheManagedValueOwner<TManaged, TCaller>,
  ): Promise<CredentialCacheHotRead<Readonly<TCaller>>> {
    const scopedKey = this.scopedKey(key, 'managed');
    return this.enabled
      ? this.loadManagedForCaller(scopedKey, loader, owner, 0)
      : this.loadManagedUncached(loader, owner, 0);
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

  private async loadManagedUncached<TManaged extends object, TCaller>(
    loader: () => Promise<TManaged>,
    owner: CredentialReadCacheManagedValueOwner<TManaged, TCaller>,
    retries: number,
  ): Promise<CredentialCacheHotRead<Readonly<TCaller>>> {
    const result = await this.loadManagedUncachedOnce(loader, owner);
    return this.retryManagedStale(result, retries, () => this.loadManagedUncached(loader, owner, retries + 1));
  }

  private async loadManagedUncachedOnce<TManaged extends object, TCaller>(
    loader: () => Promise<TManaged>,
    owner: CredentialReadCacheManagedValueOwner<TManaged, TCaller>,
  ): Promise<CredentialCacheHotRead<Readonly<TCaller>>> {
    const generation = this.generation;
    const managed = new CredentialCacheManagedValue(await loader(), owner);
    if (!this.isGenerationCurrent(generation)) {
      managed.dispose();
      return this.stale(generation);
    }
    if (!managed.acquire()) {
      managed.dispose();
      return this.stale(generation);
    }
    try {
      if (!this.isGenerationCurrent(generation)) return this.stale(generation);
      const value = managed.copyForCaller();
      if (!this.isGenerationCurrent(generation)) {
        managed.disposeCallerCopy(value);
        return this.stale(generation);
      }
      return this.loaded(value, false, generation);
    } finally {
      managed.release();
      managed.dispose();
    }
  }

  /**
   * A generation-stale managed read is retried from scratch under the new
   * generation (bounded like loadLegacy/loadHot). Each retry is a complete
   * read: it re-captures the generation and re-checks it after load, after
   * rememberManaged, after acquire and after copy. Nothing from the discarded
   * read is reused, so a load that started before an invalidation is never
   * cached or delivered; joined waiters reload fresh material instead of failing.
   */
  private async loadManagedForCaller<TManaged extends object, TCaller>(
    key: string,
    loader: () => Promise<TManaged>,
    owner: CredentialReadCacheManagedValueOwner<TManaged, TCaller>,
    retries: number,
  ): Promise<CredentialCacheHotRead<Readonly<TCaller>>> {
    const result = await this.loadManagedForCallerOnce(key, loader, owner);
    return this.retryManagedStale(result, retries, () => this.loadManagedForCaller(key, loader, owner, retries + 1));
  }

  private retryManagedStale<T>(
    result: CredentialCacheHotRead<T>,
    retries: number,
    retry: () => Promise<CredentialCacheHotRead<T>>,
  ): CredentialCacheHotRead<T> | Promise<CredentialCacheHotRead<T>> {
    if (result.status !== 'stale') return result;
    if (retries >= CredentialReadCache.MAX_GENERATION_RETRIES) return result;
    return retry();
  }

  private async loadManagedForCallerOnce<TManaged extends object, TCaller>(
    key: string,
    loader: () => Promise<TManaged>,
    owner: CredentialReadCacheManagedValueOwner<TManaged, TCaller>,
  ): Promise<CredentialCacheHotRead<Readonly<TCaller>>> {
    const result = await this.loadManaged(key, loader, owner);
    if (result.status === 'stale' || !this.isGenerationCurrent(result.generation)) {
      return this.stale(result.generation);
    }

    const managed = result.value;
    if (!managed.acquire()) return this.stale(result.generation);

    try {
      if (!this.isGenerationCurrent(result.generation)) return this.stale(result.generation);
      const value = managed.copyForCaller();
      if (!this.isGenerationCurrent(result.generation)) {
        managed.disposeCallerCopy(value);
        return this.stale(result.generation);
      }
      return result.joinedFill
        ? this.joined(value, result.generation)
        : this.loaded(value, result.cacheHit, result.generation);
    } finally {
      managed.release();
    }
  }

  private async loadManaged<TManaged extends object, TCaller>(
    key: string,
    loader: () => Promise<TManaged>,
    owner: CredentialReadCacheManagedValueOwner<TManaged, TCaller>,
  ): Promise<CredentialCacheHotRead<CredentialCacheManagedValue<TManaged, TCaller>>> {
    const generation = this.generation;
    const cached = this.find(key);
    if (cached.found) {
      const managed = cached.value as CredentialCacheManagedValue<TManaged, TCaller>;
      return this.isGenerationCurrent(generation)
        ? this.loaded(managed, true, generation)
        : this.stale(generation);
    }

    const activeFill = this.fills.get(key) as CredentialCacheFill<CredentialCacheHotRead<CredentialCacheManagedValue<TManaged, TCaller>>> | undefined;
    if (activeFill) return this.forManagedJoin(await activeFill.promise);

    const fill: CredentialCacheFill<CredentialCacheHotRead<CredentialCacheManagedValue<TManaged, TCaller>>> = {
      promise: Promise.resolve().then(loader).then(value => {
        const managed = new CredentialCacheManagedValue(value, owner);
        if (!this.isGenerationCurrent(generation)) {
          managed.dispose();
          return this.stale(generation);
        }

        this.rememberManaged(key, managed);
        if (!this.isGenerationCurrent(generation)) {
          this.deleteManagedEntry(key, managed);
          managed.dispose();
          return this.stale(generation);
        }
        return this.loaded(managed, false, generation);
      }),
    };
    this.fills.set(key, fill as CredentialCacheFill<unknown>);
    try {
      return this.forManagedOwner(await fill.promise);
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
    this.fills.clear();
    for (const key of Array.from(this.entries.keys())) this.deleteEntry(key);
  }

  private find(key: string): { found: true; value: unknown } | { found: false } {
    const entry = this.entries.get(key);
    if (!entry) return { found: false };
    if (entry.expiresAt !== null && entry.expiresAt <= this.now()) {
      this.deleteEntry(key);
      return { found: false };
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return { found: true, value: entry.value };
  }

  private loaded<T>(value: T, cacheHit: boolean, generation: number): CredentialCacheHotLoaded<T> {
    return { status: 'loaded', value, cacheHit, generation };
  }

  /** A waiter served by another caller's cold fill: not a warm hit, not its own miss. */
  private joined<T>(value: T, generation: number): CredentialCacheHotLoaded<T> {
    return { status: 'loaded', value, cacheHit: false, joinedFill: true, generation };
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

  private forManagedJoin<TManaged extends object, TCaller>(
    result: CredentialCacheHotRead<CredentialCacheManagedValue<TManaged, TCaller>>,
  ): CredentialCacheHotRead<CredentialCacheManagedValue<TManaged, TCaller>> {
    if (result.status === 'stale' || !this.isGenerationCurrent(result.generation)) return this.stale(result.generation);
    return this.joined(result.value, result.generation);
  }

  private forManagedOwner<TManaged extends object, TCaller>(
    result: CredentialCacheHotRead<CredentialCacheManagedValue<TManaged, TCaller>>,
  ): CredentialCacheHotRead<CredentialCacheManagedValue<TManaged, TCaller>> {
    if (result.status === 'stale' || !this.isGenerationCurrent(result.generation)) return this.stale(result.generation);
    return result;
  }

  private isHotPositive(value: unknown): boolean {
    return value !== null && value !== undefined;
  }

  private scopedKey(key: string, policy: 'legacy' | 'hot' | 'managed'): string {
    return JSON.stringify([policy, key]);
  }

  private remember(key: string, value: unknown, ttlMs: number | null): void {
    this.removeExpired();
    this.deleteEntry(key);
    this.entries.set(key, { value: structuredClone(value), expiresAt: ttlMs === null ? null : this.now() + ttlMs });
    this.evictToCapacity();
  }

  private rememberManaged<TManaged extends object, TCaller>(
    key: string,
    value: CredentialCacheManagedValue<TManaged, TCaller>,
  ): void {
    this.removeExpired();
    this.deleteEntry(key);
    this.entries.set(key, { value, expiresAt: null, dispose: () => value.dispose() });
    this.evictToCapacity();
  }

  private evictToCapacity(): void {
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) return;
      this.deleteEntry(oldest);
    }
  }

  private deleteEntry(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    entry.dispose?.();
  }

  private deleteManagedEntry<TManaged extends object, TCaller>(
    key: string,
    expected: CredentialCacheManagedValue<TManaged, TCaller>,
  ): void {
    if (this.entries.get(key)?.value === expected) this.deleteEntry(key);
  }

  private removeExpired(): void {
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt !== null && entry.expiresAt <= now) this.deleteEntry(key);
    }
  }
}
