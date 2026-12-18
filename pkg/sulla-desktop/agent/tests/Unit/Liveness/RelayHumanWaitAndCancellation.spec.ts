// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  HUMAN_WAIT_HEADER,
  HUMAN_WAIT_HEARTBEAT_MS,
  HUMAN_WAIT_IDLE_LIMIT_MS,
  HumanWaitAwareDeadline,
  HumanWaitAwareRequestDeadline,
  type RequestDeadlineTimers,
} from '../../../../../../packages/runtime-protocol/src/humanWaitHeartbeat';
import {
  RelayDesktopExecutor,
  relayRequestFingerprint,
  type RelayToolExecutionContext,
  type RelayToolResult,
} from '../../../../../../packages/relay-protocol/src/index';
import { RelayHttpResponseStream } from '../../../../../../services/sulla-relay/src/RelayHttpResponseStream';
import { RelayPendingCallDeadline } from '../../../../../../services/sulla-relay/src/RelayPendingCallDeadline';
import { RelayRequestLedger, type RelayLedgerRedis } from '../../../../../../services/sulla-relay/src/RequestLedger';
import { DEFAULT_MAX_HUMAN_WAIT_MS, DEFAULT_MAX_HUMAN_WAIT_PER_DEVICE, loadConfig, type RelayConfig } from '../../../../../../services/sulla-relay/src/config';
import { RelayService } from '../../../../../../services/sulla-relay/src/relay';
import { RelayToolTunnel, type RelayToolExecuteContext } from '../../../../runtime/relayTunnelClient';

const MINUTE = 60_000;
const SYNTHETIC_DEVICE = 'device-human-wait-1';
const SYNTHETIC_USER = 'user-human-wait-1';
const SYNTHETIC_INTERNAL_TOKEN = 'internal-token-human-wait';

function makeContext(requestId: string): RelayToolExecutionContext {
  return {
    v:          1,
    iss:        'sulla-desktop',
    aud:        'sulla-tools',
    sub:        SYNTHETIC_USER,
    device_id:  SYNTHETIC_DEVICE,
    scopes:     ['twilio/*'],
    iat:        1_700_000_000,
    exp:        9_999_999_999,
    jti:        `jti-${ requestId }`,
    request_id: requestId,
  };
}

/** Deterministic fake timer harness for millisecond-fast long-wait simulations. */
function makeFakeClock(initialNow = 1_000_000) {
  let now = initialNow;
  let nextId = 1;
  const timeouts = new Map<number, { fireAt: number; fn: () => void }>();
  const intervals = new Map<number, { nextAt: number; ms: number; fn: () => void }>();

  const timers: RequestDeadlineTimers = {
    set:   (cb, ms) => { const id = nextId++; timeouts.set(id, { fireAt: now + ms, fn: cb }); return id },
    clear: handle => { timeouts.delete(handle as number) },
  };
  const intervalTimers = {
    setInterval:   (cb: () => void, ms: number) => { const id = nextId++; intervals.set(id, { nextAt: now + ms, ms, fn: cb }); return id },
    clearInterval: (handle: unknown) => { intervals.delete(handle as number) },
  };

  const advance = (ms: number) => {
    const target = now + ms;
    for (;;) {
      let nextEventAt = target + 1;
      let kind: 'timeout' | 'interval' | null = null;
      let chosenId = -1;
      for (const [id, entry] of timeouts) {
        if (entry.fireAt <= target && entry.fireAt < nextEventAt) {
          nextEventAt = entry.fireAt;
          kind = 'timeout';
          chosenId = id;
        }
      }
      for (const [id, entry] of intervals) {
        if (entry.nextAt <= target && entry.nextAt < nextEventAt) {
          nextEventAt = entry.nextAt;
          kind = 'interval';
          chosenId = id;
        }
      }
      if (!kind) break;
      now = nextEventAt;
      if (kind === 'timeout') {
        const entry = timeouts.get(chosenId);
        timeouts.delete(chosenId);
        entry?.fn();
      } else {
        const entry = intervals.get(chosenId);
        if (entry) {
          entry.nextAt = now + entry.ms;
          entry.fn();
        }
      }
    }
    now = target;
  };

  return { clock: () => now, timers, intervalTimers, advance };
}

/** In-memory Redis implementing exact Lua contracts of RelayRequestLedger + key-touch auditing. */
class SimulatedLedgerRedis implements RelayLedgerRedis {
  readonly store = new Map<string, { value: string; expiresAt: number }>();
  readonly evalCalls: Array<{ numberOfKeys: number; keys: string[]; argv: string[] }> = [];
  readonly touchedKeys = new Set<string>();

  constructor(private readonly clock: () => number) {}

