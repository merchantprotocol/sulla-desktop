// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/agent/database/RedisClient', () => ({ redisClient: { set: async() => {}, del: async() => {}, scan: async() => ['0', []], onReady: () => () => {} } }));

import { issueCapabilityToken, verifyCapabilityToken } from '@pkg/runtime/capabilityToken';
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
  set.ownMirror();
  return { set, keys, store, ready: () => ready(), failWrites: () => { failSet = true } };
}

const key = (jti: string) => LauncherCapabilityLiveSet.KEY_PREFIX + jti;

/** What sulla-tools does (services/sulla-tools RedisLifecycleLiveness): live only if Redis holds exactly this run. */
const sullaTools = (keys: Map<string, string>) => ({ isLive: async(jti: string, run: string) => !!run && keys.get(key(jti)) === run });

/** Waits for queued mirror work: withdraw() of an unknown jti returns the mirror chain. */
const drain = (set: LauncherCapabilityLiveSet) => set.withdraw('__drain__', '__drain__');

/** Manual timer for republish backoff, so retries run without real waiting. */
function fakeScheduler() {
  const queue: (() => void)[] = [];
  const delays: number[] = [];
  return {
    delays,
    pending: () => queue.length,
    schedule(delayMs: number, callback: () => void) {
      delays.push(delayMs);
      queue.push(callback);
      return { cancel: () => { const at = queue.indexOf(callback); if (at >= 0) queue.splice(at, 1) } };
    },
    async runAll(set: LauncherCapabilityLiveSet) {
      for (let guard = 0; queue.length && guard < 20; guard++) { queue.shift()!(); await drain(set) }
    },
  };
}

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

  // Story: A retained container's new run stays live when the previous run's lifecycle closes late
  // Asked: 2026-12-24 · Source: remove-the-band-aids brief B4 + Opus r4 should-fix (manager direction 2026-12-24)
  // Catches: an older run releasing its hold after a newer run opened, withdrawing the newer run's liveness (Redis key deleted, tools refused)
  it('leaves the newer run live when the older run releases late', async() => {
    const { set, keys } = fixture();
    const older = set.open('life-1', 'run-1');
    await older.published;
    const newer = set.open('life-1', 'run-2');
    await newer.published;
    await older.release();
    expect(set.isLive('life-1', 'run-2')).toBe(true);
    expect(keys.get(key('life-1'))).toBe('run-2');
    await newer.release();
    expect(set.isLive('life-1', 'run-2')).toBe(false);
    expect(keys.has(key('life-1'))).toBe(false);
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

  // Story: Opening a chat tab never takes tools away from the chats already running
  // Asked: 2026-12-26 · Source: Jonathon, "sulla desktop chats dont have access to their tools"
  // Catches: a renderer that merely loads this module wiping every live key from Redis when its own connection becomes ready
  it('leaves the main process keys alone when another process loads the module and its Redis becomes ready', async() => {
    const { set, keys, store } = fixture();
    await set.open('live', 'run-1').published;
    const listeners: (() => void)[] = [];
    const renderer = new LauncherCapabilityLiveSet(store, { onReady: (l) => { listeners.push(l); return () => {} } }, { warn: vi.fn() });
    listeners.forEach(l => l());
    await renderer.withdraw('unknown', 'run-x');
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

  // Story: A token signed for an earlier run of a retained container is refused once a new run opens, even though the jti is still live
  // Asked: 2026-12-24 · Source: remove-the-band-aids brief B4 + Opus r3 S-A (manager direction 2026-12-24)
  // Catches: the verifier checking only "jti is live" and ignoring lifecycle_run, so a stale run's token revives
  it('refuses a token signed for an earlier run after a new run of the same jti opens', async() => {
    const { set } = fixture();
    const signingKey = Buffer.alloc(32, 7);
    const tokenFor = (run: string) => issueCapabilityToken({
      sub: 'user', scopes: ['files/*'], lifecycle: 'agent-container', lifecycle_run: run, jti: 'life-1',
      expiresInSeconds: 3_600, lifetimeCapSeconds: 3_600,
    } as never, signingKey);
    const first = set.open('life-1', 'run-1');
    await first.published;
    await expect(verifyCapabilityToken(tokenFor('run-1'), signingKey, { lifecycles: set })).resolves.toMatchObject({ jti: 'life-1' });
    const second = set.open('life-1', 'run-2');
    await second.published;
    await expect(verifyCapabilityToken(tokenFor('run-1'), signingKey, { lifecycles: set })).rejects.toMatchObject({ code: 'revoked' });
    await expect(verifyCapabilityToken(tokenFor('run-2'), signingKey, { lifecycles: set })).resolves.toMatchObject({ jti: 'life-1' });
  });
  // Story: Every open chat keeps working tools after sulla_redis restarts alone (its store comes back empty)
  // Asked: 2026-12-26 · Source: Feature Brief "Chats keep their Sulla tools after a reset", ACCEPTANCE R5 + break-it "restart sulla_redis alone"
  // Catches: the ready-event rebuild not restoring every live lifecycle's key, so sulla-tools refuses the chats' passes
  it('restores every live lifecycle to an emptied Redis on the next ready event', async() => {
    const { set, keys, ready } = fixture();
    await set.open('chat-a', 'run-a').published;
    await set.open('chat-b', 'run-b').published;
    keys.clear(); // sulla_redis restarted with no persistence
    expect(await sullaTools(keys).isLive('chat-a', 'run-a')).toBe(false);

    ready();
    await drain(set);

    expect(await sullaTools(keys).isLive('chat-a', 'run-a')).toBe(true);
    expect(await sullaTools(keys).isLive('chat-b', 'run-b')).toBe(true);
  });

  // Story: Chats get their tools back even when Redis is still loading when it first reports ready
  // Asked: 2026-12-26 · Source: Feature Brief Fix plan A ("retry republish with backoff after a Redis restart") + break-it "restart sulla_redis alone"
  // Catches: a failed rebuild being swallowed with no retry (the original 2026-12-26 outage), or a retry loop that never stops
  it('retries a failed rebuild with backoff until Redis accepts writes, and stops after the attempt cap', async() => {
    const timers = fakeScheduler();
    const keys = new Map<string, string>();
    let loading = 2;
    const store = {
      set:  async(k: string, v: string) => { if (loading > 0) { loading--; throw new Error('LOADING Redis is loading the dataset in memory') } keys.set(k, v) },
      del:  async(ks: string[]) => { ks.forEach(k => keys.delete(k)) },
      scan: async() => ['0', [...keys.keys()]] as [string, string[]],
    };
    let ready: () => void = () => {};
    const set = new LauncherCapabilityLiveSet(store, { onReady: (l) => { ready = l; return () => {} } }, { warn: vi.fn() },
      { scheduler: timers, republishMaxAttempts: 4 });
    set.ownMirror();
    loading = 0;
    await set.open('chat-a', 'run-a').published;
    keys.clear();
    loading = 2;

    ready();
    await drain(set);
    expect(keys.size).toBe(0);
    await timers.runAll(set);

    expect(keys.get(key('chat-a'))).toBe('run-a');
    expect(timers.delays).toHaveLength(2);
    expect(timers.delays[1]).toBeGreaterThan(timers.delays[0]);

    // Redis that never recovers: bounded attempts, then it waits for the next ready event.
    keys.clear();
    loading = Number.POSITIVE_INFINITY;
    timers.delays.length = 0;
    ready();
    await drain(set);
    await timers.runAll(set);
    expect(timers.delays).toHaveLength(3); // attempts 2..4 scheduled, none after the cap
    expect(timers.pending()).toBe(0);
  });

  // Story: A pass from a container that died while Desktop stayed up (VM reboot) is never revived by the Redis rebuild
  // Asked: 2026-12-26 · Source: Feature Brief ACCEPTANCE R4 + break-it "VM reboot with Desktop up"
  // Catches: republish() re-writing an old run whose container is confirmed gone, reviving its token in sulla-tools
  it('does not re-publish a lifecycle whose container is confirmed gone, and lets it close', async() => {
    const { set, keys, ready } = fixture();
    const gone = vi.fn();
    await set.open('chat-dead', 'run-dead', { isContainerAlive: async() => false, onContainerGone: gone }).published;
    await set.open('chat-live', 'run-live', { isContainerAlive: async() => true }).published;
    keys.clear();

    ready();
    await drain(set);

    expect(gone).toHaveBeenCalledOnce();
    expect(set.isLive('chat-dead', 'run-dead')).toBe(false);
    expect(await sullaTools(keys).isLive('chat-dead', 'run-dead')).toBe(false);
    expect(await sullaTools(keys).isLive('chat-live', 'run-live')).toBe(true);
  });

  // Story: An old pass replayed after its container was rebuilt stays refused; only the new container's pass works
  // Asked: 2026-12-26 · Source: Feature Brief ACCEPTANCE R4 + break-it "replay old token after rebuild"
  // Catches: the rebuild path or a later Redis rebuild re-accepting the replaced lifecycle's (jti, run)
  it('refuses the replaced lifecycle\'s token after a rebuild and a later Redis restart', async() => {
    const { set, keys, ready } = fixture();
    const signingKey = Buffer.alloc(32, 7);
    const tokenFor = (jti: string, run: string) => issueCapabilityToken({
      sub: 'user', scopes: ['files/*'], lifecycle: 'agent-container', lifecycle_run: run, jti,
      expiresInSeconds: 3_600, lifetimeCapSeconds: 3_600,
    } as never, signingKey);
    const old = set.open('life-old', 'run-old');
    await old.published;
    const oldToken = tokenFor('life-old', 'run-old');
    // Reconnect: the dead lifecycle is closed and a fresh one opens with a new jti and run.
    await old.release();
    await set.open('life-new', 'run-new').published;
    keys.clear();
    ready();
    await drain(set);

    for (const lifecycles of [set, sullaTools(keys)]) {
      await expect(verifyCapabilityToken(oldToken, signingKey, { lifecycles })).rejects.toMatchObject({ code: 'revoked' });
      await expect(verifyCapabilityToken(tokenFor('life-new', 'run-new'), signingKey, { lifecycles })).resolves.toMatchObject({ jti: 'life-new' });
    }
  });

  // Story: The reuse check can tell a wiped Redis from a Redis that is briefly unreachable
  // Asked: 2026-12-26 · Source: Feature Brief Fix plan A; manager review ask (d)
  // Catches: a missing or stale key reported as live (chat stays revoked), or a read error reported as dead (reconnect storm)
  it('reports a stale key as not live, a wiped key as healed, and a Redis read error as unknown', async() => {
    const keys = new Map<string, string>();
    let failGet = false;
    const store = {
      set:  async(k: string, v: string) => { keys.set(k, v) },
      del:  async(ks: string[]) => { ks.forEach(k => keys.delete(k)) },
      scan: async() => ['0', [...keys.keys()]] as [string, string[]],
      get:  async(k: string) => { if (failGet) throw new Error('connect ECONNREFUSED'); return keys.get(k) ?? null },
    };
    const set = new LauncherCapabilityLiveSet(store, { onReady: () => () => {} }, { warn: vi.fn() });
    await set.open('life-1', 'run-1').published;
    expect(await set.verifyLiveInMirror('life-1', 'run-1')).toEqual({ live: true });
    keys.set(key('life-1'), 'run-0');
    expect(await set.verifyLiveInMirror('life-1', 'run-1')).toMatchObject({ live: false, reason: 'run-mismatch' });
    keys.clear();
    // A wiped key for a run that is still current is healed, not reported lost (see the healMissingKey cases below).
    expect(await set.verifyLiveInMirror('life-1', 'run-1')).toEqual({ live: true });
    failGet = true;
    expect(await set.verifyLiveInMirror('life-1', 'run-1')).toMatchObject({ live: 'unknown' });
  });
});

/** Redis with a readable store, so verifyLiveInMirror can see what sulla-tools would see. */
function readableFixture(containerAlive?: () => Promise<boolean | 'unknown'>) {
  const keys = new Map<string, string>();
  const store = {
    set:  async(k: string, v: string) => { keys.set(k, v) },
    del:  async(ks: string[]) => { ks.forEach(k => keys.delete(k)) },
    scan: async() => ['0', [...keys.keys()]] as [string, string[]],
    get:  async(k: string) => keys.get(k) ?? null,
  };
  const set = new LauncherCapabilityLiveSet(store, { onReady: () => () => {} }, { warn: vi.fn() });
  const hold = set.open('chat-a', 'run-a', containerAlive ? { isContainerAlive: containerAlive } : undefined);
  return { set, keys, hold };
}

// Story: Redis restarting empty under a healthy chat never makes the chat report its own tools as lost; it quietly gets its key back
// Asked: 2026-12-26 · Source: PR #4670 (healMissingKey: missing key for a current run whose container is not confirmed gone is re-written); break-it "restart sulla_redis alone"
// Catches: a wiped Redis key being read as "pass lost", rebuilding or failing every open chat; or a closed/old run being revived by the heal
describe('healing a wiped capability key', () => {
  it.each([
    ['container alive', async() => true as const],
    ['container probe unknown', async() => 'unknown' as const],
    ['no probe', undefined],
  ])('re-writes the key and reports live (%s)', async(_name, alive) => {
    const { set, keys, hold } = readableFixture(alive);
    await hold.published;
    keys.clear();

    expect(await set.verifyLiveInMirror('chat-a', 'run-a')).toEqual({ live: true });
    expect(keys.get(key('chat-a'))).toBe('run-a');
    expect(await sullaTools(keys).isLive('chat-a', 'run-a')).toBe(true);
  });

  it('reports missing-in-redis only when the container is confirmed gone, and does not write the key', async() => {
    const { set, keys, hold } = readableFixture(async() => false);
    await hold.published;
    keys.clear();

    expect(await set.verifyLiveInMirror('chat-a', 'run-a')).toMatchObject({ live: false, reason: 'missing-in-redis' });
    expect(keys.size).toBe(0);
  });

  it('never revives a closed run or an older run of the same lifecycle', async() => {
    const { set, keys, hold } = readableFixture(async() => true);
    await hold.published;
    const newer = set.open('chat-a', 'run-b');
    await newer.published;
    keys.clear();
    expect(await set.verifyLiveInMirror('chat-a', 'run-a')).toMatchObject({ live: false, reason: 'not-in-memory' });
    expect(keys.size).toBe(0);

    await newer.release();
    expect(await set.verifyLiveInMirror('chat-a', 'run-b')).toMatchObject({ live: false, reason: 'not-in-memory' });
    expect(keys.size).toBe(0);
  });

  it('waits for the Redis rebuild already queued instead of racing it', async() => {
    const keys = new Map<string, string>();
    let writes = 0;
    let ready: () => void = () => {};
    const store = {
      set:  async(k: string, v: string) => { writes++; keys.set(k, v) },
      del:  async(ks: string[]) => { ks.forEach(k => keys.delete(k)) },
      scan: async() => ['0', [...keys.keys()]] as [string, string[]],
      get:  async(k: string) => keys.get(k) ?? null,
    };
    const set = new LauncherCapabilityLiveSet(store, { onReady: (l) => { ready = l; return () => {} } }, { warn: vi.fn() });
    set.ownMirror();
    await set.open('chat-a', 'run-a', { isContainerAlive: async() => true }).published;
    keys.clear();
    writes = 0;

    ready(); // Redis restarted: the rebuild is queued, nothing written yet
    expect(await set.verifyLiveInMirror('chat-a', 'run-a')).toEqual({ live: true });
    expect(writes).toBe(1); // the rebuild restored the key; the check found it instead of writing a second copy
    expect(keys.get(key('chat-a'))).toBe('run-a');
  });

  // Story: After Redis comes back, a lifecycle whose container probe stalls still gets its key written, and is retried
  // Asked: 2026-12-26 · Source: PR #4670 (republish with an 'unknown' probe still writes the key); ACCEPTANCE R5
  // Catches: a Docker stall during the rebuild leaving the chat with no key (every tool call refused) until the next ready event
  it('republish writes the key of a lifecycle whose container probe is unknown, and keeps retrying it', async() => {
    const timers = fakeScheduler();
    const { set, keys, ready } = (() => {
      const k = new Map<string, string>();
      let r: () => void = () => {};
      const store = {
        set:  async(key: string, v: string) => { k.set(key, v) },
        del:  async(ks: string[]) => { ks.forEach(x => k.delete(x)) },
        scan: async() => ['0', [...k.keys()]] as [string, string[]],
      };
      const s = new LauncherCapabilityLiveSet(store, { onReady: (l) => { r = l; return () => {} } }, { warn: vi.fn() }, { scheduler: timers });
      s.ownMirror();
      return { set: s, keys: k, ready: () => r() };
    })();
    await set.open('chat-a', 'run-a', { isContainerAlive: async() => 'unknown' }).published;
    keys.clear();

    ready();
    await drain(set);

    expect(keys.get(key('chat-a'))).toBe('run-a');
    expect(timers.pending()).toBe(1); // re-probed on the retry
  });
});
