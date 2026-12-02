// SPDX-License-Identifier: GPL-2.0-or-later
// Characterization of the shared composable stores (E18-S3). Each store is
// built with a fake IPC so these tests never touch Electron.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn() } }));
vi.mock('@pkg/agent/database/models/SullaSettingsModel', () => ({ SullaSettingsModel: { get: vi.fn(), set: vi.fn() } }));
vi.mock('@pkg/composables/useTypography', () => ({ startTypography: vi.fn() }));

import { BookmarksStore } from './useBookmarks';
import { DecisionsStore } from './useDecisions';
import { LiveClock } from './useLiveClock';
import { DEFAULT_THEME, ThemeStore } from './useTheme';
import { PackageTopicsStore } from './packageTopics';

function fakeIpc(invoke: (channel: string, ...args: unknown[]) => unknown) {
  return { invoke: vi.fn(async(channel: string, ...args: unknown[]) => invoke(channel, ...args)), on: vi.fn(), removeListener: vi.fn() } as any;
}

describe('shared instances', () => {
  // risk: data accuracy — every component must see the same list, not a private copy
  it('shared() returns one instance per window', () => {
    expect(LiveClock.shared()).toBe(LiveClock.shared());
    expect(DecisionsStore.shared()).toBe(DecisionsStore.shared());
    expect(BookmarksStore.shared()).toBe(BookmarksStore.shared());
    expect(ThemeStore.shared()).toBe(ThemeStore.shared());
    expect(PackageTopicsStore.shared()).toBe(PackageTopicsStore.shared());
  });
});

