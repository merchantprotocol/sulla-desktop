// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
//
// Runs under `node --test --experimental-transform-types` against a REAL Redis
// (.github/workflows/heartbeat-lease-redis.yml). The lease is a set of Lua
// scripts; a fake Redis cannot prove their atomicity, TTL or fencing, so this
// is the one place a service container is justified. Synthetic keys only.
import assert from 'node:assert/strict';
import { hostname } from 'node:os';
import { after, afterEach, beforeEach, describe, it, mock } from 'node:test';

import { Redis } from 'ioredis';

import {
  HEARTBEAT_HUNG_RUN_ABORT_GRACE_MS,
  HEARTBEAT_MAX_RUN_DURATION_MS,
  HeartbeatRunLease,
  NodeHeartbeatLeaseProcessLiveness,
  RedisHeartbeatRunLeaseStore,
  type HeartbeatLeaseWork,
} from '../../services/HeartbeatRunLease';

const KEY = 'sulla:heartbeat:run_lease:v1';
const PENDING_KEY = 'sulla:heartbeat:pending_work:v1';
const TTL = 60_000;
const NO_WORK: HeartbeatLeaseWork = { count: 0, reasons: [], workflowRecoveries: [] };

const redis = new Redis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', { maxRetriesPerRequest: 2 });
const source = { initialize: async () => true, getClient: () => redis as any };
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** One "process": its own store + lease. `alive` controls what the process-liveness probe reports. */
function makeProcess(processId: number, alive = { value: true }) {
  const store = new RedisHeartbeatRunLeaseStore(source, { isAlive: () => alive.value });
  return { lease: new HeartbeatRunLease(store, processId, TTL, 10), alive };
}

beforeEach(async () => { await redis.del(KEY, PENDING_KEY); });
afterEach(() => mock.restoreAll());
after(async () => { await redis.del(KEY, PENDING_KEY); redis.disconnect(); });

// Story: Heartbeat is a singleton: when it is already running, a ping or scheduled wake never starts a second one
// Asked: 2026-12-23 · Source: Jonathon via PO brief (H1)
// Catches: a second instance starting, or a wake arriving mid-run being dropped
describe('H1 · running instance + new wake', () => {
  it('queues the wake into the running instance; completion frees the lease and leaves the work durable, nothing is lost', async () => {
    const a = makeProcess(1001);
    const claim = await a.lease.claim('scheduled', NO_WORK);
    assert.equal(claim.acquired, true);
    await a.lease.begin(claim.owner);

    const b = makeProcess(2002);
    assert.equal((await b.lease.claim('ping 1', NO_WORK)).acquired, false);
    assert.equal(await b.lease.queueWake('ping 2'), true);
    assert.equal(await a.lease.queueWake('child done', { executionId: 'e1', workflowId: 'w1', workflowName: 'W' }), true);

    const completion = await a.lease.complete(claim.owner);
    assert.ok(completion, 'owner completion succeeds');
    assert.equal(completion.pending.count, 3);
    assert.deepEqual([...completion.pending.reasons].sort(), ['child done', 'ping 1', 'ping 2']);
    assert.equal(completion.pending.workflowRecoveries[0].executionId, 'e1');
    assert.equal(await redis.exists(KEY), 0, 'the lease is always released; a follow-up must claim afresh through the gate');
    assert.equal(await redis.exists(PENDING_KEY), 1, 'the coalesced work stays durable until a cycle drains it');
  });

  it('releases the lease and reports no pending work when no wake arrived during the run', async () => {
    const a = makeProcess(1001);
    const claim = await a.lease.claim('scheduled', NO_WORK);
    await a.lease.begin(claim.owner);
    const completion = await a.lease.complete(claim.owner);
    assert.equal(completion?.pending.count, 0);
    assert.equal(await redis.exists(KEY), 0);
    assert.equal(await redis.exists(PENDING_KEY), 0);
  });

  it('rapid repeated pings stay coalesced into one pending record with bounded reasons', async () => {
    const a = makeProcess(1001);
    const claim = await a.lease.claim('scheduled', NO_WORK);
    await a.lease.begin(claim.owner);
    await Promise.all(Array.from({ length: 200 }, (_, i) => a.lease.queueWake(`ping ${ i % 50 }`)));
    const completion = await a.lease.complete(claim.owner);
    assert.equal(completion?.pending.count, 200);
    assert.ok(completion.pending.reasons.length <= 32);
  });

  it('a wake with nothing running is not queued (the caller must start a run)', async () => {
    assert.equal(await makeProcess(1001).lease.queueWake('ping'), false);
  });
});

