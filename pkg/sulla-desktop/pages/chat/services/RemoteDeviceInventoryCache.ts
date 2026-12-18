// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type RemoteDeviceScope = { accountId: string; workspaceId: string; deviceId?: string };
export type CachedRemoteDevice = { id: string; name: string; keyTag: string };

/**
 * Persists Worker-attested remote Desktop devices (including HMAC keyTags) per viewer scope
 * so paired offline hosts stay visible across new chat tabs and Desktop restarts without
 * weakening Worker-side host-approval checks.
 */
export class RemoteDeviceInventoryCache {
  private static readonly KEY_PREFIX = 'sulla.remoteChat.attestedDevices.v1';
  private static readonly MAX_ENTRIES = 24;

  constructor(private readonly storage: Storage | null = RemoteDeviceInventoryCache.defaultStorage()) {}

  private static defaultStorage(): Storage | null {
    try {
      const storage = (globalThis as { localStorage?: Storage }).localStorage;
      if (storage && typeof storage.getItem === 'function' && typeof storage.setItem === 'function' && typeof storage.removeItem === 'function') {
        return storage;
      }
      return null;
    } catch {
      return null;
    }
  }

  read(scope: RemoteDeviceScope): CachedRemoteDevice[] {
    if (!this.storage) return [];
    try {
      const raw = this.storage.getItem(this.keyFor(scope));
      if (!raw) return [];
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return this.normalize(parsed as readonly unknown[]);
    } catch {
      return [];
    }
  }

  write(scope: RemoteDeviceScope, devices: Iterable<{ id: string; name: string; keyTag?: string }>): void {
    if (!this.storage) return;
    try {
      const key = this.keyFor(scope);
      const normalized = this.normalize(devices);
      if (normalized.length === 0) {
        this.storage.removeItem(key);
        return;
      }
      this.storage.setItem(key, JSON.stringify(normalized));
    } catch {
      // Ignore storage quota or access errors; in-memory state still works.
    }
  }

  clear(scope: RemoteDeviceScope): void {
    if (!this.storage) return;
    try {
      this.storage.removeItem(this.keyFor(scope));
    } catch {
      // Ignore storage access errors.
    }
  }

  private keyFor(scope: RemoteDeviceScope): string {
    return `${ RemoteDeviceInventoryCache.KEY_PREFIX }:${ scope.accountId }:${ scope.workspaceId }:${ scope.deviceId ?? '' }`;
  }

  private normalize(entries: Iterable<unknown>): CachedRemoteDevice[] {
    const seen = new Set<string>();
    const result: CachedRemoteDevice[] = [];
    for (const entry of entries) {
      if (result.length >= RemoteDeviceInventoryCache.MAX_ENTRIES) break;
      const normalized = this.parseEntry(entry);
      if (!normalized || seen.has(normalized.id)) continue;
      seen.add(normalized.id);
      result.push(normalized);
    }
    return result;
  }

  private parseEntry(entry: unknown): CachedRemoteDevice | null {
    if (typeof entry !== 'object' || entry === null) return null;
    const candidate = entry as Record<string, unknown>;
    const { id, name, keyTag } = candidate;
    if (typeof id !== 'string' || id.trim().length === 0) return null;
    if (typeof name !== 'string' || name.trim().length === 0) return null;
    if (typeof keyTag !== 'string' || keyTag.trim().length === 0) return null;
    return { id, name, keyTag };
  }
}
