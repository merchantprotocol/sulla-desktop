// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story: a tool call that is already running on Desktop must still return its real result when the
// ephemeral sulla_redis restarts mid-call (it used to hang 120 s, then DEADLINE_EXCEEDED, because the
// restart wiped the request ledger and presence keys).
// Asked by: Jonathon (human), reset-fix follow-up epic (defect 3 "exec hang"), brief 2026-12-28.
// Fixed in: PR #4741 (services/sulla-relay InFlightResultFallback + RequestLedger.restoreResult).
//
// No real Redis, sockets, or timers: an in-memory Redis stand-in, a fake Desktop socket and fake
// HTTP request/response objects drive the real RelayService.

import crypto from 'node:crypto';

import { afterEach, describe, expect, it } from 'vitest';

import { relayRequestFingerprint } from '../../../../../../packages/relay-protocol/src/relayProtocol';
import { InFlightResultFallback } from '../../../../../../services/sulla-relay/src/InFlightResultFallback';
import { RelayService } from '../../../../../../services/sulla-relay/src/relay';

import type { RelayConfig } from '../../../../../../services/sulla-relay/src/config';
import type { RelayToolExecutionContext, RelayToolResultEnvelope } from '../../../../../../packages/relay-protocol/src/relayProtocol';

const INTERNAL_TOKEN = 'restart-spec-internal-token';

/** In-memory stand-in for ioredis implementing the RelayRedisClient surface the relay uses. */
class FakeRedis {
  status: 'ready' | 'reconnecting' = 'ready';
  down = false;
  receivers = 1;
  readonly published: string[] = [];
  private readonly store = new Map<string, { value: string; expiresAt: number | null }>();

  /** Simulates an ephemeral Redis restart: every key is gone, the connection is healthy again. */
  wipe(): void { this.store.clear() }

  private guard(): void { if (this.down) throw new Error('Connection is closed') }
  private live(key: string): string | null {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) { this.store.delete(key); return null }
    return entry.value;
  }
  private put(key: string, value: string, ttlMs: number): void {
    this.store.set(key, { value, expiresAt: Date.now() + ttlMs });
  }

  async connect(): Promise<void> { /* ready */ }
  async subscribe(): Promise<void> { /* no-op */ }
  async ping(): Promise<string> { this.guard(); return 'PONG' }
  async quit(): Promise<void> { /* no-op */ }
  disconnect(): void { /* no-op */ }
  on(): this { return this }

  async get(key: string): Promise<string | null> { this.guard(); return this.live(key) }
  async del(key: string): Promise<number> { this.guard(); return this.store.delete(key) ? 1 : 0 }
  async publish(_channel: string, message: string): Promise<number> {
    this.guard();
    this.published.push(message);
    return this.receivers;
  }
  async pttl(key: string): Promise<number> {
    this.guard();
    if (this.live(key) === null) return -2;
    const entry = this.store.get(key)!;
    return entry.expiresAt === null ? -1 : Math.max(0, entry.expiresAt - Date.now());
  }
  async set(key: string, value: string, mode: 'EX' | 'PX', ttl: number, condition?: 'NX'): Promise<'OK' | null> {
    this.guard();
    if (condition === 'NX' && this.live(key) !== null) return null;
    this.put(key, value, mode === 'EX' ? ttl * 1000 : ttl);
    return 'OK';
  }

  /** Faithful emulation of the ledger and presence Lua scripts (matched by their distinctive lines). */
  async eval(script: string, _numberOfKeys: number, ...args: string[]): Promise<unknown> {
    this.guard();
    if (script.includes('return {1, ARGV[1]}')) {
      const [requestKey, leaseKey, raw, requestPx, leasePx] = args;
      const current = this.live(requestKey);
      if (current) return [0, current];
      this.put(requestKey, raw, Number(requestPx));
      this.put(leaseKey, '1', Number(leasePx));
      return [1, raw];
    }
    if (script.includes('record.grantedBudgetMs = budget')) {
      const [requestKey, leaseKey, fingerprint, safetyMs, retentionMs] = args;
      const raw = this.live(requestKey);
      if (!raw) return [-1, 0];
      const record = JSON.parse(raw);
      if (record.fingerprint !== fingerprint) return [-2, 0];
      if (record.executionGranted) return [0, 0];
      const remaining = await this.pttl(leaseKey);
      if (remaining <= Number(safetyMs)) return [-3, remaining];
      const budget = remaining - Number(safetyMs);
      record.executionGranted = true;
      record.grantedBudgetMs = budget;
      this.put(requestKey, JSON.stringify(record), Math.floor(remaining + Number(retentionMs)));
      return [1, budget];
    }
    if (script.includes('record.resultHash = ARGV[3]')) {
      const [requestKey, leaseKey, fingerprint, encoded, hash, retentionMs] = args;
      const raw = this.live(requestKey);
      if (!raw) return -1;
      const record = JSON.parse(raw);
      if (record.fingerprint !== fingerprint) return -2;
      const incoming = JSON.parse(encoded);
      if (record.result) {
        const currentRevision = Number(record.result.resultRevision ?? 1);
        const incomingRevision = Number(incoming.resultRevision ?? 1);
        if (incomingRevision < currentRevision) return 0;
        if (incomingRevision === currentRevision) return record.resultHash === hash ? 1 : -3;
        if (!record.result.provisional) return -3;
      }
      record.result = incoming;
      record.resultHash = hash;
      const lease = Math.max(0, await this.pttl(leaseKey));
      const keep = Math.max(lease + Number(retentionMs), await this.pttl(requestKey));
      this.put(requestKey, JSON.stringify(record), keep);
      return 2;
    }
    if (script.includes('current.connectionId ~= ARGV[1]')) {
      const [presenceKey, connectionId, payload, ttlSeconds] = args;
      const raw = this.live(presenceKey);
      if (raw && JSON.parse(raw).connectionId !== connectionId) return 0;
      this.put(presenceKey, payload, Number(ttlSeconds) * 1000);
      return 1;
    }
    throw new Error(`FakeRedis: unsupported script ${ script.slice(0, 60) }`);
  }
}

