// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import { FirstRunAiConnectionStatusCache } from '@pkg/main/FirstRunAiConnectionStatusCache';

describe('FirstRunAiConnectionStatusCache stale-while-revalidate', () => {
  it('answers a send at once from a stale positive status while it refreshes in the background', async() => {
    // risk: availability — a send must not wait 1-3 s on vault account lookups once a provider was connected.
    let now = 0;
    let resolveRefresh!: (value: { pending: string[]; connected: boolean; loading: boolean }) => void;
    const read = vi.fn()
      .mockResolvedValueOnce({ pending: [], connected: true, loading: false })
      .mockImplementationOnce(() => new Promise(r => { resolveRefresh = r; }));
    const cache = new FirstRunAiConnectionStatusCache(read, 30, () => now, 1_000);
    await cache.get();
    now = 31;
    const status = await Promise.race([cache.get(), Promise.resolve('still waiting on the refresh' as const)]);
    expect(status).toEqual({ pending: [], connected: true, loading: false });
    expect(read).toHaveBeenCalledTimes(2);
    resolveRefresh({ pending: [], connected: false, loading: false });
  });

  it('drops the stale status when the background refresh finds the provider disconnected', async() => {
    // risk: availability — a provider that disconnected is reported as disconnected on the next send.
    let now = 0;
    const read = vi.fn()
      .mockResolvedValueOnce({ pending: [], connected: true, loading: false })
      .mockResolvedValue({ pending: [], connected: false, loading: false });
    const cache = new FirstRunAiConnectionStatusCache(read, 30, () => now, 1_000);
    await cache.get();
    now = 31;
    await cache.get();
    await Promise.resolve();
    await Promise.resolve();
    expect((await cache.get()).connected).toBe(false);
  });

  it('waits for a fresh read once the stale window has passed', async() => {
    // risk: availability — a very old positive status is never trusted.
    let now = 0;
    const read = vi.fn()
      .mockResolvedValueOnce({ pending: [], connected: true, loading: false })
      .mockResolvedValueOnce({ pending: [], connected: false, loading: false });
    const cache = new FirstRunAiConnectionStatusCache(read, 30, () => now, 1_000);
    await cache.get();
    now = 1_001;
    expect((await cache.get()).connected).toBe(false);
  });
});
