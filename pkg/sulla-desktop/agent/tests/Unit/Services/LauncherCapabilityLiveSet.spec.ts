import { describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/agent/database/RedisClient', () => ({ redisClient: { set: async() => {}, del: async() => {}, scan: async() => ['0', []], onReady: () => () => {} } }));

import { LauncherCapabilityLiveSet } from '../../../services/LauncherCapabilityLiveSet';

function fixture() {
  const keys = new Set<string>();
  let ready: () => void = () => {};
  const store = {
    set:  async(k: string) => { keys.add(k) },
    del:  async(ks: string[]) => { ks.forEach(k => keys.delete(k)) },
    scan: async() => ['0', [...keys]] as [string, string[]],
  };
  const set = new LauncherCapabilityLiveSet(store, { onReady: (l) => { ready = l; return () => {} } }, { warn: vi.fn() });
  return { set, keys, ready: () => ready() };
}

const key = (jti: string) => LauncherCapabilityLiveSet.KEY_PREFIX + jti;

// Story: A killed agent container's capability stops verifying in Desktop and sulla-tools, with no renewal timer
// Asked: 2026-12-24 · Source: remove-the-band-aids brief B4 + Opus must-fix M2 (manager direction)
// Catches: a closed lifecycle still live in memory or Redis; a retained container losing liveness when one run ends
describe('LauncherCapabilityLiveSet', () => {
  it('is live while held, mirrored to Redis, and gone everywhere once released', async() => {
    const { set, keys } = fixture();
    const hold = set.open('life-1');
    await hold.published;
    expect(set.isLive('life-1')).toBe(true);
    expect(keys.has(key('life-1'))).toBe(true);
    await hold.release();
    await hold.release();
    expect(set.isLive('life-1')).toBe(false);
    expect(keys.has(key('life-1'))).toBe(false);
  });

  it('stays live for a retained container until every run releases its hold', async() => {
    const { set, keys } = fixture();
    const a = set.open('life-1');
    const b = set.open('life-1');
    await a.release();
    expect(set.isLive('life-1')).toBe(true);
    await b.release();
    expect(set.isLive('life-1')).toBe(false);
    expect(keys.size).toBe(0);
  });

  it('rebuilds the Redis mirror on ready: drops stale keys from a crashed Desktop, restores live ones', async() => {
    const { set, keys, ready } = fixture();
    await set.open('live').published;
    keys.clear();
    keys.add(key('crashed-old'));
    ready();
    await set.republish();
    expect([...keys]).toEqual([key('live')]);
  });
});
