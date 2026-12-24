// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/agent/database/RedisClient', () => ({ redisClient: { set: async() => {}, del: async() => {}, scan: async() => ['0', []], onReady: () => () => {} } }));

import { LauncherCapabilityLiveSet } from '../../../services/LauncherCapabilityLiveSet';

function fixture() {
  const keys = new Map<string, string>();
  let failSet = false;
  let ready: () => void = () => {};
  const store = {
    set:  async(k: string, v: string) => { if (failSet) throw new Error('redis down'); keys.set(k, v) },
    del:  async(ks: string[]) => { ks.forEach(k => keys.delete(k)) },
    scan: async() => ['0', [...keys.keys()]] as [string, string[]],
  };
  const set = new LauncherCapabilityLiveSet(store, { onReady: (l) => { ready = l; return () => {} } }, { warn: vi.fn() });
  return { set, keys, ready: () => ready(), failWrites: () => { failSet = true } };
}

const key = (jti: string) => LauncherCapabilityLiveSet.KEY_PREFIX + jti;

// Story: A killed agent container's capability stops verifying in Desktop and sulla-tools, with no renewal timer
// Asked: 2026-12-24 · Source: remove-the-band-aids brief B4 + Opus must-fix M2 (manager direction)
// Catches: a closed lifecycle still live in memory or Redis; a retained container losing liveness when one run ends
describe('LauncherCapabilityLiveSet', () => {
  it('is live while held, mirrored to Redis, and gone everywhere once released', async() => {
    const { set, keys } = fixture();
    const hold = set.open('life-1', 'run-1');
    await hold.published;
    expect(set.isLive('life-1', 'run-1')).toBe(true);
    expect(keys.has(key('life-1'))).toBe(true);
    await hold.release();
    await hold.release();
    expect(set.isLive('life-1', 'run-1')).toBe(false);
    expect(keys.has(key('life-1'))).toBe(false);
  });

  it('stays live for a retained container until every run releases its hold', async() => {
    const { set, keys } = fixture();
    const a = set.open('life-1', 'run-1');
    const b = set.open('life-1', 'run-1');
    await a.release();
    expect(set.isLive('life-1', 'run-1')).toBe(true);
    await b.release();
    expect(set.isLive('life-1', 'run-1')).toBe(false);
    expect(keys.size).toBe(0);
  });

  it('rebuilds the Redis mirror on ready: drops stale keys from a crashed Desktop, restores live ones', async() => {
    const { set, keys, ready } = fixture();
    await set.open('live', 'run-1').published;
    keys.clear();
    keys.set(key('crashed-old'), 'run-x');
    ready();
    await set.republish();
    expect([...keys]).toEqual([[key('live'), 'run-1']]);
  });

  // Story: A retained container reopened by a new run is live only for the new run; the earlier run's tokens stay dead
  // Asked: 2026-12-24 · Source: Opus r3 S-A (manager direction 2026-12-24)
  // Catches: an old run's token verifying after a new lifecycle reopens the same jti; Redis mirror not carrying the run
  it('binds liveness to the latest run of a jti, in memory and in the Redis mirror', async() => {
    const { set, keys } = fixture();
    const first = set.open('life-1', 'run-1');
    await first.published;
    const second = set.open('life-1', 'run-2');
    await second.published;
    expect(set.isLive('life-1', 'run-1')).toBe(false);
    expect(set.isLive('life-1', 'run-2')).toBe(true);
    expect(set.isLive('life-1', '')).toBe(false);
    expect(keys.get(key('life-1'))).toBe('run-2');
    await first.release();
    expect(set.isLive('life-1', 'run-2')).toBe(true);
    await second.release();
    expect(set.isLive('life-1', 'run-2')).toBe(false);
    expect(keys.size).toBe(0);
  });

  // Story: A lifecycle whose liveness cannot reach sulla-tools fails loudly instead of running with every tool call refused
  // Asked: 2026-12-24 · Source: Opus r3 S-E (manager direction 2026-12-24)
  // Catches: a Redis publish failure swallowed so the agent starts but sulla-tools refuses all its tokens
  it('rejects published when the Redis write fails', async() => {
    const { set, keys, failWrites } = fixture();
    failWrites();
    const hold = set.open('life-1', 'run-1');
    await expect(hold.published).rejects.toThrow(/could not be published/);
    await expect(set.open('life-2', 'run-1').published).rejects.toThrow(/could not be published/);
    expect(keys.size).toBe(0);
  });
});