class FakeSocket {
  readyState = 1;
  readonly sent: any[] = [];
  send(raw: string): void { this.sent.push(JSON.parse(raw)) }
  ping(_payload: string, _mask: boolean, callback?: (error?: Error) => void): void { callback?.() }
  terminate(): void { this.readyState = 3 }
  close(): void { this.readyState = 3 }
  ofType(type: string, action?: string): any[] {
    return this.sent.filter(message => message.type === type && (action === undefined || message.action === action));
  }
}

class FakeResponse {
  statusCode = 0;
  body = '';
  headersSent = false;
  writableEnded = false;
  writable = true;
  destroyed = false;
  writeHead(status: number): this { this.statusCode = status; this.headersSent = true; return this }
  write(chunk: string): boolean { this.body += chunk; return true }
  end(chunk?: string): void { if (chunk) this.body += chunk; this.writableEnded = true }
  on(): this { return this }
  json(): any { return JSON.parse(this.body.trim()) }
}

function fakeRequest(url: string, body: unknown): any {
  return {
    method:  'POST',
    url,
    headers: { authorization: `Bearer ${ INTERNAL_TOKEN }` },
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)) },
  };
}

interface Harness {
  redis:      FakeRedis;
  service:    RelayService;
  internals:  any;
  socket:     FakeSocket;
  connection: any;
  deviceId:   string;
  userId:     string;
  config:     RelayConfig;
}

const harnesses: Harness[] = [];

function createHarness(): Harness {
  const redis = new FakeRedis();
  const config: RelayConfig = {
    port: 0, replicaId: `relay-restart-${ crypto.randomUUID() }`, redisUrl: 'redis://unused',
    deviceTokenSecret: 'restart-spec-device-secret', internalToken: INTERNAL_TOKEN,
    maxInFlightPerDevice: 100, presenceTtlSeconds: 45, maxDeadlineMs: 1_800_000,
  };
  const service = new RelayService(config, { redis: redis as any, subscriber: redis as any });
  const internals = service as any;
  const deviceId = `device-${ crypto.randomUUID() }`;
  const userId = 'user-restart';
  const socket = new FakeSocket();
  const connection: any = {
    socket, deviceId, userId, connectionId: `conn-${ crypto.randomUUID() }`, inflight: new Set(),
    activeHumanWaits: new Set(), heartbeat: setInterval(() => undefined, 60_000), heartbeatNonce: null,
    heartbeatSentAt: 0, heartbeatRtts: [], lastHeartbeatRttMs: 0,
  };
  internals.devices.set(deviceId, connection);
  const harness = { redis, service, internals, socket, connection, deviceId, userId, config };
  harnesses.push(harness);
  return harness;
}