// Story: A ping when nothing is running starts exactly one Heartbeat
// Asked: 2026-12-23 · Source: Jonathon via PO brief (H2)
// Catches: a ping with no running instance being refused or starting nothing
describe('H2 · none running + ping', () => {
  it('the first claim wins and holds a Redis-side TTL', async () => {
    const claim = await makeProcess(1001).lease.claim('ping', NO_WORK);
    assert.equal(claim.acquired, true);
    const ttl = await redis.pttl(KEY);
    assert.ok(ttl > 0 && ttl <= TTL, `lease must expire on Redis time, got pttl ${ ttl }`);
  });
});

// Story: Two pings at the same instant (including right after a restart) still produce exactly one Heartbeat
// Asked: 2026-12-23 · Source: Jonathon via PO brief (H3)
// Catches: a non-atomic claim letting two instances start
describe('H3 · simultaneous pings', () => {
  it('exactly one of many concurrent claims across separate processes acquires', async () => {
    const claims = await Promise.all(Array.from({ length: 25 }, (_, i) => makeProcess(3000 + i).lease.claim(`ping ${ i }`, NO_WORK)));
    assert.equal(claims.filter(claim => claim.acquired).length, 1);
    const winner = claims.find(claim => claim.acquired)!;
    const work = await makeProcess(1).lease.begin({ ...winner.owner, token: 'not-the-owner' });
    assert.equal(work, null, 'a caller without the winning token cannot begin the run');
  });

  it('losing pings are carried to the winner, not dropped', async () => {
    const procs = Array.from({ length: 5 }, (_, i) => makeProcess(4000 + i));
    const results = await Promise.all(procs.map((p, i) => p.lease.claim(`ping ${ i }`, NO_WORK)));
    const winner = results.findIndex(r => r.acquired);
    const begun = await procs[winner].lease.begin(results[winner].owner);
    // #4552: concurrent reason-only pings coalesce into exactly one follow-up wake, never dropped, never multiplied.
    assert.equal(begun?.count, 1);
    assert.ok((begun?.reasons.length ?? 0) >= 1, 'the carried wake keeps a reason');
  });
});

