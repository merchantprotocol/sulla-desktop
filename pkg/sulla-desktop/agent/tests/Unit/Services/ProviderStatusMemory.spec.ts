// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';

import { ProviderStatusMemory } from '../../../services/ProviderStatusMemory';

type Status = { connected: boolean; unavailable?: boolean; provider?: string };
const signedIn = (provider = 'synthetic') => ({ connected: true, provider });
const transient = (provider = 'synthetic') => ({ connected: false, unavailable: true, provider });
const signedOut = (provider = 'synthetic') => ({ connected: false, provider });

const memory = (
  load: (providerId: string) => Promise<Status>,
  now: () => number = () => 0,
) => new ProviderStatusMemory(load, status => status.unavailable !== true, provider => transient(provider), 45_000, 5_000, now);

describe('ProviderStatusMemory', () => {
  // Story: Jonathon keeps a signed-in provider selectable when one status probe times out or the VM is busy
  // Asked: 2026-12-23 · Source: Preferences provider availability chat, acceptance P5
  // Catches: a transient probe replacing the last confirmed signed-in status
  it('returns the last definite status after a later transient result for arbitrary providers', async() => {
    let now = 0;
    const load = vi.fn()
      .mockResolvedValueOnce(signedIn('provider-with-any-name'))
      .mockResolvedValueOnce(transient('provider-with-any-name'));
    const status = memory(load, () => now);

    expect(await status.get('provider-with-any-name')).toEqual(signedIn('provider-with-any-name'));
    now = 45_001;
    expect(await status.get('provider-with-any-name')).toEqual(signedIn('provider-with-any-name'));
  });

  // Story: Jonathon sees a provider turn off after a confirmed sign-out or uninstall
  // Asked: 2026-12-23 · Source: Preferences provider availability chat, acceptance P5
  // Catches: stale signed-in state surviving a definite signed-out result
  it('replaces remembered signed-in state with a definite signed-out result', async() => {
    let now = 0;
    const load = vi.fn().mockResolvedValueOnce(signedIn()).mockResolvedValueOnce(signedOut());
    const status = memory(load, () => now);

    await status.get('synthetic');
    now = 45_001;
    expect(await status.get('synthetic')).toEqual(signedOut());
  });

  // Story: Jonathon does not see an unverified provider presented as signed in
  // Asked: 2026-12-23 · Source: Preferences provider availability chat, acceptance P5
  // Catches: a first transient probe fabricating a connected status without remembered evidence
  it('keeps a provider unavailable when its first result is transient', async() => {
    const status = memory(vi.fn().mockResolvedValue(transient()));
    expect(await status.get('synthetic')).toEqual(transient());
  });

  // Story: Jonathon gets stable provider availability without duplicate or excessive CLI probes
  // Asked: 2026-12-23 · Source: Preferences provider availability chat, acceptance P5
  // Catches: calls inside the TTL or concurrent calls relaunching the provider CLI
  it('caches within the TTL, probes after expiry, and shares a concurrent probe', async() => {
    let now = 0;
    let resolve!: (value: Status) => void;
    const pending = new Promise<Status>(done => { resolve = done; });
    const load = vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce(signedIn());
    const status = memory(load, () => now);

    const first = status.get('synthetic');
    const concurrent = status.get('synthetic');
    expect(load).toHaveBeenCalledTimes(1);
    resolve(signedIn());
    await expect(Promise.all([first, concurrent])).resolves.toEqual([signedIn(), signedIn()]);
    await status.get('synthetic');
    expect(load).toHaveBeenCalledTimes(1);

    now = 45_001;
    await status.get('synthetic');
    expect(load).toHaveBeenCalledTimes(2);
  });

  // Story: Jonathon gets stable provider availability while transient failures are retried promptly
  // Asked: 2026-12-23 · Source: Preferences provider availability chat, acceptance P5
  // Catches: transient failures either relaunching on every read or remaining cached for the long definite TTL
  it('uses the short TTL for transient status', async() => {
    let now = 0;
    const load = vi.fn().mockResolvedValue(transient());
    const status = memory(load, () => now);

    await status.get('synthetic');
    now = 4_999;
    await status.get('synthetic');
    expect(load).toHaveBeenCalledTimes(1);

    now = 5_001;
    await status.get('synthetic');
    expect(load).toHaveBeenCalledTimes(2);
  });

  // Story: Jonathon keeps a confirmed provider selectable when a manual catalog refresh meets a transient probe failure
  // Asked: 2026-12-23 · Source: Preferences provider availability chat, review follow-up after PR #4504
  // Catches: refresh expiry deleting the last definite status instead of only forcing a new probe
  it('expires the cache while retaining the last definite status', async() => {
    const load = vi.fn().mockResolvedValueOnce(signedIn()).mockResolvedValueOnce(transient());
    const status = memory(load);

    await expect(status.get('synthetic')).resolves.toEqual(signedIn());
    status.expire('synthetic');
    await expect(status.get('synthetic')).resolves.toEqual(signedIn());
    expect(load).toHaveBeenCalledTimes(2);
  });

  // Story: Jonathon sees fresh provider state immediately after credentials change
  // Asked: 2026-12-23 · Source: Preferences provider availability chat, acceptance P5
  // Catches: cleared state returning from a stale in-flight probe and repopulating the cache
  it('clears remembered state and prevents an older in-flight probe from returning', async() => {
    let resolve!: (value: Status) => void;
    const pending = new Promise<Status>(done => { resolve = done; });
    const load = vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce(signedOut());
    const status = memory(load);

    const stale = status.get('synthetic');
    status.clear('synthetic');
    resolve(signedIn());
    await expect(stale).resolves.toEqual(transient());
    await expect(status.get('synthetic')).resolves.toEqual(signedOut());
    expect(load).toHaveBeenCalledTimes(2);
  });
});
