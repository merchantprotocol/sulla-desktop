// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  RemoteDeviceInventoryCache,
  type CachedRemoteDevice,
  type RemoteDeviceScope,
} from '@pkg/pages/chat/services/RemoteDeviceInventoryCache';

class MemoryStorage implements Storage {
  readonly data = new Map<string, string>();
  get length(): number { return this.data.size }
  clear(): void { this.data.clear() }
  getItem(key: string): string | null { return this.data.get(key) ?? null }
  key(index: number): string | null { return [...this.data.keys()][index] ?? null }
  removeItem(key: string): void { this.data.delete(key) }
  setItem(key: string, value: string): void { this.data.set(key, value) }
}

const scopeA: RemoteDeviceScope = { accountId: 'acc-a', workspaceId: 'ws-a', deviceId: 'viewer-a' };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('RemoteDeviceInventoryCache', () => {
  // Story: A user's persisted remote-device cache is strictly isolated per account, workspace, and viewing device
  // Asked: 2026-12-18 · Source: Jonathon's mobile-relay / coding-manager epic directive (PR #4235 / MF-1 PR #4236)
  // Catches: Cross-account, cross-workspace, or cross-viewer device leakage or accidental deletion of another scope's cache
  it('isolates persisted entries across accountId, workspaceId, and deviceId scopes', () => {
    const storage = new MemoryStorage();
    const cache = new RemoteDeviceInventoryCache(storage);
    const devicesA: CachedRemoteDevice[] = [{ id: 'host-a', name: 'Mac A', keyTag: 'tag-a' }];
    const devicesB: CachedRemoteDevice[] = [{ id: 'host-b', name: 'Mac B', keyTag: 'tag-b' }];
    const otherScopes: RemoteDeviceScope[] = [
      { accountId: 'acc-b', workspaceId: 'ws-a', deviceId: 'viewer-a' },
      { accountId: 'acc-a', workspaceId: 'ws-b', deviceId: 'viewer-a' },
      { accountId: 'acc-a', workspaceId: 'ws-a', deviceId: 'viewer-b' },
      { accountId: 'acc-a', workspaceId: 'ws-a' },
    ];

    cache.write(scopeA, devicesA);
    cache.write(otherScopes[0], devicesB);

    expect(cache.read(scopeA)).toEqual(devicesA);
    expect(cache.read(otherScopes[0])).toEqual(devicesB);
    for (const scope of otherScopes.slice(1)) {
      expect(cache.read(scope)).toEqual([]);
    }

    cache.clear(scopeA);
    expect(cache.read(scopeA)).toEqual([]);
    expect(cache.read(otherScopes[0])).toEqual(devicesB);
  });

  // Story: Only valid Worker-attested devices with non-empty id, name, and keyTag are persisted and restored
  // Asked: 2026-12-18 · Source: Jonathon's mobile-relay / coding-manager epic directive (PR #4235 / MF-1 PR #4236)
  // Catches: Unattested (missing keyTag), blank, malformed, or corrupted storage entries polluting cached device lists
  it('validates non-empty id, name, and keyTag on write and read and ignores malformed JSON', () => {
    const storage = new MemoryStorage();
    const cache = new RemoteDeviceInventoryCache(storage);

    cache.write(scopeA, [
      { id: '', name: 'Blank Id', keyTag: 'tag-1' },
      { id: '   ', name: 'Spaces Id', keyTag: 'tag-2' },
      { id: 'host-blank-name', name: '   ', keyTag: 'tag-3' },
      { id: 'host-no-tag', name: 'No Tag' },
      { id: 'host-blank-tag', name: 'Blank Tag', keyTag: '   ' },
      { id: 'host-valid', name: 'Studio Mac', keyTag: 'tag-valid', extra: 'ignored' } as CachedRemoteDevice & { extra: string },
    ]);

    expect(cache.read(scopeA)).toEqual([{ id: 'host-valid', name: 'Studio Mac', keyTag: 'tag-valid' }]);

    const [storedKey] = [...storage.data.keys()];
    storage.setItem(storedKey, JSON.stringify([
      null,
      'string-entry',
      42,
      { id: 'bad-id-type', name: 'Mac', keyTag: 123 },
      { id: 'missing-name', keyTag: 'tag-x' },
      { id: '   ', name: 'Whitespace', keyTag: 'tag-y' },
      { id: 'host-ok', name: 'Mac OK', keyTag: 'tag-ok', models: ['ignored'] },
    ]));
    expect(cache.read(scopeA)).toEqual([{ id: 'host-ok', name: 'Mac OK', keyTag: 'tag-ok' }]);

    storage.setItem(storedKey, '{not valid json');
    expect(cache.read(scopeA)).toEqual([]);

    storage.setItem(storedKey, JSON.stringify({ id: 'host-obj', name: 'Obj', keyTag: 'tag-obj' }));
    expect(cache.read(scopeA)).toEqual([]);
  });

  // Story: Persisted remote-device inventory stays bounded and deduplicated across repeated refreshes
  // Asked: 2026-12-18 · Source: Jonathon's mobile-relay / coding-manager epic directive (PR #4235 / MF-1 PR #4236)
  // Catches: Duplicate device ids or unbounded cache growth exceeding the 24-entry relay inventory limit
  it('deduplicates by device id (keeping first) and caps persisted entries at 24 valid unique devices', () => {
    const storage = new MemoryStorage();
    const cache = new RemoteDeviceInventoryCache(storage);

    const input = [
      { id: 'invalid-no-tag', name: 'Skip Me' },
      { id: 'host-0', name: 'First Name', keyTag: 'tag-first' },
      { id: 'host-0', name: 'Duplicate Name', keyTag: 'tag-dup' },
      ...Array.from({ length: 30 }, (_, index) => ({
        id: `host-${ index }`,
        name: `Device ${ index }`,
        keyTag: `tag-${ index }`,
      })),
    ];

    cache.write(scopeA, input);
    const restored = cache.read(scopeA);

    expect(restored).toHaveLength(24);
    expect(restored[0]).toEqual({ id: 'host-0', name: 'First Name', keyTag: 'tag-first' });
    expect(restored[23]).toEqual({ id: 'host-23', name: 'Device 23', keyTag: 'tag-23' });
    expect(new Set(restored.map(device => device.id)).size).toBe(24);
  });

  // Story: Clearing all paired devices removes the persisted storage entry cleanly
  // Asked: 2026-12-18 · Source: Jonathon's mobile-relay / coding-manager epic directive (PR #4235 / MF-1 PR #4236)
  // Catches: Stale empty storage keys left behind when all devices are revoked or lack valid attestation
  it('removes the storage key when writing an empty or all-invalid device list', () => {
    const storage = new MemoryStorage();
    const cache = new RemoteDeviceInventoryCache(storage);

    cache.write(scopeA, [{ id: 'host-a', name: 'Mac A', keyTag: 'tag-a' }]);
    expect(storage.length).toBe(1);

    cache.write(scopeA, []);
    expect(storage.length).toBe(0);
    expect(cache.read(scopeA)).toEqual([]);

    cache.write(scopeA, [{ id: 'host-a', name: 'Mac A', keyTag: 'tag-a' }]);
    expect(storage.length).toBe(1);

    cache.write(scopeA, [{ id: 'host-unattested', name: 'No Tag' }]);
    expect(storage.length).toBe(0);
  });

  // Story: Storage quota or access errors never crash remote-chat startup or inventory updates
  // Asked: 2026-12-18 · Source: Jonathon's mobile-relay / coding-manager epic directive (PR #4235 / MF-1 PR #4236)
  // Catches: Uncaught Storage exceptions breaking RemoteChatSession when localStorage is unavailable or full
  it('swallows storage access/quota errors and safely handles unavailable or throwing default localStorage', () => {
    const failingStorage: Storage = {
      length: 0,
      clear() { throw new Error('clear failed') },
      getItem() { throw new Error('read failed') },
      key() { return null },
      removeItem() { throw new Error('remove failed') },
      setItem() { throw new Error('QuotaExceededError') },
    };

    const cache = new RemoteDeviceInventoryCache(failingStorage);
    expect(cache.read(scopeA)).toEqual([]);
    expect(() => cache.write(scopeA, [{ id: 'host-a', name: 'Mac A', keyTag: 'tag-a' }])).not.toThrow();
    expect(() => cache.write(scopeA, [])).not.toThrow();
    expect(() => cache.clear(scopeA)).not.toThrow();

    const nullCache = new RemoteDeviceInventoryCache(null);
    expect(nullCache.read(scopeA)).toEqual([]);
    expect(() => nullCache.write(scopeA, [{ id: 'host-a', name: 'Mac A', keyTag: 'tag-a' }])).not.toThrow();
    expect(() => nullCache.clear(scopeA)).not.toThrow();

    const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() { throw new Error('SecurityError') },
    });
    try {
      const defaultCache = new RemoteDeviceInventoryCache();
      expect(defaultCache.read(scopeA)).toEqual([]);
      expect(() => defaultCache.write(scopeA, [{ id: 'host-a', name: 'Mac A', keyTag: 'tag-a' }])).not.toThrow();
      expect(() => defaultCache.clear(scopeA)).not.toThrow();
    } finally {
      if (originalDescriptor) Object.defineProperty(globalThis, 'localStorage', originalDescriptor);
      else Reflect.deleteProperty(globalThis, 'localStorage');
    }
  });
});