// Story: A crashed or hung Heartbeat never blocks the next one
// Asked: 2026-12-23 · Source: Jonathon via PO brief (H4)
// Catches: a stale lock from a dead instance stopping Heartbeat forever, or a live instance being stolen from
describe('H4 · stale lock takeover and fencing', () => {
  it('takes over from a same-host owner whose process is gone, keeping its queued wakes', async () => {
    const a = makeProcess(1001);
    const claim = await a.lease.claim('scheduled', NO_WORK);
    await a.lease.queueWake('queued before crash');
    a.alive.value = false;

    const b = makeProcess(2002, a.alive);
    const takeover = await b.lease.claim('next ping', NO_WORK);
    assert.equal(takeover.acquired, true);
    const work = await b.lease.begin(takeover.owner);
    assert.ok(work?.reasons.includes('queued before crash'));

    // the dead/hung predecessor can neither renew nor release the successor's lease
    assert.equal(await a.lease.complete(claim.owner), null);
    assert.equal(await redis.exists(KEY), 1);
    assert.equal((await b.lease.complete(takeover.owner))?.pending.count, 0);
  });

  it('does not take over from a live owner', async () => {
    const a = makeProcess(1001);
    await a.lease.claim('scheduled', NO_WORK);
    assert.equal((await makeProcess(2002).lease.claim('ping', NO_WORK)).acquired, false);
  });

  it('takes over after the Redis TTL expires without any renewal', async () => {
    await makeProcess(1001).lease.claim('scheduled', NO_WORK);
    await redis.pexpire(KEY, 20);
    for (let i = 0; i < 200 && await redis.exists(KEY); i++) await sleep(5);
    assert.equal((await makeProcess(2002).lease.claim('ping', NO_WORK)).acquired, true);
  });

  it('a stale owner cannot renew or release after a successor took over', async () => {
    const a = makeProcess(1001);
    const claim = await a.lease.claim('scheduled', NO_WORK);
    await redis.del(KEY); // lease lost (expired) ...
    const b = makeProcess(2002);
    const successor = await b.lease.claim('ping', NO_WORK); // ... and a successor starts
    assert.equal(successor.acquired, true);
    const store = new RedisHeartbeatRunLeaseStore(source, { isAlive: () => true });
    assert.equal(await store.renew(claim.owner, TTL), false);
    assert.equal(await a.lease.complete(claim.owner), null);
    assert.equal(await b.lease.begin(successor.owner) !== null, true);
  });

  it('process liveness: other-host and live owners are never presumed dead; a vanished same-host pid is', () => {
    const liveness = new NodeHeartbeatLeaseProcessLiveness();
    assert.equal(liveness.isAlive({ hostId: 'some-other-host', processId: 99_999_999 }), true);
    assert.equal(liveness.isAlive({ hostId: hostname(), processId: process.pid }), true);
    assert.equal(liveness.isAlive({ hostId: hostname(), processId: 99_999_999 }), false);
  });
});

// Story: A long Heartbeat run that outlasts the lease interval keeps its lease; a clock jump never ends it
// Asked: 2026-12-23 · Source: Jonathon via PO brief (break-it: long run, clock jump)
// Catches: expiry computed from Date.now() / missing renewal letting a second instance start mid-run
describe('long runs and clock jumps', () => {
  it('periodic renewal keeps extending the lease while the run is alive', async () => {
    const a = makeProcess(1001);
    const claim = await a.lease.claim('scheduled', NO_WORK);
    await redis.pexpire(KEY, 5_000);
    const renewal = a.lease.renewPeriodically(claim.owner, { onLeaseLost: () => assert.fail('lease must not be lost'), onRunDurationExceeded: () => assert.fail('cap not reached') });
    let ttl = 0;
    for (let i = 0; i < 200 && (ttl = await redis.pttl(KEY)) < 50_000; i++) await sleep(5);
    renewal.stop();
    assert.ok(ttl >= 50_000, `renewal should refresh the TTL, pttl=${ ttl }`);
  });

  it('reports ownership lost to the running instance when a successor holds the lease', async () => {
    const a = makeProcess(1001);
    const claim = await a.lease.claim('scheduled', NO_WORK);
    await redis.del(KEY);
    await makeProcess(2002).lease.claim('ping', NO_WORK);
    let lost = false;
    const renewal = a.lease.renewPeriodically(claim.owner, { onLeaseLost: () => { lost = true; }, onRunDurationExceeded: () => assert.fail('cap not reached') });
    for (let i = 0; i < 200 && !lost; i++) await sleep(5);
    renewal.stop();
    assert.equal(lost, true);
  });

  it('a wall-clock jump of +1h on this host does not let a second instance start', async () => {
    const a = makeProcess(1001);
    const claim = await a.lease.claim('scheduled', NO_WORK);
    const real = Date.now();
    mock.method(Date, 'now', () => real + 3_600_000);
    assert.equal((await makeProcess(2002).lease.claim('ping', NO_WORK)).acquired, false);
    assert.equal(await new RedisHeartbeatRunLeaseStore(source, { isAlive: () => true }).renew(claim.owner, TTL), true);
  });
});