afterEach(() => {
  for (const h of harnesses.splice(0)) {
    clearInterval(h.connection.heartbeat);
    for (const route of h.internals.localRoutes.values()) clearTimeout(route.timer);
    for (const pending of h.internals.pendingHttp.values()) { pending.deadline.dispose(); pending.stream.dispose() }
  }
});

async function until(predicate: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  throw new Error(`Timed out waiting for ${ what }`);
}

/** Issues a tool call over the internal HTTP route and waits until the relay offered it to Desktop. */
async function startCall(h: Harness): Promise<{ response: FakeResponse; requestId: string; fingerprint: string }> {
  const requestId = `req-${ crypto.randomUUID() }`;
  const ctx: RelayToolExecutionContext = {
    v: 1, iss: 'restart-spec', aud: 'sulla-tools', sub: h.userId, scopes: ['meta:read'],
    iat: 1, exp: 9_999_999_999, jti: `jti-${ requestId }`, request_id: requestId, device_id: h.deviceId,
  };
  const args = { command: 'docker restart sulla_redis' };
  const fingerprint = relayRequestFingerprint({ deviceId: h.deviceId, userId: h.userId, ctx, category: 'meta', tool: 'exec', args });
  const response = new FakeResponse();
  await h.service.handleHttp(
    fakeRequest(`/v1/devices/${ h.deviceId }/tools/meta/exec`, { ctx, args, deadlineMs: 120_000 }),
    response as any,
  );
  await until(() => h.socket.ofType('tool-call', 'offer').length === 1, 'offer to Desktop');
  expect(h.socket.ofType('tool-call', 'offer')[0].requestFingerprint).toBe(fingerprint);
  return { response, requestId, fingerprint };
}

const claimOf = (h: Harness, requestId: string, fingerprint: string) => (
  { type: 'tool-call-claim', requestId, deviceId: h.deviceId, requestFingerprint: fingerprint }
);

const resultOf = (h: Harness, requestId: string, fingerprint: string, result: unknown = { stdout: 'sulla_redis' }): RelayToolResultEnvelope => (
  { type: 'tool-result', requestId, deviceId: h.deviceId, requestFingerprint: fingerprint, resultRevision: 1, result } as RelayToolResultEnvelope
);

const FORGED_FINGERPRINT = 'f'.repeat(64);

