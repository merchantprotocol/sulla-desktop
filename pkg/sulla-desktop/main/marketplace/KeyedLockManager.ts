// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Canonically sorted in-process keyed mutex manager for Marketplace Files
 * install, update, and uninstall operations.
 *
 * Always sorts lock keys in strict lexicographical order before acquisition
 * and releases in reverse order to eliminate A/B deadlock cycles across
 * concurrent package and targetPath operations (MF-8).
 */
export class KeyedLockManager {
  private readonly chains = new Map<string, Promise<void>>();

  /**
   * Canonicalize, deduplicate, and sort lock keys in strict UTF-16 code-unit
   * order so every caller acquires overlapping locks in the same global order.
   */
  static canonicalizeKeys(keys: readonly string[]): string[] {
    const normalized = new Set<string>();
    for (const raw of keys) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (trimmed) normalized.add(trimmed);
    }
    return [...normalized].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  }

  /**
   * Build the canonical lock key set for package/bundle slugs and Sulla Files
   * target paths (`pkg:<slug>` and `path:<lowercasedTargetPath>`).
   */
  static buildLockKeys(slugs: readonly string[], targetPaths: readonly string[]): string[] {
    const raw: string[] = [];
    for (const slug of slugs) {
      const trimmed = slug.trim().toLowerCase();
      if (trimmed) raw.push(`pkg:${ trimmed }`);
    }
    for (const targetPath of targetPaths) {
      const trimmed = targetPath.trim().toLowerCase();
      if (trimmed) raw.push(`path:${ trimmed }`);
    }
    return KeyedLockManager.canonicalizeKeys(raw);
  }

  /** Number of currently active lock keys (primarily for diagnostics/tests). */
  activeLockCount(): number {
    return this.chains.size;
  }

  /**
   * Acquire all specified keys in canonical sorted order and return an
   * idempotent release function that unlocks them in reverse order.
   */
  async acquire(rawKeys: readonly string[]): Promise<() => void> {
    const sortedKeys = KeyedLockManager.canonicalizeKeys(rawKeys);
    const releases: Array<() => void> = [];

    try {
      for (const key of sortedKeys) {
        const previous = this.chains.get(key) ?? Promise.resolve();
        let unlock!: () => void;
        const current = new Promise<void>((resolve) => {
          unlock = resolve;
        });
        const tail = previous.then(() => current);
        this.chains.set(key, tail);

        let released = false;
        const releaseThis = () => {
          if (released) return;
          released = true;
          if (this.chains.get(key) === tail) {
            this.chains.delete(key);
          }
          unlock();
        };

        await previous;
        releases.push(releaseThis);
      }
    } catch (error) {
      for (let i = releases.length - 1; i >= 0; i--) {
        releases[i]();
      }
      throw error;
    }

    let allReleased = false;
    return () => {
      if (allReleased) return;
      allReleased = true;
      for (let i = releases.length - 1; i >= 0; i--) {
        releases[i]();
      }
    };
  }

  /** Execute `fn` while holding all lock keys in canonical sorted order. */
  async withLocks<T>(rawKeys: readonly string[], fn: () => Promise<T>): Promise<T> {
    const release = await this.acquire(rawKeys);
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

/** Provider owning the shared main-process KeyedLockManager instance. */
export class MarketplaceKeyedLockProvider {
  private instance?: KeyedLockManager;

  resolve(): KeyedLockManager {
    return this.instance ??= new KeyedLockManager();
  }
}

export const marketplaceKeyedLockProvider = new MarketplaceKeyedLockProvider();

export function getMarketplaceKeyedLockManager(): KeyedLockManager {
  return marketplaceKeyedLockProvider.resolve();
}