// Story: A hung Heartbeat run is cut off after 45 minutes so the next ping can start a fresh one
// Asked: 2026-12-23 · Source: Jonathon via PO brief (H4, hung-run cap)
// Catches: a hung cycle holding the singleton lock forever by renewing indefinitely
describe('H4 · max-run cap', () => {
  it('ships a 45 minute cap', () => {
    assert.equal(HEARTBEAT_MAX_RUN_DURATION_MS, 45 * 60_000);
  });

  it('past the cap renewal stops, the owner is told, and release lets the next ping claim fresh', async () => {
    const store = new RedisHeartbeatRunLeaseStore(source, { isAlive: () => true });
    const a = new HeartbeatRunLease(store, 1001, TTL, 10, 60); // renew every 10ms, cap 60ms
    const claim = await a.claim('scheduled', NO_WORK);
    await a.begin(claim.owner);
    let exceeded: number | null = null;
    const renewal = a.renewPeriodically(claim.owner, {
      onLeaseLost: () => assert.fail('lease must not be lost before the cap'),
      onRunDurationExceeded: elapsed => { exceeded = elapsed; },
    });
    for (let i = 0; i < 400 && exceeded === null; i++) await sleep(5);
    renewal.stop();
    assert.notEqual(exceeded, null, 'cap must fire');
    // the lease is still held until the owner releases it ...
    assert.equal((await makeProcess(2002).lease.claim('ping', NO_WORK)).acquired, false);
    await makeProcess(2002).lease.queueWake('during hang');
    const released = await a.release(claim.owner);
    assert.ok(released?.reasons.includes('during hang'), 'wakes queued during the hang are returned, not lost');
    assert.equal(await redis.exists(KEY), 0);
    assert.equal((await makeProcess(2002).lease.claim('next ping', NO_WORK)).acquired, true);
  });

  it('a stale owner cannot release the successor lease', async () => {
    const a = makeProcess(1001);
    const old = await a.lease.claim('scheduled', NO_WORK);
    await redis.del(KEY);
    const b = makeProcess(2002);
    await b.lease.claim('ping', NO_WORK);
    assert.equal(await a.lease.release(old.owner), null);
    assert.equal(await redis.exists(KEY), 1);
  });
});