describe('relay delivers an in-flight tool result across an ephemeral Redis restart', () => {
  it('delivers the real result, acks Desktop and restores the ledger when Redis restarted empty after execution was granted', async() => {
    const h = createHarness();
    const { response, requestId, fingerprint } = await startCall(h);
    await h.internals.claimLocal(h.connection, claimOf(h, requestId, fingerprint));
    expect(h.socket.ofType('tool-call', 'execute')).toHaveLength(1);

    h.redis.wipe(); // docker restart sulla_redis: ledger, lease and presence gone
    await h.internals.onDeviceMessage(h.connection, JSON.stringify(resultOf(h, requestId, fingerprint)));

    expect(response.writableEnded).toBe(true);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ result: { stdout: 'sulla_redis' } });
    const acks = h.socket.ofType('tool-result-ack');
    expect(acks).toHaveLength(1);
    expect(acks[0]).toMatchObject({ requestId, deviceId: h.deviceId, requestFingerprint: fingerprint, resultRevision: 1 });
    const restored = await h.internals.ledger.get(h.deviceId, requestId);
    expect(restored?.fingerprint).toBe(fingerprint);
    expect(restored?.userId).toBe(h.userId);
    expect(restored?.result?.result).toEqual({ stdout: 'sulla_redis' });
  });

  it('delivers the same-replica result immediately while Redis is still down or reconnecting', async() => {
    const h = createHarness();
    const { response, requestId, fingerprint } = await startCall(h);
    await h.internals.claimLocal(h.connection, claimOf(h, requestId, fingerprint));

    h.redis.wipe();
    h.redis.down = true;
    h.redis.status = 'reconnecting';
    await h.internals.onDeviceMessage(h.connection, JSON.stringify(resultOf(h, requestId, fingerprint)));

    expect(response.writableEnded).toBe(true);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ result: { stdout: 'sulla_redis' } });
    expect(h.socket.ofType('tool-result-ack')).toHaveLength(1);
  });

  it('delivers the result when Redis throws on the read even though status still says ready', async() => {
    const h = createHarness();
    const { response, requestId, fingerprint } = await startCall(h);
    await h.internals.claimLocal(h.connection, claimOf(h, requestId, fingerprint));

    h.redis.down = true; // connection dropped before ioredis noticed
    await h.internals.onDeviceMessage(h.connection, JSON.stringify(resultOf(h, requestId, fingerprint)));

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ result: { stdout: 'sulla_redis' } });
    expect(h.socket.ofType('tool-result-ack')).toHaveLength(1);
  });

  it('fails fast as retryable with sideEffectUnknown:false when Redis was wiped before the claim was granted', async() => {
    const h = createHarness();
    const { response, requestId, fingerprint } = await startCall(h);

    h.redis.wipe();
    await h.internals.claimLocal(h.connection, claimOf(h, requestId, fingerprint));

    expect(response.writableEnded).toBe(true);
    expect(response.statusCode).toBe(500);
    const { error } = response.json();
    expect(error).toMatchObject({ code: 'INTERNAL', retryable: true, sideEffectUnknown: false });
    expect(h.socket.ofType('tool-call', 'execute')).toHaveLength(0); // the tool never ran
    expect(h.socket.ofType('tool-call', 'cancel')).toHaveLength(1);
  });

  it('also fails fast and retryable when Redis is unreachable at the claim', async() => {
    const h = createHarness();
    const { response, requestId, fingerprint } = await startCall(h);

    h.redis.down = true;
    await h.internals.claimLocal(h.connection, claimOf(h, requestId, fingerprint));

    expect(response.statusCode).toBe(500);
    expect(response.json().error).toMatchObject({ code: 'INTERNAL', retryable: true, sideEffectUnknown: false });
    expect(h.socket.ofType('tool-call', 'execute')).toHaveLength(0);
  });

  describe('security after the ledger was wiped', () => {
    it('does not deliver a result carrying a forged fingerprint, and still delivers the genuine one afterwards', async() => {
      const h = createHarness();
      const { response, requestId, fingerprint } = await startCall(h);
      await h.internals.claimLocal(h.connection, claimOf(h, requestId, fingerprint));
      h.redis.wipe();

      await h.internals.onDeviceMessage(h.connection, JSON.stringify(resultOf(h, requestId, FORGED_FINGERPRINT, { stolen: true })));
      expect(response.writableEnded).toBe(false);
      expect(h.socket.ofType('tool-result-ack')).toHaveLength(0);
      expect(await h.internals.ledger.get(h.deviceId, requestId)).toBeNull();

      await h.internals.onDeviceMessage(h.connection, JSON.stringify(resultOf(h, requestId, fingerprint)));
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ result: { stdout: 'sulla_redis' } });
    });

    it('does not deliver a result sent by a different user for the same device and request', async() => {
      const h = createHarness();
      const { response, requestId, fingerprint } = await startCall(h);
      await h.internals.claimLocal(h.connection, claimOf(h, requestId, fingerprint));
      h.redis.wipe();

      const attackerSocket = new FakeSocket();
      const attacker = { ...h.connection, socket: attackerSocket, userId: 'user-attacker', connectionId: 'conn-attacker', inflight: new Set() };
      await h.internals.onDeviceMessage(attacker, JSON.stringify(resultOf(h, requestId, fingerprint, { stolen: true })));

      expect(response.writableEnded).toBe(false);
      expect(attackerSocket.ofType('tool-result-ack')).toHaveLength(0);
      expect(await h.internals.ledger.get(h.deviceId, requestId)).toBeNull();
    });

    it('does not deliver a result for a request this replica never routed', async() => {
      const h = createHarness();
      h.redis.wipe();
      const unknown = resultOf(h, `req-${ crypto.randomUUID() }`, FORGED_FINGERPRINT);
      await h.internals.onDeviceMessage(h.connection, JSON.stringify(unknown));
      expect(h.socket.ofType('tool-result-ack')).toHaveLength(0);
    });
  });
});