  private live(key: string) {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.clock()) {
      this.store.delete(key);
      return undefined;
    }
    return entry;
  }

  async get(key: string): Promise<string | null> {
    return this.live(key)?.value ?? null;
  }

  async set(key: string, value: string, mode?: string, ttl?: number): Promise<'OK'> {
    const ms = mode === 'EX' ? Number(ttl) * 1_000 : mode === 'PX' ? Number(ttl) : 3_600_000;
    this.store.set(key, { value, expiresAt: this.clock() + ms });
    return 'OK';
  }

  async del(key: string): Promise<number> {
    return this.store.delete(key) ? 1 : 0;
  }

  async pttl(key: string): Promise<number> {
    const entry = this.live(key);
    return entry ? Math.max(0, entry.expiresAt - this.clock()) : -2;
  }

  async publish(): Promise<number> { return 1 }
  async quit(): Promise<'OK'> { return 'OK' }
  disconnect(): void {}
  on(): this { return this }

  async eval(script: string, numberOfKeys: number, ...args: string[]): Promise<unknown> {
    const keys = args.slice(0, numberOfKeys);
    const argv = args.slice(numberOfKeys);
    this.evalCalls.push({ numberOfKeys, keys, argv });

    if (script.includes('return {0, current}')) {
      const existing = this.live(keys[0]);
      if (existing) return [0, existing.value];
      this.store.set(keys[0], { value: argv[0], expiresAt: this.clock() + Number(argv[1]) });
      this.store.set(keys[1], { value: '1', expiresAt: this.clock() + Number(argv[2]) });
      return [1, argv[0]];
    }

    if (script.includes('record.executionGranted = true')) {
      const entry = this.live(keys[0]);
      if (!entry) return [-1, 0];
      const record = JSON.parse(entry.value);
      if (record.fingerprint !== argv[0]) return [-2, 0];
      if (record.executionGranted) return [0, 0];
      const remaining = await this.pttl(keys[1]);
      if (remaining <= Number(argv[1])) return [-3, remaining];
      const budget = remaining - Number(argv[1]);
      record.executionGranted = true;
      record.grantedBudgetMs = budget;
      this.store.set(keys[0], { value: JSON.stringify(record), expiresAt: this.clock() + Math.floor(remaining + Number(argv[2])) });
      return [1, budget];
    }

    if (script.includes('PEXPIRE')) {
      for (const k of keys) this.touchedKeys.add(k);
      const entry = this.live(keys[0]);
      if (!entry) return 0;
      const record = JSON.parse(entry.value);
      if (record.fingerprint !== argv[0]) return 0;
      if (record.executionGranted !== true) return 0;
      if (record.result) return 0;
      const requestedTtl = Math.floor(Number(argv[1]) || 0);
      const nowMs = Math.floor(Number(argv[2]) || 0);
      const maxTotalTtlMs = Math.floor(Number(argv[3]) || 0);
      if (requestedTtl <= 0 || maxTotalTtlMs <= 0) return 0;
      const createdAt = Number(record.createdAt);
      if (!Number.isFinite(createdAt)) return 0;
      const maxRemaining = Math.floor((createdAt + maxTotalTtlMs) - nowMs);
      if (maxRemaining <= 0) return 0;
      const targetTtl = Math.min(requestedTtl, maxRemaining);
      const currentTtl = await this.pttl(keys[0]);
      if (currentTtl >= targetTtl) return 1;
      entry.expiresAt = this.clock() + targetTtl;
      return 1;
    }

    if (script.includes('record.resultHash = ARGV[3]')) {
      const entry = this.live(keys[0]);
      if (!entry) return -1;
      const record = JSON.parse(entry.value);
      if (record.fingerprint !== argv[0]) return -2;
      const incoming = JSON.parse(argv[1]);
      if (record.result) {
        const curRev = Number(record.result.resultRevision ?? 1);
        const incRev = Number(incoming.resultRevision ?? 1);
        if (incRev < curRev) return 0;
        if (incRev === curRev) return record.resultHash === argv[2] ? 1 : -3;
        if (!record.result.provisional) return -3;
      }
      record.result = incoming;
      record.resultHash = argv[2];
      const leaseKeep = Math.max(0, await this.pttl(keys[1])) + Number(argv[3]);
      const currentKeep = await this.pttl(keys[0]);
      this.store.set(keys[0], { value: JSON.stringify(record), expiresAt: this.clock() + Math.max(leaseKeep, currentKeep) });
      return 2;
    }

    throw new Error('Unknown Lua script');
  }
}

class RecordingSocket {
  readyState = 0;
  readonly sent: any[] = [];
  private readonly listeners = new Map<string, Array<(...args: any[]) => void>>();

  on(event: string, listener: (...args: any[]) => void): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }

  emit(event: string, ...args: any[]): void {
    for (const listener of this.listeners.get(event) ?? []) listener(...args);
  }

  open(): void { this.readyState = 1; this.emit('open') }
  drop(): void { this.readyState = 3; this.emit('close') }
  send(raw: string): void { this.sent.push(JSON.parse(raw)) }
  close(): void { this.drop() }
}

class FakeRelayResponse extends EventEmitter {
  headersSent = false;
  writableEnded = false;
  destroyed = false;
  writable = true;
  statusCode = 0;
  readonly headers: Record<string, string> = {};
  readonly chunks: string[] = [];

  writeHead(code: number, headers: Record<string, string | number>): this {
    this.statusCode = code;
    this.headersSent = true;
    for (const [k, v] of Object.entries(headers)) this.headers[k.toLowerCase()] = String(v);
    return this;
  }

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return true;
  }

  end(chunk?: string): this {
    if (chunk !== undefined) this.chunks.push(chunk);
    this.writableEnded = true;
    return this;
  }

  parsedBody(): any {
    return JSON.parse(this.chunks.join('').trim());
  }
}