// Story: Heartbeat wakes and finished-work reports queued while a run is going, gated, or crashed are never lost (review item 4)
// Asked: 2026-12-23 · Source: Jonathon via PO brief ("nothing lost") and review of the durable-wake fix
// Catches: queued work living on the TTL'd lease record and vanishing at expiry, being drained by the wrong owner, or never drained
describe('durable pending work (review item 4)', () => {
  it('the pending record has no TTL and survives the lease expiring', async () => {
    const a = makeProcess(1001);
    await a.lease.claim('scheduled', NO_WORK);
    assert.equal(await a.lease.queueWake('queued during run'), true);
    await redis.del(KEY); // lease expired (hung / crashed owner)
    assert.equal(await redis.pttl(PENDING_KEY), -1, 'pending work must not expire');
    assert.deepEqual((await a.lease.pending()).reasons, ['queued during run']);
  });

  it('is drained by the next claim + BEGIN, exactly once', async () => {
    const a = makeProcess(1001);
    await a.lease.claim('scheduled', NO_WORK);
    await a.lease.queueWake('queued during run');
    await redis.del(KEY);
    const b = makeProcess(2002);
    const next = await b.lease.claim('next', NO_WORK);
    assert.equal(next.acquired, true);
    assert.equal((await b.lease.pending()).count, 1, 'claim alone does not drain');
    const work = await b.lease.begin(next.owner);
    assert.deepEqual(work?.reasons, ['queued during run']);
    assert.equal(await redis.exists(PENDING_KEY), 0);
    assert.equal((await b.lease.complete(next.owner))?.pending.count, 0, 'not delivered a second time');
  });

  it('defer() persists work with no lease held (gated wakes: disabled, outside window, quota hold)', async () => {
    const a = makeProcess(1001);
    await a.lease.defer({ count: 2, reasons: ['gated'], workflowRecoveries: [] });
    assert.equal(await redis.exists(KEY), 0);
    assert.equal((await a.lease.pending()).count, 2);
    const claim = await a.lease.claim('scheduled', NO_WORK);
    assert.equal((await a.lease.begin(claim.owner))?.count, 2);
  });

  it('a wrong-token release returns lost and neither frees the lease nor drains the pending work', async () => {
    const a = makeProcess(1001);
    const claim = await a.lease.claim('scheduled', NO_WORK);
    await a.lease.queueWake('keep me');
    assert.equal(await a.lease.release({ ...claim.owner, token: 'someone-else' }), null);
    assert.equal(await a.lease.complete({ ...claim.owner, token: 'someone-else' }), null);
    assert.equal(await redis.exists(KEY), 1);
    assert.equal((await a.lease.pending()).count, 1);
  });

  it('a token-correct release (destroy path) frees the lease and returns the work still queued', async () => {
    const a = makeProcess(1001);
    const claim = await a.lease.claim('scheduled', NO_WORK);
    await a.lease.begin(claim.owner);
    await a.lease.queueWake('arrived late');
    const released = await a.lease.release(claim.owner);
    assert.deepEqual(released?.reasons, ['arrived late']);
    assert.equal(await redis.exists(KEY), 0);
    assert.equal((await a.lease.pending()).count, 1);
  });
});

// Story: Echoed Heartbeat wake reasons never inflate the queued wake count (PR #4552)
// Asked: 2026-12-23 · Source: Jonathon via PO brief (nothing lost, one run per wake) and review of the coalesced-claim fix
// Catches: reason-only claims re-appending already-pending work, so one wake becomes many follow-ups
describe('coalesced reason-only claims (PR #4552)', () => {
  it('three reason-only claims echoing the pending reasons leave count and reasons unchanged', async () => {
    const owner = makeProcess(1001);
    assert.equal((await owner.lease.claim('scheduled', NO_WORK)).acquired, true);
    await owner.lease.defer({ count: 2, reasons: ['a', 'b'], workflowRecoveries: [] });
    const other = makeProcess(2002);
    for (let i = 0; i < 3; i++) {
      assert.equal((await other.lease.claim('a, b', NO_WORK)).acquired, false);
    }
    const pending = await other.lease.pending();
    assert.equal(pending.count, 2);
    assert.deepEqual(pending.reasons, ['a', 'b']);
  });

  it('with nothing pending, one coalesced reason-only claim records exactly one wake', async () => {
    const owner = makeProcess(1001);
    assert.equal((await owner.lease.claim('scheduled', NO_WORK)).acquired, true);
    const other = makeProcess(2002);
    assert.equal((await other.lease.claim('only ping', NO_WORK)).acquired, false);
    const pending = await other.lease.pending();
    assert.equal(pending.count, 1);
    assert.deepEqual(pending.reasons, ['only ping']);
  });
});

// Story: A hung Heartbeat is aborted and given a short grace to stop before its lock is released (review item 5)
// Asked: 2026-12-23 · Source: Jonathon via PO brief (H4) and review of the hung-run fix
// Catches: the grace period being removed or changed so a new cycle overlaps the old one on thread 'heartbeat'
describe('hung-run abort grace (review item 5)', () => {
  it('ships a 30 second grace after the 45 minute cap', () => {
    assert.equal(HEARTBEAT_HUNG_RUN_ABORT_GRACE_MS, 30_000);
  });
});