describe('InFlightResultFallback.recordResult', () => {
  const base = {
    deviceId: 'dev-1', requestId: 'req-1', userId: 'user-1', originReplicaId: 'replica-1',
    category: 'meta', tool: 'exec', fingerprint: 'a'.repeat(64), deadlineMs: 1000, createdAt: 1,
  };
  const envelope = (overrides: Partial<RelayToolResultEnvelope> = {}): RelayToolResultEnvelope => ({
    type: 'tool-result', requestId: 'req-1', deviceId: 'dev-1', requestFingerprint: base.fingerprint,
    resultRevision: 1, result: { ok: 1 }, ...overrides,
  } as RelayToolResultEnvelope);
  const tracked = () => { const f = new InFlightResultFallback(); f.track(base); return f };

  it('accepts the first result and builds the ledger record from the tracked route', () => {
    const decision = tracked().recordResult(envelope(), 'user-1');
    expect(decision).toMatchObject({ kind: 'accepted', duplicate: false });
    if (decision.kind !== 'accepted') throw new Error('unreachable');
    expect(decision.ledgerRecord).toMatchObject({ requestId: 'req-1', deviceId: 'dev-1', userId: 'user-1', fingerprint: base.fingerprint });
  });

  it('accepts an identical resend as a duplicate', () => {
    const f = tracked();
    f.recordResult(envelope(), 'user-1');
    expect(f.recordResult(envelope(), 'user-1')).toMatchObject({ kind: 'accepted', duplicate: true });
  });

  it('reports a lower revision as stale and keeps the stored result', () => {
    const f = tracked();
    f.recordResult(envelope({ resultRevision: 3, result: { success: true, result: { v: 3 } } }), 'user-1');
    const decision = f.recordResult(envelope({ resultRevision: 2, result: { success: true, result: { v: 2 } } }), 'user-1');
    expect(decision.kind).toBe('stale');
    if (decision.kind === 'stale') expect(decision.result.result).toEqual({ success: true, result: { v: 3 } });
  });

  it('rejects the same revision with a different payload as a conflict', () => {
    const f = tracked();
    f.recordResult(envelope({ result: { success: true, result: { v: 'a' } } }), 'user-1');
    expect(f.recordResult(envelope({ result: { success: true, result: { v: 'b' } } }), 'user-1')).toEqual({ kind: 'rejected', reason: 'conflict' });
  });

  it('lets a higher revision replace a provisional result, but not a final one', () => {
    const provisional = tracked();
    provisional.recordResult(envelope({ provisional: true, result: { success: true, result: { v: 'partial' } } }), 'user-1');
    expect(provisional.recordResult(envelope({ resultRevision: 2, result: { success: true, result: { v: 'final' } } }), 'user-1'))
      .toMatchObject({ kind: 'accepted', duplicate: false });

    const final = tracked();
    final.recordResult(envelope({ result: { success: true, result: { v: 'final' } } }), 'user-1');
    expect(final.recordResult(envelope({ resultRevision: 2, result: { success: true, result: { v: 'later' } } }), 'user-1'))
      .toEqual({ kind: 'rejected', reason: 'conflict' });
  });

  it('rejects unknown requests, other users, wrong fingerprints and missing fingerprints', () => {
    const f = tracked();
    expect(f.recordResult(envelope({ requestId: 'nope' }), 'user-1')).toEqual({ kind: 'rejected', reason: 'missing' });
    expect(f.recordResult(envelope(), 'user-2')).toEqual({ kind: 'rejected', reason: 'user-mismatch' });
    expect(f.recordResult(envelope({ requestFingerprint: 'b'.repeat(64) }), 'user-1')).toEqual({ kind: 'rejected', reason: 'fingerprint-mismatch' });
    expect(f.recordResult(envelope({ requestFingerprint: undefined }), 'user-1')).toEqual({ kind: 'rejected', reason: 'fingerprint-mismatch' });
  });
});