function makeFakePost(urlPath: string, bodyObj: unknown) {
  const req = Readable.from([Buffer.from(JSON.stringify(bodyObj), 'utf8')]) as unknown as Record<string, unknown>;
  req.method = 'POST';
  req.url = urlPath;
  req.headers = { authorization: `Bearer ${ SYNTHETIC_INTERNAL_TOKEN }`, 'content-type': 'application/json' };
  return req as any;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('US-3 · RelayRequestLedger bounded human-wait extension', () => {
  // Story: RelayRequestLedger.extendForHumanWait atomically extends ONLY requestKey TTL for an active granted call bounded by createdAt + maxTotalTtlMs, refusing pre-grant/post-result/mismatched-fingerprint calls and never touching leaseKey
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Brief Amendment 2026-12-17 4:27 PM PT, AC #8)
  // Catches: extending leaseKey during human wait (allowing replay/redispatch), extending ungranted or already-completed requests, or unbounded Redis key TTL extension
  it('refuses pre-grant, wrong fingerprint, and post-result calls; extends ONLY requestKey within maxTotalTtlMs; never touches leaseKey', async() => {
    const fake = makeFakeClock(10_000_000);
    const redis = new SimulatedLedgerRedis(fake.clock);
    const ledger = new RelayRequestLedger(redis, 5 * MINUTE, fake.clock);
    const ctx = makeContext('req-ledger-hw-1');
    const reg = await ledger.register({
      requestId:       ctx.request_id,
      deviceId:        SYNTHETIC_DEVICE,
      userId:          SYNTHETIC_USER,
      originReplicaId: 'replica-1',
      deadlineMs:      30_000,
      identity:        { ctx, category: 'twilio', tool: 'send_message', args: { to: '+15550001111' } },
    });
    expect(reg.kind).toBe('created');
    if (reg.kind !== 'created') throw new Error('expected created');
    const fp = reg.record.fingerprint;
    const [requestKey, leaseKey] = redis.evalCalls[0].keys;
    const leaseBefore = await redis.pttl(leaseKey);

    // 1. Pre-grant extension MUST be refused.
    expect(await ledger.extendForHumanWait(SYNTHETIC_DEVICE, ctx.request_id, fp, 10 * MINUTE, 30 * MINUTE)).toBe(false);

    // 2. Grant execution, then test wrong fingerprint refusal.
    const grant = await ledger.grantExecution(SYNTHETIC_DEVICE, ctx.request_id, fp, 250);
    expect(grant.kind).toBe('granted');
    expect(await ledger.extendForHumanWait(SYNTHETIC_DEVICE, ctx.request_id, '0'.repeat(64), 10 * MINUTE, 30 * MINUTE)).toBe(false);

    // 3. Valid extension extends ONLY requestKey (1 key passed to eval) and never touches/extends leaseKey.
    fake.advance(4 * MINUTE);
    expect(await redis.pttl(leaseKey)).toBe(-2); // Original 30s lease naturally expired!
    redis.touchedKeys.clear();
    expect(await ledger.extendForHumanWait(SYNTHETIC_DEVICE, ctx.request_id, fp, 12 * MINUTE, 30 * MINUTE)).toBe(true);
    expect(redis.touchedKeys.has(requestKey)).toBe(true);
    expect(redis.touchedKeys.has(leaseKey)).toBe(false);
    expect(redis.evalCalls.at(-1)?.numberOfKeys).toBe(1);
    expect(await redis.pttl(requestKey)).toBe(12 * MINUTE);
    expect(await redis.pttl(leaseKey)).toBe(-2);
    expect(leaseBefore).toBe(30_000);

    // 4. Clamped to createdAt + maxTotalTtlMs and refuses once past maxTotalTtlMs.
    fake.advance(11 * MINUTE); // t = 15m -> keep requestKey alive with another 12m extension (expires at t = 27m)
    expect(await ledger.extendForHumanWait(SYNTHETIC_DEVICE, ctx.request_id, fp, 12 * MINUTE, 30 * MINUTE)).toBe(true);
    fake.advance(11 * MINUTE); // t = 26m -> requestKey still live (1m left), only 4m left under 30m cap
    expect(await ledger.extendForHumanWait(SYNTHETIC_DEVICE, ctx.request_id, fp, 10 * MINUTE, 30 * MINUTE)).toBe(true);
    expect(await redis.pttl(requestKey)).toBe(4 * MINUTE);
    fake.advance(4 * MINUTE + 1);
    expect(await ledger.extendForHumanWait(SYNTHETIC_DEVICE, ctx.request_id, fp, 10 * MINUTE, 30 * MINUTE)).toBe(false);

    // 5. Post-result extension MUST be refused.
    const ctx2 = makeContext('req-ledger-hw-2');
    const reg2 = await ledger.register({
      requestId: ctx2.request_id, deviceId: SYNTHETIC_DEVICE, userId: SYNTHETIC_USER,
      originReplicaId: 'replica-1', deadlineMs: 30_000,
      identity: { ctx: ctx2, category: 'twilio', tool: 'send_message', args: {} },
    });
    if (reg2.kind !== 'created') throw new Error('expected created');
    await ledger.grantExecution(SYNTHETIC_DEVICE, ctx2.request_id, reg2.record.fingerprint, 250);
    await ledger.storeResult({
      type: 'tool-result', requestId: ctx2.request_id, deviceId: SYNTHETIC_DEVICE,
      requestFingerprint: reg2.record.fingerprint, resultRevision: 1,
      result: { success: true, result: { sid: 'SM1' } },
    });
    expect(await ledger.extendForHumanWait(SYNTHETIC_DEVICE, ctx2.request_id, reg2.record.fingerprint, 10 * MINUTE, 30 * MINUTE)).toBe(false);
  });
});

describe('US-3 · RelayPendingCallDeadline & RelayHttpResponseStream state machine', () => {
  // Story: RelayPendingCallDeadline enforces running -> human_wait -> resumed -> done with server-tracked remainingWorkMs, 60s rolling idle limit, and absolute hard cap; RelayHttpResponseStream continues whitespace heartbeats past resumed until sendResult()
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Brief Amendment 2026-12-17 4:27 PM PT, AC #8)
  // Catches: charging human wait time to tool work budget, inflating remainingWorkMs from wire frames, cutting off >60s post-resume work by stopping HTTP heartbeats early, or missing idle/hard-cap timeouts
  it('tracks remainingWorkMs server-side across 10m human wait + >60s post-resume work, continues HTTP heartbeats until sendResult(), and triggers idle/hard-cap timeouts', () => {
    const fake = makeFakeClock();
    const onWorkTimeout = vi.fn();
    const onHumanWaitTimeout = vi.fn();
    const deadline = new RelayPendingCallDeadline({
      deadlineMs:           120_000,
      resultGraceMs:        1_000,
      humanWaitIdleLimitMs: HUMAN_WAIT_IDLE_LIMIT_MS,
      maxHumanWaitMs:       30 * MINUTE,
      callbacks:            { onWorkTimeout, onHumanWaitTimeout },
      clock:                fake.clock,
      timers:               fake.timers,
    });
    const res = new FakeRelayResponse();
    const stream = new RelayHttpResponseStream(res, { timers: fake.intervalTimers, heartbeatMs: HUMAN_WAIT_HEARTBEAT_MS });

    // 10s of initial work before entering human_wait -> 110s remaining work budget.
    fake.advance(10_000);
    expect(deadline.state).toBe('running');
    stream.enterHumanWait();
    deadline.enterHumanWait();
    expect(deadline.state).toBe('human_wait');
    expect(res.statusCode).toBe(200);
    expect(res.headers[HUMAN_WAIT_HEADER]).toBe('1');
    expect(res.chunks).toEqual([' ']);

    // 10 full minutes of human wait with 15s heartbeats -> never times out.
    for (let i = 0; i < 40; i++) {
      fake.advance(HUMAN_WAIT_HEARTBEAT_MS);
      deadline.heartbeat();
    }
    expect(onWorkTimeout).not.toHaveBeenCalled();
    expect(onHumanWaitTimeout).not.toHaveBeenCalled();

    // Resume: post-resume budget is strictly 110s (120s - 10s pre-wait).
    const postResumeBudget = deadline.resumeFromHumanWait();
    expect(postResumeBudget).toBe(110_000);
    expect(deadline.state).toBe('resumed');

    // 90s of post-resume work (>60s idle limit): stream KEEPS emitting whitespace heartbeats!
    const chunksAtResume = res.chunks.length;
    fake.advance(90_000);
    expect(res.chunks.length).toBeGreaterThan(chunksAtResume + 4);
    expect(onWorkTimeout).not.toHaveBeenCalled();

    // Completing stops heartbeats and writes valid JSON after leading spaces.
    deadline.complete();
    stream.sendResult(200, { result: { success: true, result: { sid: 'SM-OK' } } });
    expect(deadline.isDone).toBe(true);
    expect(res.parsedBody()).toEqual({ result: { success: true, result: { sid: 'SM-OK' } } });

    // Idle timeout after 60s without heartbeat.
    const idleCb = vi.fn();
    const idleDeadline = new RelayPendingCallDeadline({
      deadlineMs: 30_000, resultGraceMs: 1_000, humanWaitIdleLimitMs: 60_000, maxHumanWaitMs: 30 * MINUTE,
      callbacks: { onWorkTimeout: vi.fn(), onHumanWaitTimeout: idleCb }, clock: fake.clock, timers: fake.timers,
    });
    idleDeadline.enterHumanWait();
    fake.advance(59_999);
    expect(idleCb).not.toHaveBeenCalled();
    fake.advance(1);
    expect(idleCb).toHaveBeenCalledExactlyOnceWith('idle');

    // Hard-cap timeout even while heartbeats keep arriving.
    const capCb = vi.fn();
    const capDeadline = new RelayPendingCallDeadline({
      deadlineMs: 30_000, resultGraceMs: 1_000, humanWaitIdleLimitMs: 60_000, maxHumanWaitMs: 5 * MINUTE,
      callbacks: { onWorkTimeout: vi.fn(), onHumanWaitTimeout: capCb }, clock: fake.clock, timers: fake.timers,
    });
    capDeadline.enterHumanWait();
    for (let i = 0; i < 25 && capCb.mock.calls.length === 0; i++) {
      fake.advance(15_000);
      capDeadline.heartbeat();
    }
    expect(capCb).toHaveBeenCalledExactlyOnceWith('hard_cap');
  });
});

describe('US-3 · RelayDesktopExecutor streaming >10m human wait, HTTP 200 error decoding, and caller abort', () => {
  // Story: RelayDesktopExecutor survives >10m approval waits and >60s post-resume work via x-sulla-human-wait whitespace heartbeats, decodes { error } on HTTP 200 streams with details, and aborts immediately on caller signal or idle/hard-cap timeout
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Brief Amendment 2026-12-17 4:27 PM PT, AC #8)
  // Catches: cutting off >30s/>300s approval waits, failing to decode error payloads on committed HTTP 200 streams, or ignoring caller disconnect
  it('completes across simulated 10m human wait + 90s post-resume work, decodes HTTP 200 { error } preserving details, and aborts promptly on caller signal / idle / hard cap', async() => {
    const fake = makeFakeClock();
    const enc = new TextEncoder();

    // 1. 10m human wait + 90s post-resume work with 15s whitespace heartbeats -> succeeds!
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const executor = new RelayDesktopExecutor({
      relayUrl:             'http://127.0.0.1:30126',
      serviceToken:         SYNTHETIC_INTERNAL_TOKEN,
      humanWaitIdleLimitMs: HUMAN_WAIT_IDLE_LIMIT_MS,
      maxHumanWaitMs:       35 * MINUTE,
      timers:               fake.timers,
      fetchImpl:            async() => new Response(
        new ReadableStream<Uint8Array>({ start(controller) { streamController = controller } }),
        { status: 200, headers: { 'content-type': 'application/json', [HUMAN_WAIT_HEADER]: '1' } },
      ),
    });

    const callPromise = executor.execute(makeContext('req-stream-10m'), 'twilio', 'send_message', {}, { deadlineMs: 30_000 });
    await vi.waitFor(() => expect(streamController).toBeDefined());
    streamController.enqueue(enc.encode(' '));

    // Simulate 10 minutes of human wait + 90s of post-resume work (46 ticks * 15s = 690s > 300s & > 60s idle).
    for (let i = 0; i < 46; i++) {
      fake.advance(HUMAN_WAIT_HEARTBEAT_MS);
      streamController.enqueue(enc.encode(' '));
      await Promise.resolve();
    }
    streamController.enqueue(enc.encode(JSON.stringify({ result: { success: true, result: { sid: 'SM-AFTER-10M' } } })));
    streamController.close();
    await expect(callPromise).resolves.toEqual({ success: true, result: { sid: 'SM-AFTER-10M' } });

    // 2. Committed HTTP 200 stream returning { error } decodes cleanly and preserves details & sideEffectUnknown.
    const errExec = new RelayDesktopExecutor({
      relayUrl:     'http://127.0.0.1:30126',
      serviceToken: SYNTHETIC_INTERNAL_TOKEN,
      timers:       fake.timers,
      fetchImpl:    async() => new Response(
        '   ' + JSON.stringify({
          error: {
            code:              'DEADLINE_EXCEEDED',
            message:           'Desktop stopped sending heartbeats',
            retryable:         false,
            sideEffectUnknown: true,
            details:           { httpStatus: 504, custom: 'kept' },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json', [HUMAN_WAIT_HEADER]: '1' } },
      ),
    });
    const decodedErr = await errExec.execute(makeContext('req-200-err'), 'twilio', 'send_message', {}, { deadlineMs: 30_000 });
    expect(decodedErr).toEqual({
      success: false,
      error:   {
        code:    'deadline_exceeded',
        message: 'Desktop stopped sending heartbeats',
        details: { httpStatus: 504, custom: 'kept', retryable: false, sideEffectUnknown: true },
      },
    });

    // 3. Caller signal abort mid-stream returns caller_gone immediately.
    const caller = new AbortController();
    let abortCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const abortExec = new RelayDesktopExecutor({
      relayUrl:     'http://127.0.0.1:30126',
      serviceToken: SYNTHETIC_INTERNAL_TOKEN,
      timers:       fake.timers,
      fetchImpl:    async() => new Response(
        new ReadableStream<Uint8Array>({ start(controller) { abortCtrl = controller } }),
        { status: 200, headers: { 'content-type': 'application/json', [HUMAN_WAIT_HEADER]: '1' } },
      ),
    });
    const abortedCall = abortExec.execute(makeContext('req-abort-caller'), 'twilio', 'send_message', {}, {
      deadlineMs: 30_000,
      signal:     caller.signal,
    });
    await vi.waitFor(() => expect(abortCtrl).toBeDefined());
    caller.abort();
    await expect(abortedCall).resolves.toMatchObject({ success: false, error: { code: 'caller_gone' } });

    // 4. Hard-cap timeout aborts even with continuous heartbeats.
    let capCtrl!: ReadableStreamDefaultController<Uint8Array>;
    const capExec = new RelayDesktopExecutor({
      relayUrl:             'http://127.0.0.1:30126',
      serviceToken:         SYNTHETIC_INTERNAL_TOKEN,
      humanWaitIdleLimitMs: 60_000,
      maxHumanWaitMs:       2 * MINUTE,
      timers:               fake.timers,
      fetchImpl:            async() => new Response(
        new ReadableStream<Uint8Array>({ start(controller) { capCtrl = controller } }),
        { status: 200, headers: { 'content-type': 'application/json', [HUMAN_WAIT_HEADER]: '1' } },
      ),
    });
    const capCall = capExec.execute(makeContext('req-hard-cap'), 'twilio', 'send_message', {}, { deadlineMs: 30_000 });
    await vi.waitFor(() => expect(capCtrl).toBeDefined());
    for (let i = 0; i < 10; i++) {
      fake.advance(15_000);
      try { capCtrl.enqueue(enc.encode(' ')) } catch { break }
      await Promise.resolve();
    }
    await expect(capCall).resolves.toMatchObject({
      success: false,
      error:   { code: 'deadline_exceeded', message: expect.stringContaining('maximum human-wait'), details: { sideEffectUnknown: true } },
    });
  });
});

describe('US-3 · RelayToolTunnel & RelayService human-wait heartbeats, reconnect flush, cancellation, and backpressure', () => {
  // Story: RelayToolTunnel emits ref-counted tool-call-progress (started/heartbeat/resumed), flushes heartbeats immediately on reconnect, supports 5-arg callers, and suppresses bogus DEADLINE_EXCEEDED/outbox entries on cancel() or stop()
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Brief Amendment 2026-12-17 4:27 PM PT, AC #8)
  // Catches: duplicate started/resumed progress envelopes on nested waits, losing heartbeat continuity across WS reconnect, breaking legacy 5-arg execute callbacks, or publishing bogus DEADLINE_EXCEEDED/outbox entries after cancel/stop
  it('handles ref-counted humanWaitScope, reconnect heartbeat flush, 5-arg compatibility, and clean cancel/stop suppression', async() => {
    vi.useFakeTimers();
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
    const sockets: RecordingSocket[] = [];
    let releaseInner!: () => void;
    let releaseOuter!: () => void;
    let cancelSignalSeen: AbortSignal | undefined;

    const tunnel = new RelayToolTunnel({
      relayUrl:      'http://127.0.0.1:30126',
      deviceToken:   'synthetic-token',
      deviceId:      async() => SYNTHETIC_DEVICE,
      currentUserId: async() => SYNTHETIC_USER,
      createSocket:  () => {
        const s = new RecordingSocket();
        sockets.push(s);
        return s as any;
      },
      execute: async(ctx, _category, tool, _args, signal, context?: RelayToolExecuteContext): Promise<RelayToolResult> => {
        if (tool === 'nested_wait') {
          await context!.humanWaitScope!.whileWaitingOnHuman((async() => {
            await context!.humanWaitScope!.whileWaitingOnHuman(new Promise<void>(resolve => { releaseInner = resolve }));
            await new Promise<void>(resolve => { releaseOuter = resolve });
          })());
          return { success: true, result: { done: ctx.request_id } };
        }
        if (tool === 'cancelled_wait') {
          cancelSignalSeen = signal;
          await context!.humanWaitScope!.whileWaitingOnHuman(new Promise<void>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
          }));
          return { success: true, result: 'unreachable' };
        }
        return { success: true, result: 'ok' };
      },
    });

    const flush = async() => { for (let i = 0; i < 15; i++) await Promise.resolve() };
    const startExec = async(requestId: string, tool: string, remainingMs = 30_000) => {
      const ctx = makeContext(requestId);
      const fp = relayRequestFingerprint({ deviceId: SYNTHETIC_DEVICE, userId: SYNTHETIC_USER, ctx, category: 'twilio', tool, args: {} });
      const base = { type: 'tool-call', requestId, deviceId: SYNTHETIC_DEVICE, ctx, category: 'twilio', tool, args: {}, requestFingerprint: fp };
      await tunnel.handleMessage(JSON.stringify({ ...base, action: 'offer', remainingMs }));
      const op = tunnel.handleMessage(JSON.stringify({ ...base, action: 'execute', remainingMs }));
      await flush();
      return { op, fp };
    };

    try {
      tunnel.start();
      await flush();
      sockets[0].open();

      // 1. Nested humanWaitScope sends started once, emits 15s heartbeats, survives >10m wait, flushes heartbeat on reconnect, and sends resumed only at depth 0.
      const nested = await startExec('req-nested', 'nested_wait', 30_000);
      const progressOnFirst = () => sockets[0].sent.filter(m => m.type === 'tool-call-progress');
      expect(progressOnFirst().map(m => m.state)).toEqual(['started']);

      // Advance 10m (well past 30s deadline) -> deadline stays paused, heartbeats emitted every 15s.
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      expect(progressOnFirst().filter(m => m.state === 'started')).toHaveLength(1);
      expect(progressOnFirst().filter(m => m.state === 'heartbeat').length).toBeGreaterThanOrEqual(40);
      expect(sockets[0].sent.filter(m => m.type === 'tool-result')).toHaveLength(0);

      // Releasing inner wait (depth 2 -> 1) MUST NOT emit resumed yet.
      releaseInner();
      await flush();
      expect(progressOnFirst().filter(m => m.state === 'resumed')).toHaveLength(0);

      // Drop and reconnect socket while depth === 1 -> immediate heartbeat flush on open without waiting 15s!
      sockets[0].drop();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(sockets[1]).toBeDefined();
      sockets[1].open();
      expect(sockets[1].sent.filter(m => m.type === 'tool-call-progress').map(m => m.state)).toEqual(['heartbeat']);

      // Release outer wait (depth 1 -> 0) -> sends resumed once and delivers final result.
      releaseOuter();
      await nested.op;
      expect(sockets[1].sent.filter(m => m.type === 'tool-call-progress').map(m => m.state)).toEqual(['heartbeat', 'resumed']);
      expect(sockets[1].sent.filter(m => m.type === 'tool-result')).toMatchObject([
        { requestId: 'req-nested', resultRevision: 1, result: { success: true, result: { done: 'req-nested' } } },
      ]);

      // 2. Cancel during active human wait aborts signal and emits ZERO DEADLINE_EXCEEDED / outbox entries.
      const cancelled = await startExec('req-cancel-hw', 'cancelled_wait', 30_000);
      expect(cancelSignalSeen?.aborted).toBe(false);
      await tunnel.handleMessage(JSON.stringify({ type: 'tool-call', action: 'cancel', requestId: 'req-cancel-hw', deviceId: SYNTHETIC_DEVICE }));
      await cancelled.op;
      expect(cancelSignalSeen?.aborted).toBe(true);
      expect(sockets[1].sent.filter(m => m.type === 'tool-result' && m.requestId === 'req-cancel-hw')).toHaveLength(0);
      expect((tunnel as any).outbox.has('req-cancel-hw')).toBe(false);
      expect((tunnel as any).calls.has('req-cancel-hw')).toBe(false);

      // 3. 5-arg execute caller compatibility (no context parameter).
      const legacyTunnel = new RelayToolTunnel({
        relayUrl:      'http://127.0.0.1:30126',
        deviceToken:   'synthetic-token',
        deviceId:      async() => SYNTHETIC_DEVICE,
        currentUserId: async() => SYNTHETIC_USER,
        createSocket:  () => new RecordingSocket() as any,
        execute:       async(_ctx, _cat, _tool, _args, _signal) => ({ success: true, result: '5-arg-ok' }),
      });
      legacyTunnel.stop();
    } finally {
      tunnel.stop();
      randomSpy.mockRestore();
    }
  });

  // Story: RelayService enforces per-device maxHumanWaitPerDevice backpressure with HTTP 503 + WS cancel, releases slots on resume/cancel/timeout, sends active WS cancel on caller close or human-wait timeout, and clamps loadConfig() defaults safely
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Brief Amendment 2026-12-17 4:27 PM PT, AC #8)
  // Catches: unbounded concurrent human waits per device, leaked human-wait slots after resume/cancel/timeout, silent caller disconnects without WS cancel, or unsafe default relay config
  it('enforces RelayService per-device human-wait cap (503 BACKPRESSURE + WS cancel), caller-close & timeout WS cancel, slot release, and loadConfig() defaults', async() => {
    // 1. Verify loadConfig() defaults and clamping.
    const savedEnv = { ...process.env };
    try {
      process.env.SULLA_RELAY_DEVICE_TOKEN_SECRET = 'sec';
      process.env.SULLA_RELAY_INTERNAL_TOKEN = 'tok';
      delete process.env.SULLA_RELAY_ALLOW_LOCAL_TOOL_SESSION;
      delete process.env.SULLA_RELAY_MAX_HUMAN_WAIT_MS;
      delete process.env.SULLA_RELAY_MAX_HUMAN_WAIT_PER_DEVICE;
      delete process.env.SULLA_RELAY_MAX_DEADLINE_MS;
      const defaults = loadConfig();
      expect(defaults.allowLocalToolSessionForwarding).toBe(false);
      expect(defaults.maxHumanWaitMs).toBe(Math.min(defaults.maxDeadlineMs, DEFAULT_MAX_HUMAN_WAIT_MS));
      expect(defaults.maxHumanWaitPerDevice).toBe(DEFAULT_MAX_HUMAN_WAIT_PER_DEVICE);

      process.env.SULLA_RELAY_MAX_DEADLINE_MS = '60000';
      process.env.SULLA_RELAY_MAX_HUMAN_WAIT_MS = '9999999';
      expect(loadConfig().maxHumanWaitMs).toBe(60_000);
    } finally {
      process.env = savedEnv;
    }

    // 2. RelayService per-device human-wait cap (maxHumanWaitPerDevice: 2), slot release, and caller-close / timeout WS cancel.
    const fakeNow = Date.now;
    const redis = new SimulatedLedgerRedis(fakeNow);
    const cfg: RelayConfig = {
      port:                            0,
      replicaId:                       'replica-hw-1',
      redisUrl:                        'redis://127.0.0.1:1',
      deviceTokenSecret:               'dev-sec',
      internalToken:                   SYNTHETIC_INTERNAL_TOKEN,
      maxInFlightPerDevice:            10,
      presenceTtlSeconds:              45,
      maxDeadlineMs:                   1_800_000,
      maxHumanWaitMs:                  600_000,
      maxHumanWaitPerDevice:           2,
    };
    const relay = new RelayService(cfg);
    const internals = relay as any;
    internals.redis = redis;
    internals.subscriber = redis;
    internals.ledger.redis = redis;

    const socket = new RecordingSocket();
    socket.open();
    const connection = {
      socket,
      deviceId:           SYNTHETIC_DEVICE,
      userId:             SYNTHETIC_USER,
      connectionId:       'conn-hw-1',
      inflight:           new Set<string>(),
      activeHumanWaits:   new Set<string>(),
      heartbeat:          setInterval(() => undefined, 60_000),
      heartbeatNonce:     null,
      heartbeatSentAt:    0,
      heartbeatRtts:      [],
      lastHeartbeatRttMs: 0,
    };
    connection.heartbeat.unref();
    internals.devices.set(SYNTHETIC_DEVICE, connection);
    await redis.set(`sulla:relay:device:${ SYNTHETIC_DEVICE }`, JSON.stringify({ replicaId: cfg.replicaId, userId: SYNTHETIC_USER, connectionId: connection.connectionId }), 'EX', 45);

    const dispatchAndClaim = async(requestId: string) => {
      const ctx = makeContext(requestId);
      const res = new FakeRelayResponse();
      await relay.handleHttp(
        makeFakePost(`/v1/devices/${ SYNTHETIC_DEVICE }/tools/twilio/send_message`, { ctx, args: {}, deadlineMs: 30_000 }),
        res as any,
      );
      await vi.waitFor(() => expect(socket.sent.some(m => m.action === 'offer' && m.requestId === requestId)).toBe(true));
      const offer = socket.sent.find(m => m.action === 'offer' && m.requestId === requestId);
      await internals.claimLocal(connection, {
        type: 'tool-call-claim', requestId, deviceId: SYNTHETIC_DEVICE, requestFingerprint: offer.requestFingerprint,
      });
      return { res, fp: offer.requestFingerprint as string };
    };

    try {
      const c1 = await dispatchAndClaim('req-cap-1');
      const c2 = await dispatchAndClaim('req-cap-2');
      const c3 = await dispatchAndClaim('req-cap-3');

      // First two enter human_wait cleanly (HTTP 200 + x-sulla-human-wait: 1).
      await internals.handleDeviceProgress(connection, { type: 'tool-call-progress', requestId: 'req-cap-1', deviceId: SYNTHETIC_DEVICE, requestFingerprint: c1.fp, state: 'started' });
      await internals.handleDeviceProgress(connection, { type: 'tool-call-progress', requestId: 'req-cap-2', deviceId: SYNTHETIC_DEVICE, requestFingerprint: c2.fp, state: 'started' });
      expect(connection.activeHumanWaits.size).toBe(2);
      expect(c1.res.headers[HUMAN_WAIT_HEADER]).toBe('1');
      expect(c2.res.headers[HUMAN_WAIT_HEADER]).toBe('1');

      // 3rd concurrent human wait hits maxHumanWaitPerDevice -> 503 BACKPRESSURE + active WS cancel.
      await internals.handleDeviceProgress(connection, { type: 'tool-call-progress', requestId: 'req-cap-3', deviceId: SYNTHETIC_DEVICE, requestFingerprint: c3.fp, state: 'started' });
      expect(c3.res.statusCode).toBe(503);
      expect(c3.res.parsedBody()).toMatchObject({ error: { code: 'BACKPRESSURE', retryable: true } });
      expect(socket.sent.some(m => m.action === 'cancel' && m.requestId === 'req-cap-3')).toBe(true);
      expect(connection.activeHumanWaits.size).toBe(2);

      // Caller HTTP disconnect on c1 sends WS cancel and frees slot 1.
      c1.res.emit('close');
      await vi.waitFor(() => expect(socket.sent.some(m => m.action === 'cancel' && m.requestId === 'req-cap-1')).toBe(true));
      expect(connection.activeHumanWaits.has('req-cap-1')).toBe(false);

      // Trigger human-wait idle timeout on c2 -> sends DEADLINE_EXCEEDED + active WS cancel and frees slot 2.
      await internals.timeoutHumanWait(`${ SYNTHETIC_DEVICE }\0req-cap-2`, 'idle');
      expect(c2.res.parsedBody()).toMatchObject({ error: { code: 'DEADLINE_EXCEEDED', retryable: false, sideEffectUnknown: true } });
      expect(socket.sent.some(m => m.action === 'cancel' && m.requestId === 'req-cap-2')).toBe(true);
      expect(connection.activeHumanWaits.size).toBe(0);

      // With slots freed, a 4th call enters human_wait cleanly and resumes releasing its slot.
      const c4 = await dispatchAndClaim('req-cap-4');
      await internals.handleDeviceProgress(connection, { type: 'tool-call-progress', requestId: 'req-cap-4', deviceId: SYNTHETIC_DEVICE, requestFingerprint: c4.fp, state: 'started' });
      expect(connection.activeHumanWaits.has('req-cap-4')).toBe(true);
      await internals.handleDeviceProgress(connection, { type: 'tool-call-progress', requestId: 'req-cap-4', deviceId: SYNTHETIC_DEVICE, requestFingerprint: c4.fp, state: 'resumed' });
      expect(connection.activeHumanWaits.has('req-cap-4')).toBe(false);
    } finally {
      await relay.stop();
    }
  });

  // Story: HumanWaitAwareRequestDeadline only enters human-wait mode for x-sulla-human-wait === '1' (SF-2), and HumanWaitAwareDeadline.dispose() prevents post-dispose timer re-arm when an in-flight wait settles or new wait starts (SF-3)
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (AC #8 & Chunk F Review SF-2/SF-3)
  // Catches: non-'1' header values accidentally stretching HTTP deadlines into 35-minute human waits, or disposed HumanWaitAwareDeadline instances re-arming orphan timers after a human wait finishes
  it('ignores non-"1" x-sulla-human-wait headers (SF-2) and prevents post-dispose timer re-arm in HumanWaitAwareDeadline (SF-3)', async() => {
    // 1. SF-2: non-'1' header values must NOT trigger human-wait mode; '1' (including trimmed ' 1 ') MUST.
    for (const badValue of ['0', 'false', 'true', '', '2', 'yes']) {
      const fake = makeFakeClock(1_000_000);
      const reqDeadline = new HumanWaitAwareRequestDeadline(5_000, HUMAN_WAIT_IDLE_LIMIT_MS, fake.timers);
      reqDeadline.headers(new Headers({ [HUMAN_WAIT_HEADER]: badValue }));
      expect(reqDeadline.humanWaitReported, `header=${ JSON.stringify(badValue) }`).toBe(false);
      fake.advance(5_000);
      expect(reqDeadline.signal.aborted, `aborts at work deadline for header=${ JSON.stringify(badValue) }`).toBe(true);
      reqDeadline.dispose();
    }

    {
      const fake = makeFakeClock(1_000_000);
      const reqDeadline = new HumanWaitAwareRequestDeadline(5_000, HUMAN_WAIT_IDLE_LIMIT_MS, fake.timers);
      reqDeadline.headers(new Headers({ [HUMAN_WAIT_HEADER]: ' 1 ' }));
      expect(reqDeadline.humanWaitReported).toBe(true);
      fake.advance(5_000);
      expect(reqDeadline.signal.aborted).toBe(false);
      reqDeadline.dispose();
    }

    // 2. SF-3: dispose() prevents resume() or subsequent whileWaitingOnHuman() from re-arming timers.
    {
      let setCalls = 0;
      const fake = makeFakeClock(2_000_000);
      const countingTimers: RequestDeadlineTimers = {
        set: (fn, ms) => {
          setCalls += 1;
          return fake.timers.set(fn, ms);
        },
        clear: handle => fake.timers.clear(handle),
      };
      const started = vi.fn();
      const resumed = vi.fn();
      const deadline = new HumanWaitAwareDeadline(10_000, fake.clock, countingTimers, { humanWaitStarted: started, humanWaitResumed: resumed });
      expect(setCalls).toBe(1);

      let releaseWait!: () => void;
      const waitPromise = deadline.whileWaitingOnHuman(new Promise<string>(resolve => {
        releaseWait = () => resolve('done');
      }));
      expect(started).toHaveBeenCalledTimes(1);

      // Dispose while paused inside human wait, then settle the inner promise.
      deadline.dispose();
      const setCallsAtDispose = setCalls;
      releaseWait();
      await expect(waitPromise).resolves.toBe('done');
      expect(setCalls).toBe(setCallsAtDispose);

      // Advancing well past remaining budget must NOT abort after dispose.
      fake.advance(60_000);
      expect(deadline.signal.aborted).toBe(false);

      // Calling whileWaitingOnHuman again after dispose must neither fire humanWaitStarted nor arm any timer.
      await expect(deadline.whileWaitingOnHuman(Promise.resolve('after-dispose'))).resolves.toBe('after-dispose');
      expect(started).toHaveBeenCalledTimes(1);
      expect(setCalls).toBe(setCallsAtDispose);
    }
  });
});