describe('LiveClock', () => {
  beforeEach(() => { vi.useFakeTimers() });
  afterEach(() => { vi.useRealTimers() });

  it('runs one timer for many subscribers and stops after the last leaves', () => {
    const clock = new LiveClock();
    clock.subscribe();
    clock.subscribe();
    expect(vi.getTimerCount()).toBe(1);
    const before = clock.now.value;
    vi.advanceTimersByTime(2000);
    expect(clock.now.value).toBeGreaterThan(before);
    clock.unsubscribe();
    expect(vi.getTimerCount()).toBe(1);
    clock.unsubscribe();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('DecisionsStore', () => {
  beforeEach(() => { vi.useFakeTimers() });
  afterEach(() => { vi.useRealTimers() });

  it('subscribes once for the first consumer and unsubscribes after the last', async() => {
    const ipc = fakeIpc(() => [{ id: 'd1' }]);
    const store = new DecisionsStore(ipc);
    store.attach();
    store.attach();
    expect(ipc.on).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(store.records.value).toEqual([{ id: 'd1' }]));
    store.detach();
    expect(ipc.removeListener).not.toHaveBeenCalled();
    store.detach();
    expect(ipc.removeListener).toHaveBeenCalledWith('decisions:changed', ipc.on.mock.calls[0][1]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('uses a bounded idle reconciliation to recover a missed event', async() => {
    // risk: data accuracy — a dropped notification may not leave Decide stale indefinitely.
    let rows = [{ id: 'old' }];
    const ipc = fakeIpc(() => rows);
    const store = new DecisionsStore(ipc);
    store.attach();
    await vi.advanceTimersByTimeAsync(0);
    rows = [{ id: 'missed' }];
    await vi.advanceTimersByTimeAsync(29_999);
    expect(ipc.invoke).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(store.records.value).toEqual(rows);
    store.detach();
  });

  it('coalesces hints during a read and accepts the authoritative next-rank entrant', async() => {
    // risk: data accuracy — dropping the dirty tail loses a promotion at the rank cutoff.
    const top = Array.from({ length: 500 }, (_, index) => ({ id: String(index) }));
    const reranked = [...top.slice(1), { id: 'next-rank' }];
    let finish!: (rows: typeof top) => void;
    const first = new Promise<typeof top>(resolve => { finish = resolve });
    let read = 0;
    const ipc = fakeIpc(() => ++read === 1 ? first : reranked);
    const store = new DecisionsStore(ipc);
    store.attach();
    const hint = ipc.on.mock.calls[0][1];
    for (let index = 0; index < 20; index++) hint(undefined, { id: '0', status: 'approved' });

    finish(top);
    await vi.advanceTimersByTimeAsync(150);
    expect(store.records.value).toEqual(reranked);
    expect(ipc.invoke).toHaveBeenCalledTimes(2);
    store.detach();
  });

  it('does not let a detached lifetime overwrite a reattached snapshot', async() => {
    // risk: data accuracy — a stale reply must not reopen a resolved decision after remount.
    let finish!: (rows: { id: string }[]) => void;
    const first = new Promise<{ id: string }[]>(resolve => { finish = resolve });
    let read = 0;
    const ipc = fakeIpc(() => ++read === 1 ? first : [{ id: 'new' }]);
    const store = new DecisionsStore(ipc);
    store.attach();
    store.detach();
    store.attach();
    await vi.advanceTimersByTimeAsync(0);
    finish([{ id: 'stale' }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(store.records.value).toEqual([{ id: 'new' }]);
    store.detach();
  });

  it('refreshes a visible durable approval at its deadline without waiting for an event', async() => {
    // risk: irreversible side effects — a deadline must not leave an expired approval actionable.
    const expiresAt = Date.now() + 1_200;
    const row = { id: 'approval', kind: 'approval', status: 'pending', expiresAt };
    const ipc = fakeIpc(() => [{ ...row, status: Date.now() >= expiresAt ? 'expired' : 'pending' }]);
    const store = new DecisionsStore(ipc);
    store.attach();
    await vi.advanceTimersByTimeAsync(1_199);
    expect(store.records.value[0].status).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(store.records.value[0].status).toBe('expired');
    store.detach();
  });

  it('keeps the last records and sets a friendly error when the list fails', async() => {
    const ipc = fakeIpc(() => { throw new Error('db down') });
    const store = new DecisionsStore(ipc);
    store.records.value = [{ id: 'kept' } as any];
    await store.refresh();
    expect(store.error.value).toBe('Could not refresh decisions. Try again.');
    expect(store.records.value).toEqual([{ id: 'kept' }]);
  });
});

describe('BookmarksStore', () => {
  beforeEach(() => { vi.useFakeTimers() });
  afterEach(() => { vi.useRealTimers() });

  it('a mutation reloads the shared list after the IPC call', async() => {
    const rows = [{ id: 'b1' }];
    const ipc = fakeIpc(channel => (channel === 'bookmarks:list' ? rows : 'created'));
    const store = new BookmarksStore(ipc);
    const result = await store.mutate(i => i.invoke('bookmarks:create', { kind: 'folder' }));
    expect(result).toBe('created');
    expect(ipc.invoke.mock.calls.map((c: unknown[]) => c[0])).toEqual(['bookmarks:create', 'bookmarks:list']);
    expect(store.records.value).toEqual(rows);
    expect(store.loaded.value).toBe(true);
  });

  it('retries once after a failed load and recovers', async() => {
    let fail = true;
    const ipc = fakeIpc(() => { if (fail) throw new Error('not ready'); return [{ id: 'b2' }] });
    const store = new BookmarksStore(ipc);
    await store.refresh();
    expect(store.error.value).toBe('not ready');
    expect(store.loaded.value).toBe(false);
    fail = false;
    await vi.advanceTimersByTimeAsync(3000);
    expect(store.records.value).toEqual([{ id: 'b2' }]);
    expect(store.error.value).toBeNull();
  });

  it('subscribes to change events only once', () => {
    const ipc = fakeIpc(() => []);
    const store = new BookmarksStore(ipc);
    store.subscribe();
    store.subscribe();
    expect(ipc.on).toHaveBeenCalledTimes(1);
  });
});

describe('PackageTopicsStore', () => {
  it('loads topics once for concurrent callers and labels unknown keys More', async() => {
    const ipc = fakeIpc(() => ({ topics: [{ key: 'sales', label: 'Sales' }] }));
    const store = new PackageTopicsStore(ipc);
    await Promise.all([store.load(), store.load()]);
    expect(ipc.invoke).toHaveBeenCalledTimes(1);
    expect(store.label('sales')).toBe('Sales');
    expect(store.label('nope')).toBe('More');
  });

  it('keeps existing topics when the marketplace returns an error', async() => {
    const store = new PackageTopicsStore(fakeIpc(() => ({ error: 'offline' })));
    store.topics.value = [{ key: 'k', label: 'K' } as any];
    await store.load();
    expect(store.topics.value).toEqual([{ key: 'k', label: 'K' }]);
  });
});

describe('ThemeStore', () => {
  it('validates ids and migrates legacy names', () => {
    expect(ThemeStore.isValidTheme('nord-dark')).toBe(true);
    expect(ThemeStore.isValidTheme('purple')).toBe(false);
    expect(ThemeStore.migrateLegacyTheme('dark')).toBe('default-dark');
    expect(ThemeStore.migrateLegacyTheme('ocean')).toBe('ocean-dark');
    expect(ThemeStore.migrateLegacyTheme('nord-dark')).toBeNull();
  });

  it('loads a saved theme, migrating a legacy value, and falls back to the default', async() => {
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v) });
    try {
      expect(await new ThemeStore({ get: vi.fn(async() => 'noir-dark'), set: vi.fn() } as any).loadThemeFromSettings()).toBe('noir-dark');
      expect(await new ThemeStore({ get: vi.fn(async() => 'protocol'), set: vi.fn() } as any).loadThemeFromSettings()).toBe('protocol-dark');
      expect(await new ThemeStore({ get: vi.fn(async() => { throw new Error('no db') }), set: vi.fn() } as any).loadThemeFromSettings()).toBe(DEFAULT_THEME);
      storage.set('agentTheme', 'light');
      expect(await new ThemeStore({ get: vi.fn(async() => null), set: vi.fn() } as any).loadThemeFromSettings()).toBe('default-light');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
