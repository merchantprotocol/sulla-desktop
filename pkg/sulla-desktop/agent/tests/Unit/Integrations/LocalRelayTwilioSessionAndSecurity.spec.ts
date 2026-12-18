// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import '../../Support/TestHomeEnv';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => {
  const app = { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false };
  return { default: { app }, app, ipcMain: { handle: vi.fn(), on: vi.fn() }, safeStorage: {} };
});

vi.mock('@pkg/agent/services/WebSocketClientService', () => ({
  getWebSocketClientService: () => ({ connect: () => {}, onMessage: () => () => {}, send: async() => true }),
}));

import {
  LocalRelayTargetPolicy,
  RELAY_LOCAL_TOOL_SESSION_HEADER,
  RelayDesktopExecutor,
  relayRequestFingerprint,
  type RelayToolCallEnvelope,
  type RelayToolExecutionContext,
  type RelayToolResult,
} from '../../../../../../packages/relay-protocol/src/index';
import { RelayService } from '../../../../../../services/sulla-relay/src/relay';
import type { RelayConfig } from '../../../../../../services/sulla-relay/src/config';
import { RelayToolTunnel } from '../../../../runtime/relayTunnelClient';
import { RelayTwilioExecutionGuard } from '../../../../main/RelayTwilioExecutionGuard';
import { TWILIO_CONTAINER_DENIAL, TwilioToolSessionResolver } from '../../../../main/TwilioToolSessionResolver';
import { MCPServerHost } from '../../../../main/MCPServerHost';
import { ToolSessionRegistry } from '../../../../main/mcpToolSessions';
import { AgentAwarenessPolicy } from '../../../services/AgentAwarenessPolicy';
import {
  agentContainerRuntimeRegistry,
  AgentContainerRuntimeRegistry,
  type AgentContainerRuntimeBinding,
} from '../../../services/AgentContainerRuntimeRegistry';
import { ContainerSessionLeases } from '../../../services/ContainerSessionLeases';
import { deriveCapabilitySigningKey, verifyCapabilityToken } from '@pkg/runtime/capabilityToken';
import type { BaseThreadState } from '../../../nodes/Graph';
import type { ToolExecutionContext } from '../../../tools/executionContext';

const SYNTHETIC_SUBJECT = '01234567-89ab-4000-a000-0123456789ab';
const SYNTHETIC_DEVICE = 'device-local-twilio-1';
const SYNTHETIC_TOKEN = 'synthetic-local-relay-token';
const SYNTHETIC_SESSION_SECRET = 'local-twilio-session-proof-secret-999';

function makeContext(overrides: Partial<RelayToolExecutionContext> = {}): RelayToolExecutionContext {
  const now = Math.floor(Date.now() / 1_000);
  return {
    v:          1,
    iss:        'sulla-desktop',
    aud:        'sulla-tools',
    sub:        SYNTHETIC_SUBJECT,
    org_id:     'org-synthetic',
    agent_id:   'agent-synthetic',
    pod_id:     'sulla-agent-local-1',
    job_id:     'job-synthetic-1',
    thread_id:  'thread-synthetic-1',
    task_index: 0,
    device_id:  SYNTHETIC_DEVICE,
    scopes:     ['twilio/*'],
    iat:        now,
    exp:        now + 600,
    jti:        'jti-cap-1',
    request_id: 'req-local-twilio-1',
    ...overrides,
  };
}

/** Deterministic in-memory Redis implementing the RelayService Lua scripts and pub/sub without a live daemon. */
class InMemoryRelayRedis {
  readonly values = new Map<string, { value: string; expiresAt: number }>();
  readonly published: Array<{ channel: string; payload: string }> = [];
  private nowFn: () => number;

  constructor(nowFn: () => number = Date.now) {
    this.nowFn = nowFn;
  }

  private liveEntry(key: string) {
    const entry = this.values.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.nowFn()) {
      this.values.delete(key);
      return undefined;
    }
    return entry;
  }

  async get(key: string): Promise<string | null> {
    return this.liveEntry(key)?.value ?? null;
  }

  async set(key: string, value: string, mode?: string, ttl?: number): Promise<'OK'> {
    const ms = mode === 'EX' ? Number(ttl) * 1_000 : mode === 'PX' ? Number(ttl) : 3_600_000;
    this.values.set(key, { value, expiresAt: this.nowFn() + ms });
    return 'OK';
  }

  async del(key: string): Promise<number> {
    return this.values.delete(key) ? 1 : 0;
  }

  async pttl(key: string): Promise<number> {
    const entry = this.liveEntry(key);
    return entry ? Math.max(0, entry.expiresAt - this.nowFn()) : -2;
  }

  async publish(channel: string, payload: string): Promise<number> {
    this.published.push({ channel, payload });
    return 1;
  }

  async quit(): Promise<'OK'> { return 'OK' }
  disconnect(): void {}
  on(): this { return this }

  async eval(script: string, numberOfKeys: number, ...args: string[]): Promise<unknown> {
    const keys = args.slice(0, numberOfKeys);
    const argv = args.slice(numberOfKeys);

    if (script.includes('return {0, current}')) {
      // CREATE_SCRIPT
      const existing = this.liveEntry(keys[0]);
      if (existing) return [0, existing.value];
      this.values.set(keys[0], { value: argv[0], expiresAt: this.nowFn() + Number(argv[1]) });
      this.values.set(keys[1], { value: '1', expiresAt: this.nowFn() + Number(argv[2]) });
      return [1, argv[0]];
    }

    if (script.includes('record.executionGranted = true')) {
      // GRANT_EXECUTION_SCRIPT
      const entry = this.liveEntry(keys[0]);
      if (!entry) return [-1, 0];
      const record = JSON.parse(entry.value);
      if (record.fingerprint !== argv[0]) return [-2, 0];
      if (record.executionGranted) return [0, 0];
      const remaining = await this.pttl(keys[1]);
      if (remaining <= Number(argv[1])) return [-3, remaining];
      const budget = remaining - Number(argv[1]);
      record.executionGranted = true;
      record.grantedBudgetMs = budget;
      this.values.set(keys[0], { value: JSON.stringify(record), expiresAt: this.nowFn() + Math.floor(remaining + Number(argv[2])) });
      return [1, budget];
    }

    if (script.includes('record.resultHash = ARGV[3]')) {
      // STORE_RESULT_SCRIPT
      const entry = this.liveEntry(keys[0]);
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
      this.values.set(keys[0], { value: JSON.stringify(record), expiresAt: this.nowFn() + Math.max(leaseKeep, currentKeep) });
      return 2;
    }

    if (script.includes('EXTEND') || script.includes('PEXPIRE')) {
      // EXTEND_HUMAN_WAIT_SCRIPT
      const entry = this.liveEntry(keys[0]);
      if (!entry) return 0;
      const record = JSON.parse(entry.value);
      if (record.fingerprint !== argv[0] || record.executionGranted !== true || record.result) return 0;
      const requestedTtl = Math.floor(Number(argv[1]) || 0);
      const nowMs = Math.floor(Number(argv[2]) || 0);
      const maxTotalTtlMs = Math.floor(Number(argv[3]) || 0);
      const createdAt = Number(record.createdAt);
      if (requestedTtl <= 0 || maxTotalTtlMs <= 0 || !Number.isFinite(createdAt)) return 0;
      const maxRemaining = Math.floor((createdAt + maxTotalTtlMs) - nowMs);
      if (maxRemaining <= 0) return 0;
      const targetTtl = Math.min(requestedTtl, maxRemaining);
      const currentTtl = await this.pttl(keys[0]);
      if (currentTtl < targetTtl) {
        entry.expiresAt = this.nowFn() + targetTtl;
      }
      return 1;
    }

    throw new Error(`Unexpected Redis eval script: ${ script.slice(0, 60) }`);
  }

  dumpAllValues(): string {
    return JSON.stringify([...this.values.entries()]);
  }
}

class FakeRelaySocket {
  readyState = 1;
  readonly sent: any[] = [];
  private readonly listeners = new Map<string, Array<(...args: any[]) => void>>();

  on(event: string, listener: (...args: any[]) => void): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }

  emit(event: string, ...args: any[]): void {
    for (const listener of this.listeners.get(event) ?? []) listener(...args);
  }

  send(raw: string): void {
    this.sent.push(JSON.parse(raw));
  }

  close(): void {
    this.readyState = 3;
    this.emit('close');
  }
}

class FakeHttpResponse extends EventEmitter {
  headersSent = false;
  writableEnded = false;
  destroyed = false;
  writable = true;
  statusCode = 0;
  readonly headers: Record<string, string> = {};
  readonly chunks: string[] = [];
  private resolveEnded!: () => void;
  readonly ended = new Promise<void>(resolve => { this.resolveEnded = resolve });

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
    this.resolveEnded();
    return this;
  }

  get bodyText(): string {
    return this.chunks.join('');
  }
}

function makeFakeHttpRequest(urlPath: string, headers: Record<string, string>, bodyObj: unknown) {
  const raw = JSON.stringify(bodyObj);
  const req = Readable.from([Buffer.from(raw, 'utf8')]) as unknown as Record<string, unknown>;
  req.method = 'POST';
  req.url = urlPath;
  req.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return req as any;
}

function createInMemoryRelay(overrides: Partial<RelayConfig> = {}) {
  const redis = new InMemoryRelayRedis();
  const cfg: RelayConfig = {
    port:                            0,
    replicaId:                       'local-replica-1',
    redisUrl:                        'redis://127.0.0.1:1',
    deviceTokenSecret:               'test-device-secret',
    internalToken:                   SYNTHETIC_TOKEN,
    maxInFlightPerDevice:            10,
    presenceTtlSeconds:              45,
    maxDeadlineMs:                   1_800_000,
    allowLocalToolSessionForwarding: true,
    ...overrides,
  };
  const relay = new RelayService(cfg);
  const internals = relay as any;
  internals.redis = redis;
  internals.subscriber = redis;
  internals.ledger.redis = redis;
  return { relay, internals, redis, cfg };
}

function attachFakeDevice(
  internals: any,
  redis: InMemoryRelayRedis,
  replicaId: string,
  deviceId = SYNTHETIC_DEVICE,
  userId = SYNTHETIC_SUBJECT,
) {
  const socket = new FakeRelaySocket();
  const connection = {
    socket,
    deviceId,
    userId,
    connectionId:       'conn-local-1',
    inflight:           new Set<string>(),
    activeHumanWaits:   new Set<string>(),
    heartbeat:          setInterval(() => undefined, 60_000),
    heartbeatNonce:     null,
    heartbeatSentAt:    0,
    heartbeatRtts:      [],
    lastHeartbeatRttMs: 0,
  };
  connection.heartbeat.unref();
  internals.devices.set(deviceId, connection);
  void redis.set(`sulla:relay:device:${ deviceId }`, JSON.stringify({ replicaId, userId, connectionId: connection.connectionId }), 'EX', 45);
  return { socket, connection };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('US-2 · LocalRelayTargetPolicy & RelayDesktopExecutor local Twilio session boundary', () => {
  // Story: RelayDesktopExecutor forwards X-Sulla-Tool-Session strictly for Twilio over local http: relay URLs with redirect: error, never for Clerk, remote/https/credentialed URLs, or disabled forwarding, and never leaks the token into body or fingerprint
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (AC #2, #9 & Break-it Charter)
  // Catches: forwarding local tool session headers to cloud/https/credentialed relays, forwarding Clerk sessions over relay, following redirects with session headers, or leaking session proofs into JSON body or request fingerprint
  it('forwards X-Sulla-Tool-Session ONLY for local http: Twilio calls when enabled and blocks all disallowed targets/categories/tokens', async() => {
    const policy = new LocalRelayTargetPolicy();
    expect(policy.isLocalRelayUrl('http://sulla_relay:8790')).toBe(true);
    expect(policy.isLocalRelayUrl('http://127.0.0.1:30126')).toBe(true);
    expect(policy.isLocalRelayUrl('http://localhost:8790')).toBe(true);
    expect(policy.isLocalRelayUrl('http://[::1]:8790')).toBe(true);
    expect(policy.isLocalRelayUrl('https://sulla_relay:8790')).toBe(false);
    expect(policy.isLocalRelayUrl('https://127.0.0.1:30126')).toBe(false);
    expect(policy.isLocalRelayUrl('http://user:pass@127.0.0.1:30126')).toBe(false);
    expect(policy.isLocalRelayUrl('http://user@sulla_relay:8790')).toBe(false);
    expect(policy.isLocalRelayUrl('http://relay.example.com:8790')).toBe(false);
    expect(policy.isLocalToolSessionCategory('twilio')).toBe(true);
    expect(policy.isLocalToolSessionCategory('clerk')).toBe(false);
    expect(policy.normalizeToolSession('valid-token-1')).toBe('valid-token-1');
    expect(policy.normalizeToolSession(' padded ')).toBeUndefined();
    expect(policy.normalizeToolSession('has\nnewline')).toBeUndefined();
    expect(policy.normalizeToolSession('a'.repeat(513))).toBeUndefined();

    const captured: Array<{ url: string; init?: RequestInit }> = [];
    const mockFetch: typeof fetch = async(url, init) => {
      captured.push({ url: String(url), init });
      return new Response(JSON.stringify({ result: { success: true, result: { ok: true } } }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    };

    const ctx = makeContext();
    // 1. Allowed: local http: relay + allowLocalToolSessionForwarding: true + category 'twilio'.
    const allowedExec = new RelayDesktopExecutor({
      relayUrl:                        'http://sulla_relay:8790',
      serviceToken:                    SYNTHETIC_TOKEN,
      allowLocalToolSessionForwarding: true,
      fetchImpl:                       mockFetch,
    });
    const ok = await allowedExec.execute(ctx, 'twilio', 'list_numbers', { accountId: 'alpha' }, {
      deadlineMs:        10_000,
      twilioToolSession: SYNTHETIC_SESSION_SECRET,
      clerkToolSession:  'clerk-secret-must-never-leak',
    });
    expect(ok).toEqual({ success: true, result: { ok: true } });
    expect((captured[0].init?.headers as Record<string, string>)[RELAY_LOCAL_TOOL_SESSION_HEADER]).toBe(SYNTHETIC_SESSION_SECRET);
    expect(captured[0].init?.redirect).toBe('error');
    expect(String(captured[0].init?.body)).not.toContain(SYNTHETIC_SESSION_SECRET);
    expect(String(captured[0].init?.body)).not.toContain('clerk-secret-must-never-leak');

    // Fingerprint is completely independent of any transient localToolSession.
    const fp1 = relayRequestFingerprint({ deviceId: SYNTHETIC_DEVICE, userId: SYNTHETIC_SUBJECT, ctx, category: 'twilio', tool: 'list_numbers', args: { accountId: 'alpha' } });
    const fp2 = relayRequestFingerprint({ deviceId: SYNTHETIC_DEVICE, userId: SYNTHETIC_SUBJECT, ctx: { ...ctx }, category: 'twilio', tool: 'list_numbers', args: { accountId: 'alpha' } });
    expect(fp1).toBe(fp2);

    // 2. Clerk category MUST NEVER carry X-Sulla-Tool-Session even with allowLocalToolSessionForwarding: true.
    await allowedExec.execute(ctx, 'clerk', 'raw_request', { method: 'GET' }, {
      deadlineMs:        10_000,
      twilioToolSession: SYNTHETIC_SESSION_SECRET,
      clerkToolSession:  'clerk-secret-must-never-leak',
    });
    expect((captured[1].init?.headers as Record<string, string>)[RELAY_LOCAL_TOOL_SESSION_HEADER]).toBeUndefined();

    // 3. Disallowed URLs & flag combinations NEVER attach X-Sulla-Tool-Session.
    const disallowedCases = [
      { label: 'forwarding disabled', relayUrl: 'http://sulla_relay:8790', allow: false, session: SYNTHETIC_SESSION_SECRET },
      { label: 'remote host', relayUrl: 'http://relay.sullacloud.test:8790', allow: true, session: SYNTHETIC_SESSION_SECRET },
      { label: 'https local', relayUrl: 'https://127.0.0.1:30126', allow: true, session: SYNTHETIC_SESSION_SECRET },
      { label: 'embedded creds', relayUrl: 'http://user:pass@127.0.0.1:30126', allow: true, session: SYNTHETIC_SESSION_SECRET },
      { label: 'whitespace token', relayUrl: 'http://127.0.0.1:30126', allow: true, session: ' bad token ' },
      { label: 'control-char token', relayUrl: 'http://127.0.0.1:30126', allow: true, session: 'bad\rtoken' },
    ];
    for (const c of disallowedCases) {
      const idxBefore = captured.length;
      const exec = new RelayDesktopExecutor({
        relayUrl:                        c.relayUrl,
        serviceToken:                    SYNTHETIC_TOKEN,
        allowLocalToolSessionForwarding: c.allow,
        fetchImpl:                       mockFetch,
      });
      await exec.execute(ctx, 'twilio', 'list_numbers', {}, { deadlineMs: 10_000, twilioToolSession: c.session });
      const headers = captured[idxBefore].init?.headers as Record<string, string>;
      expect(headers[RELAY_LOCAL_TOOL_SESSION_HEADER], c.label).toBeUndefined();
      expect(captured[idxBefore].init?.redirect, c.label).toBe('error');
    }

    // 4. retrieveResult never sends X-Sulla-Tool-Session and enforces redirect: 'error'.
    const retrieveIdx = captured.length;
    await allowedExec.retrieveResult(ctx, 'twilio', 'list_numbers', { accountId: 'alpha' });
    expect((captured[retrieveIdx].init?.headers as Record<string, string>)[RELAY_LOCAL_TOOL_SESSION_HEADER]).toBeUndefined();
    expect(captured[retrieveIdx].init?.redirect).toBe('error');
  });
});

describe('US-1 & US-2 · RelayService transient localToolSession pass-through and cleanup', () => {
  // Story: sulla-relay passes X-Sulla-Tool-Session transiently on the single same-replica Twilio execute frame without persisting or publishing it, refuses disabled/non-Twilio/cross-replica forwarding, and cleans it on every error, cancel, disconnect, or stop path
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (AC #2, #5, #9 & Break-it Charter)
  // Catches: leaking local tool session into Redis ledger, pub/sub bus, offer/cancel/result frames, forwarding across replicas or for Clerk, or retaining leaked tokens after error/cancel/disconnect/stop
  it('attaches transient localToolSession only on same-replica Twilio execute frames, never persists/publishes it, and cleans on all exit paths', async() => {
    // 1. Happy same-replica Twilio path: offer has NO token, Redis has NO token, execute pops token once.
    const { relay, internals, redis } = createInMemoryRelay({ allowLocalToolSessionForwarding: true });
    const { socket, connection } = attachFakeDevice(internals, redis, 'local-replica-1');
    const ctx = makeContext({ request_id: 'req-relay-transient-1' });
    const res = new FakeHttpResponse();
    await relay.handleHttp(
      makeFakeHttpRequest(
        `/v1/devices/${ SYNTHETIC_DEVICE }/tools/twilio/list_numbers`,
        { Authorization: `Bearer ${ SYNTHETIC_TOKEN }`, [RELAY_LOCAL_TOOL_SESSION_HEADER]: SYNTHETIC_SESSION_SECRET },
        { ctx, args: { accountId: 'alpha' }, deadlineMs: 10_000, operationTypes: ['read'] },
      ),
      res as any,
    );
    await vi.waitFor(() => expect(socket.sent.some(m => m.action === 'offer')).toBe(true));

    const offer = socket.sent.find(m => m.action === 'offer') as RelayToolCallEnvelope;
    expect(offer.localToolSession).toBeUndefined();
    expect(JSON.stringify(offer)).not.toContain(SYNTHETIC_SESSION_SECRET);
    expect(redis.dumpAllValues()).not.toContain(SYNTHETIC_SESSION_SECRET);
    expect(internals.localToolSessions.size).toBe(1);

    // Claim pops the session token onto the single ephemeral execute frame and deletes it from memory.
    await internals.claimLocal(connection, {
      type:               'tool-call-claim',
      requestId:          ctx.request_id,
      deviceId:           SYNTHETIC_DEVICE,
      requestFingerprint: offer.requestFingerprint,
    });
    const execFrame = socket.sent.find(m => m.action === 'execute') as RelayToolCallEnvelope;
    expect(execFrame.localToolSession).toBe(SYNTHETIC_SESSION_SECRET);
    expect(internals.localToolSessions.size).toBe(0);
    expect(redis.dumpAllValues()).not.toContain(SYNTHETIC_SESSION_SECRET);
    await relay.stop();

    // 2. Forwarding disabled (default false) -> NEVER accepted or attached.
    const disabled = createInMemoryRelay({ allowLocalToolSessionForwarding: false });
    const disabledDev = attachFakeDevice(disabled.internals, disabled.redis, 'local-replica-1');
    const disabledCtx = makeContext({ request_id: 'req-disabled-1' });
    await disabled.relay.handleHttp(
      makeFakeHttpRequest(
        `/v1/devices/${ SYNTHETIC_DEVICE }/tools/twilio/list_numbers`,
        { Authorization: `Bearer ${ SYNTHETIC_TOKEN }`, [RELAY_LOCAL_TOOL_SESSION_HEADER]: SYNTHETIC_SESSION_SECRET },
        { ctx: disabledCtx, args: {}, deadlineMs: 10_000 },
      ),
      new FakeHttpResponse() as any,
    );
    await vi.waitFor(() => expect(disabledDev.socket.sent.some(m => m.action === 'offer')).toBe(true));
    expect(disabled.internals.localToolSessions.size).toBe(0);
    const disabledOffer = disabledDev.socket.sent[0];
    await disabled.internals.claimLocal(disabledDev.connection, {
      type: 'tool-call-claim', requestId: disabledCtx.request_id, deviceId: SYNTHETIC_DEVICE, requestFingerprint: disabledOffer.requestFingerprint,
    });
    expect(disabledDev.socket.sent.find(m => m.action === 'execute')?.localToolSession).toBeUndefined();
    await disabled.relay.stop();

    // 3. Non-Twilio category (clerk) -> NEVER accepted or attached.
    const nonTwilio = createInMemoryRelay({ allowLocalToolSessionForwarding: true });
    const nonTwilioDev = attachFakeDevice(nonTwilio.internals, nonTwilio.redis, 'local-replica-1');
    const clerkCtx = makeContext({ request_id: 'req-clerk-1', scopes: ['clerk/*'] });
    await nonTwilio.relay.handleHttp(
      makeFakeHttpRequest(
        `/v1/devices/${ SYNTHETIC_DEVICE }/tools/clerk/raw_request`,
        { Authorization: `Bearer ${ SYNTHETIC_TOKEN }`, [RELAY_LOCAL_TOOL_SESSION_HEADER]: SYNTHETIC_SESSION_SECRET },
        { ctx: clerkCtx, args: {}, deadlineMs: 10_000 },
      ),
      new FakeHttpResponse() as any,
    );
    await vi.waitFor(() => expect(nonTwilioDev.socket.sent.some(m => m.action === 'offer')).toBe(true));
    expect(nonTwilio.internals.localToolSessions.size).toBe(0);
    await nonTwilio.relay.stop();

    // 4. Cross-replica presence -> NEVER stored or published on Redis pub/sub bus.
    const cross = createInMemoryRelay({ replicaId: 'replica-origin', allowLocalToolSessionForwarding: true });
    await cross.redis.set(
      `sulla:relay:device:${ SYNTHETIC_DEVICE }`,
      JSON.stringify({ replicaId: 'replica-other', userId: SYNTHETIC_SUBJECT, connectionId: 'conn-other' }),
      'EX',
      45,
    );
    await cross.relay.handleHttp(
      makeFakeHttpRequest(
        `/v1/devices/${ SYNTHETIC_DEVICE }/tools/twilio/list_numbers`,
        { Authorization: `Bearer ${ SYNTHETIC_TOKEN }`, [RELAY_LOCAL_TOOL_SESSION_HEADER]: SYNTHETIC_SESSION_SECRET },
        { ctx: makeContext({ request_id: 'req-cross-replica-1' }), args: {}, deadlineMs: 10_000 },
      ),
      new FakeHttpResponse() as any,
    );
    expect(cross.internals.localToolSessions.size).toBe(0);
    expect(cross.redis.published).toHaveLength(1);
    expect(cross.redis.published[0].payload).not.toContain(SYNTHETIC_SESSION_SECRET);
    await cross.relay.stop();

    // 5. Cleanup on caller cancel (HTTP close), device disconnect, and relay.stop().
    for (const exitPath of ['cancel', 'disconnect', 'stop'] as const) {
      const env = createInMemoryRelay({ allowLocalToolSessionForwarding: true });
      const dev = attachFakeDevice(env.internals, env.redis, 'local-replica-1');
      const exitCtx = makeContext({ request_id: `req-cleanup-${ exitPath }` });
      const httpRes = new FakeHttpResponse();
      await env.relay.handleHttp(
        makeFakeHttpRequest(
          `/v1/devices/${ SYNTHETIC_DEVICE }/tools/twilio/list_numbers`,
          { Authorization: `Bearer ${ SYNTHETIC_TOKEN }`, [RELAY_LOCAL_TOOL_SESSION_HEADER]: SYNTHETIC_SESSION_SECRET },
          { ctx: exitCtx, args: {}, deadlineMs: 10_000 },
        ),
        httpRes as any,
      );
      await vi.waitFor(() => expect(dev.socket.sent.some(m => m.action === 'offer')).toBe(true));
      expect(env.internals.localToolSessions.size).toBe(1);

      if (exitPath === 'cancel') {
        httpRes.emit('close');
        await vi.waitFor(() => expect(env.internals.localToolSessions.size).toBe(0));
        const cancelFrame = dev.socket.sent.find(m => m.action === 'cancel');
        expect(cancelFrame).toBeDefined();
        expect(JSON.stringify(cancelFrame)).not.toContain(SYNTHETIC_SESSION_SECRET);
      } else if (exitPath === 'disconnect') {
        await env.internals.removeDevice(dev.connection);
        expect(env.internals.localToolSessions.size).toBe(0);
      } else {
        await env.relay.stop();
        expect(env.internals.localToolSessions.size).toBe(0);
      }
      if (exitPath !== 'stop') await env.relay.stop();
    }
  });

  // Story: sulla-relay purges transient localToolSessions on timeoutRequest/timeoutHumanWait (MF-1) and refuses to emit execute or leak inflight/session state when a local route is cancelled mid-claim during grantExecution (MF-2)
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (AC #2, #9 & Chunk F Review MF-1/MF-2)
  // Catches: retaining transient Twilio session tokens in memory after timeoutRequest/timeoutHumanWait, or emitting execute / leaking connection.inflight after a route is cancelled during async grantExecution
  it('clears localToolSessions on timeoutRequest/timeoutHumanWait (MF-1) and aborts claimLocal without execute or inflight leak when route is cancelled mid-grant (MF-2)', async() => {
    // 1. MF-1: timeoutRequest clears localToolSessions before claim.
    {
      const { relay, internals, redis } = createInMemoryRelay({ allowLocalToolSessionForwarding: true });
      const { socket } = attachFakeDevice(internals, redis, 'local-replica-1');
      const ctx = makeContext({ request_id: 'req-mf1-timeout' });
      const res = new FakeHttpResponse();
      await relay.handleHttp(
        makeFakeHttpRequest(
          `/v1/devices/${ SYNTHETIC_DEVICE }/tools/twilio/list_numbers`,
          { Authorization: `Bearer ${ SYNTHETIC_TOKEN }`, [RELAY_LOCAL_TOOL_SESSION_HEADER]: SYNTHETIC_SESSION_SECRET },
          { ctx, args: {}, deadlineMs: 10_000 },
        ),
        res as any,
      );
      await vi.waitFor(() => expect(socket.sent.some(m => m.action === 'offer')).toBe(true));
      const key = `${ SYNTHETIC_DEVICE }\0${ ctx.request_id }`;
      expect(internals.localToolSessions.has(key)).toBe(true);

      await internals.timeoutRequest(key);
      expect(internals.localToolSessions.has(key)).toBe(false);
      expect(res.statusCode).toBe(504);
      expect(JSON.parse(res.chunks.join('').trim())).toMatchObject({ error: { code: 'DEADLINE_EXCEEDED' } });
      await relay.stop();
    }

    // 2. MF-1: timeoutHumanWait also clears localToolSessions if present.
    {
      const { relay, internals, redis } = createInMemoryRelay({ allowLocalToolSessionForwarding: true });
      const { socket } = attachFakeDevice(internals, redis, 'local-replica-1');
      const ctx = makeContext({ request_id: 'req-mf1-hw-timeout' });
      const res = new FakeHttpResponse();
      await relay.handleHttp(
        makeFakeHttpRequest(
          `/v1/devices/${ SYNTHETIC_DEVICE }/tools/twilio/list_numbers`,
          { Authorization: `Bearer ${ SYNTHETIC_TOKEN }`, [RELAY_LOCAL_TOOL_SESSION_HEADER]: SYNTHETIC_SESSION_SECRET },
          { ctx, args: {}, deadlineMs: 10_000 },
        ),
        res as any,
      );
      await vi.waitFor(() => expect(socket.sent.some(m => m.action === 'offer')).toBe(true));
      const key = `${ SYNTHETIC_DEVICE }\0${ ctx.request_id }`;
      expect(internals.localToolSessions.has(key)).toBe(true);

      await internals.timeoutHumanWait(key, 'idle');
      expect(internals.localToolSessions.has(key)).toBe(false);
      expect(JSON.parse(res.chunks.join('').trim())).toMatchObject({ error: { code: 'DEADLINE_EXCEEDED' } });
      await relay.stop();
    }

    // 3. MF-2: route cancelled while claimLocal awaits ledger.grantExecution emits NO execute and leaks NO inflight or localToolSessions (including across a reconnected connection).
    {
      const { relay, internals, redis } = createInMemoryRelay({ allowLocalToolSessionForwarding: true });
      const { socket, connection } = attachFakeDevice(internals, redis, 'local-replica-1');
      const ctx = makeContext({ request_id: 'req-mf2-claim-race' });
      const res = new FakeHttpResponse();
      await relay.handleHttp(
        makeFakeHttpRequest(
          `/v1/devices/${ SYNTHETIC_DEVICE }/tools/twilio/list_numbers`,
          { Authorization: `Bearer ${ SYNTHETIC_TOKEN }`, [RELAY_LOCAL_TOOL_SESSION_HEADER]: SYNTHETIC_SESSION_SECRET },
          { ctx, args: {}, deadlineMs: 10_000 },
        ),
        res as any,
      );
      await vi.waitFor(() => expect(socket.sent.some(m => m.action === 'offer')).toBe(true));
      const offer = socket.sent.find(m => m.action === 'offer') as RelayToolCallEnvelope;
      const key = `${ SYNTHETIC_DEVICE }\0${ ctx.request_id }`;
      expect(internals.localToolSessions.has(key)).toBe(true);

      let releaseGrant!: () => void;
      const grantGate = new Promise<void>(resolve => { releaseGrant = resolve });
      const realGrant = internals.ledger.grantExecution.bind(internals.ledger);
      internals.ledger.grantExecution = async(...args: unknown[]) => {
        const result = await realGrant(...args);
        await grantGate;
        return result;
      };

      // Simulate a second connection claiming while the route is cancelled during grantExecution.
      const socket2 = new FakeRelaySocket();
      const connection2 = {
        ...connection,
        socket:           socket2,
        connectionId:     'conn-reconnect-mf2',
        inflight:         new Set<string>(),
        activeHumanWaits: new Set<string>(),
      };

      const claimPromise = internals.claimLocal(connection2, {
        type:               'tool-call-claim',
        requestId:          ctx.request_id,
        deviceId:           SYNTHETIC_DEVICE,
        requestFingerprint: offer.requestFingerprint,
      });

      // Cancel the route while claimLocal is suspended on await ledger.grantExecution.
      res.emit('close');
      await vi.waitFor(() => expect(internals.localRoutes.has(key)).toBe(false));

      releaseGrant();
      await claimPromise;

      expect(socket.sent.filter(m => m.action === 'execute')).toHaveLength(0);
      expect(socket2.sent.filter(m => m.action === 'execute')).toHaveLength(0);
      expect(connection.inflight.has(key)).toBe(false);
      expect(connection2.inflight.has(key)).toBe(false);
      expect(internals.localToolSessions.has(key)).toBe(false);
      await relay.stop();
    }
  });
});

describe('US-1 & US-2 · End-to-end local container Twilio call over local relay + fail-closed fencing', () => {
  // Story: Local Desktop container calls to sulla twilio/* traverse RelayDesktopExecutor -> sulla-relay -> RelayToolTunnel -> RelayTwilioExecutionGuard -> TwilioToolSessionResolver and succeed with zero token leakage while rejecting forged/expired/cross-container/installation-token/generation-mismatched/scope-missing sessions with 403 and preserving 429 Retry-After
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (AC #2, #5, #9 & Jonathon Live Bug Repro 2026-12-17 10:43 PM PT)
  // Catches: local container Twilio calls failing with twilio_container_isolation_unavailable over local relay, leaking X-Sulla-Tool-Session into wire envelopes/outbox/Redis/ctx, or admitting invalid/forged sessions
  it('succeeds end-to-end with verified local session, zero token leakage, 403 fail-closed fencing, and 429 Retry-After parity', async() => {
    const toolName = 'twilio_list_numbers';
    const binding: AgentContainerRuntimeBinding = {
      podId:         'sulla-agent-e2e-twilio',
      subject:       SYNTHETIC_SUBJECT,
      orgId:         'org-synthetic',
      agentId:       'agent-synthetic',
      jobId:         'job-e2e-1',
      taskIndex:     2,
      threadId:      'thread-e2e-1',
      deviceId:      SYNTHETIC_DEVICE,
      workspacePath: '/fixture',
    };
    const host = new MCPServerHost();
    host['port'] = 1;
    const runtimeRegistry = new AgentContainerRuntimeRegistry();
    const unregister = runtimeRegistry.register(binding);
    const state = {
      metadata: {
        agentId:          binding.agentId,
        threadId:         binding.threadId,
        jobId:            binding.jobId,
        wsChannel:        'sulla-desktop',
        allowedToolNames: [toolName],
      },
    } as unknown as BaseThreadState;
    const session = host.registerSession(state, 120_000, binding);
    const signingKey = deriveCapabilitySigningKey('e2e-local-relay-twilio-signing-key');
    const leases = new ContainerSessionLeases(binding, host, [toolName], 'e2e-lifecycle', signingKey, 120_000, {
      replace: async() => {},
      remove:  async() => {},
    }, '2');
    const claims = await verifyCapabilityToken(leases.issue(session.id), signingKey, { category: 'twilio', tool: toolName });

    const issueLocalBrokerContext = vi.fn(async(input: {
      agentId:         string;
      podId:           string;
      jobId?:          string;
      orgId?:          string;
      credentialScope: NonNullable<ToolExecutionContext['credential_scope']>;
      threadId:        string;
    }): Promise<ToolExecutionContext> => ({
      v:                1,
      iss:              'sulla-desktop',
      aud:              'sulla-tools',
      sub:              binding.subject,
      org_id:           binding.orgId,
      agent_id:         input.agentId,
      pod_id:           input.podId,
      job_id:           input.jobId,
      thread_id:        input.threadId,
      credential_scope: input.credentialScope,
      scopes:           [],
      iat:              Math.floor(Date.now() / 1_000),
      exp:              Math.floor(Date.now() / 1_000) + 300,
      jti:              'broker-e2e-jti',
      request_id:       'broker-e2e-req',
    }));

    const resolver = new TwilioToolSessionResolver(
      host,
      { issueLocalBrokerContext },
      () => 'installation-secret-token',
      new AgentAwarenessPolicy(),
      Date.now,
      runtimeRegistry,
    );
    const guard = new RelayTwilioExecutionGuard({ createResolver: async() => resolver });

    const { relay, internals, redis } = createInMemoryRelay({ allowLocalToolSessionForwarding: true });
    let nextWorkerOutcome: RelayToolResult | null = null;
    const observedExecuteContexts: Array<{ ctxKeys: string[]; hasLocalSession: boolean }> = [];

    // Wire RelayService <-> RelayToolTunnel over in-memory paired sockets.
    let tunnelSocket!: FakeRelaySocket;
    let relayConnection: any;
    const tunnel = new RelayToolTunnel({
      relayUrl:      'http://127.0.0.1:30126',
      deviceToken:   'synthetic-device-token',
      deviceId:      async() => SYNTHETIC_DEVICE,
      currentUserId: async() => SYNTHETIC_SUBJECT,
      createSocket:  () => {
        tunnelSocket = new FakeRelaySocket();
        const origSend = tunnelSocket.send.bind(tunnelSocket);
        tunnelSocket.send = (raw: string) => {
          origSend(raw);
          void internals.onDeviceMessage(relayConnection, raw);
        };
        return tunnelSocket as any;
      },
      execute: async(ctx, _category, _tool, args, signal, context): Promise<RelayToolResult> => {
        observedExecuteContexts.push({ ctxKeys: Object.keys(ctx), hasLocalSession: Boolean(context?.localToolSession) });
        const worker = {
          boundCaller:      undefined as any,
          bindTwilioCaller: vi.fn(function(this: any, caller: unknown) { this.boundCaller = caller }),
        };
        try {
          const bound = await guard.bindForwarded(worker, toolName, { ...ctx, on_server: false }, signal, context?.localToolSession);
          try {
            if (nextWorkerOutcome) {
              const out = nextWorkerOutcome;
              nextWorkerOutcome = null;
              return out;
            }
            return {
              success: true,
              result:  {
                numbers:   ['+15551110001'],
                boundPod:  worker.boundCaller.execution.pod_id,
                channel:   worker.boundCaller.channel,
                args,
                matchedState: bound.state === state,
              },
            };
          } finally {
            bound.cleanup();
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const code = message.startsWith(`${ TWILIO_CONTAINER_DENIAL }:`) ? TWILIO_CONTAINER_DENIAL : 'twilio_authorization_failed';
          return { success: false, error: { code, message, details: { httpStatus: 403 } } };
        }
      },
    });

    const relayDev = attachFakeDevice(internals, redis, 'local-replica-1');
    relayConnection = relayDev.connection;
    const origRelaySend = relayDev.socket.send.bind(relayDev.socket);
    relayDev.socket.send = (raw: string) => {
      origRelaySend(raw);
      void tunnel.handleMessage(raw);
    };

    tunnel.start();
    await vi.waitFor(() => expect(tunnelSocket).toBeDefined());
    tunnelSocket.readyState = 1;
    tunnelSocket.emit('open');

    const executor = new RelayDesktopExecutor({
      relayUrl:                        'http://127.0.0.1:30126',
      serviceToken:                    SYNTHETIC_TOKEN,
      allowLocalToolSessionForwarding: true,
      fetchImpl:                       async(url, init) => {
        const parsed = new URL(String(url));
        const res = new FakeHttpResponse();
        const headers = Object.fromEntries(new Headers(init?.headers));
        void relay.handleHttp(makeFakeHttpRequest(parsed.pathname, headers, JSON.parse(String(init?.body))), res as any);
        await res.ended;
        return new Response(res.bodyText, { status: res.statusCode, headers: res.headers });
      },
    });

    try {
      // 1. Happy path: verified local container session succeeds end-to-end with zero token leakage.
      const okCtx: RelayToolExecutionContext = { ...claims, request_id: 'req-e2e-ok-1' };
      const okResult = await executor.execute(okCtx, 'twilio', 'list_numbers', { accountId: 'alpha' }, {
        deadlineMs:        10_000,
        twilioToolSession: session.id,
      });
      expect(okResult).toEqual({
        success: true,
        result:  {
          numbers:      ['+15551110001'],
          boundPod:     binding.podId,
          channel:      'sulla-desktop',
          args:         { accountId: 'alpha' },
          matchedState: true,
        },
      });
      expect(observedExecuteContexts[0].hasLocalSession).toBe(true);
      expect(observedExecuteContexts[0].ctxKeys).not.toContain('tool_session_id');
      expect(observedExecuteContexts[0].ctxKeys).not.toContain('localToolSession');

      // Zero leakage into Redis ledger, offer/result/ack frames, or tunnel outbox.
      expect(redis.dumpAllValues()).not.toContain(session.id);
      const nonExecuteFrames = [
        ...relayDev.socket.sent.filter(f => f.action !== 'execute'),
        ...tunnelSocket.sent,
      ];
      expect(JSON.stringify(nonExecuteFrames)).not.toContain(session.id);
      expect((tunnel as any).outbox.size).toBe(0);

      // 2. Rate-limited 429 + Retry-After parity traverses full local relay hop.
      nextWorkerOutcome = {
        success: false,
        error:   { code: 'twilio_rate_limited', message: 'Rate limited by Twilio', details: { httpStatus: 429, retryAfter: '17' } },
      };
      const rateLimited = await executor.execute({ ...claims, request_id: 'req-e2e-429' }, 'twilio', 'list_numbers', {}, {
        deadlineMs:        10_000,
        twilioToolSession: session.id,
      });
      expect(rateLimited).toMatchObject({
        success: false,
        error:   { code: 'twilio_rate_limited', details: { httpStatus: 429, retryAfter: '17' } },
      });

      // 3. Fail-closed 403 parity across forged, installation-token, expired, cross-container, generation-mismatched, and scope-missing sessions.
      const brokerCallsBefore = issueLocalBrokerContext.mock.calls.length;
      const failCases: Array<{ label: string; ctx: RelayToolExecutionContext; token?: string }> = [
        { label: 'forged session', ctx: { ...claims, request_id: 'req-fail-forged' }, token: 'forged-session-id' },
        { label: 'installation token', ctx: { ...claims, request_id: 'req-fail-install' }, token: 'installation-secret-token' },
        { label: 'expired capability', ctx: { ...claims, exp: Math.floor(Date.now() / 1_000) - 10, request_id: 'req-fail-exp' }, token: session.id },
        { label: 'cross-container pod_id', ctx: { ...claims, pod_id: 'sulla-agent-foreign', request_id: 'req-fail-pod' }, token: session.id },
        { label: 'generation mismatch', ctx: { ...claims, tool_session_generation: 'wrong-jti-gen', request_id: 'req-fail-gen' }, token: session.id },
        { label: 'missing twilio scope', ctx: { ...claims, scopes: ['slack/*'], request_id: 'req-fail-scope' }, token: session.id },
      ];
      for (const c of failCases) {
        const res = await executor.execute(c.ctx, 'twilio', 'list_numbers', {}, {
          deadlineMs:        10_000,
          twilioToolSession: c.token,
        });
        expect(res, c.label).toMatchObject({
          success: false,
          error:   { code: TWILIO_CONTAINER_DENIAL, details: { httpStatus: 403 } },
        });
        expect(JSON.stringify(res), c.label).not.toContain(session.id);
      }
      expect(issueLocalBrokerContext.mock.calls.length).toBe(brokerCallsBefore);
    } finally {
      tunnel.stop();
      await relay.stop();
      session.revoke();
      unregister();
      await leases.close();
    }
  });
});

describe('US-2 · Clock #6 lease extension (extendTtl / extendLauncherSession) vs explicit rebind()', () => {
  // Story: Periodic launcher lease renewal extends container session TTL and capability exp in place without rotating jti or clerkGeneration or firing invalidation listeners, while failing closed on any binding mismatch and preserving explicit rebind() rotation/invalidation
  // Asked: 2026-12-17 · Source: /mnt/sulla-files/Projects/sulla-desktop/ACCEPTANCE-twilio-cli-tools.md (Brief Amendment 2026-12-17 4:27 PM PT, Clock #6)
  // Catches: 5-minute launcher renewal killing open Twilio Decide waits by rotating jti/clerkGeneration, extending mismatched/expired/non-launcher sessions, or breaking explicit rebind() invalidation
  it('extends live launcher-owned ordinary sessions in place without invalidating active waits, fails closed on mismatches, and keeps rebind() rotating/invalidating', async() => {
    vi.useFakeTimers();
    const baseTime = Date.parse('2026-12-17T20:00:00Z');
    vi.setSystemTime(baseTime);

    const binding: AgentContainerRuntimeBinding = {
      podId:         'sulla-agent-clock6',
      subject:       SYNTHETIC_SUBJECT,
      orgId:         'org-clock6',
      agentId:       'agent-clock6',
      jobId:         'job-clock6',
      taskIndex:     1,
      threadId:      'thread-clock6',
      deviceId:      'device-clock6',
      workspacePath: '/fixture',
    };
    const state = {
      metadata: {
        agentId:          binding.agentId,
        threadId:         binding.threadId,
        jobId:            binding.jobId,
        allowedToolNames: ['twilio_send_message'],
      },
    } as unknown as BaseThreadState;

    const host = new MCPServerHost();
    host['port'] = 1;
    const signingKey = deriveCapabilitySigningKey('clock6-extension-key');
    const leases = new ContainerSessionLeases(binding, host, ['twilio/*'], 'clock6-lifecycle', signingKey, 20 * 60_000, {
      replace: async() => {},
      remove:  async() => {},
    }, '2');
    const unregister = agentContainerRuntimeRegistry.register(binding, leases);

    const session = host.registerSession(state, 20 * 60_000, binding, '2');

    try {
      // 1. Fails closed before ContainerSessionLeases / ownLauncherSession() marks it as launcher-owned.
      expect(host.extendLauncherSession(session.id, state, 20 * 60_000, binding)).toBe(false);

      leases.issue(session.id);
      const before = host.peekToolSession(session.id)!;
      const originalJti = before.executionContext!.jti;
      const originalGen = before.clerkGeneration;
      const originalExpiresAt = before.expiresAt;
      const originalExp = before.executionContext!.exp;

      const invalidated = vi.fn();
      const unwatch = host.watchToolSessionInvalidation(session.id, originalGen, invalidated);

      // 2. Advance 6 minutes (past old 5-minute renewal boundary) and extendLauncherSession.
      vi.setSystemTime(baseTime + 6 * 60_000);
      expect(host.extendLauncherSession(session.id, state, 20 * 60_000, binding)).toBe(true);

      const after = host.peekToolSession(session.id)!;
      expect(after.executionContext!.jti).toBe(originalJti);
      expect(after.clerkGeneration).toBe(originalGen);
      expect(after.expiresAt).toBeGreaterThan(originalExpiresAt);
      expect(after.executionContext!.exp).toBeGreaterThan(originalExp);
      expect(invalidated).not.toHaveBeenCalled();

      // 3. Fail-closed checks on extendLauncherSession and ToolSessionRegistry.extendTtl.
      const otherState = { metadata: { ...state.metadata } } as unknown as BaseThreadState;
      expect(host.extendLauncherSession(session.id, otherState, 20 * 60_000, binding)).toBe(false);
      expect(host.extendLauncherSession(session.id, state, 0, binding)).toBe(false);
      expect(host.extendLauncherSession(session.id, state, 20 * 60_000, { ...binding, podId: 'sulla-agent-other' })).toBe(false);
      expect(host.extendLauncherSession(session.id, state, 20 * 60_000, { ...binding, taskIndex: 99 })).toBe(false);
      expect(host.extendLauncherSession(session.id, state, 20 * 60_000, { ...binding, deviceId: 'other-device' })).toBe(false);

      // Direct ToolSessionRegistry.extendTtl fail-closed on non-ordinary, expired, and every mismatched binding claim.
      const registry = new ToolSessionRegistry();
      const ctx = before.executionContext!;
      const ordId = registry.register(state, 60_000, { ...ctx, exp: Math.floor(Date.now() / 1_000) + 60 });
      const localId = registry.register(state, 60_000);
      const validMatch = {
        sub:        ctx.sub,
        org_id:     ctx.org_id,
        agent_id:   ctx.agent_id,
        pod_id:     ctx.pod_id,
        job_id:     ctx.job_id,
        thread_id:  ctx.thread_id,
        task_index: ctx.task_index,
        device_id:  ctx.device_id,
      };
      expect(registry.extendTtl(localId, state, 120_000, validMatch)).toBeNull();
      expect(registry.extendTtl(ordId, otherState, 120_000, validMatch)).toBeNull();
      for (const field of ['sub', 'org_id', 'agent_id', 'pod_id', 'job_id', 'thread_id', 'device_id'] as const) {
        expect(registry.extendTtl(ordId, state, 120_000, { ...validMatch, [field]: 'mismatch' }), field).toBeNull();
      }
      expect(registry.extendTtl(ordId, state, 120_000, { ...validMatch, task_index: 999 })).toBeNull();

      // Expired session fails closed.
      const expId = registry.register(state, 1_000, { ...ctx, exp: Math.floor(Date.now() / 1_000) + 1 });
      vi.setSystemTime(Date.now() + 2_000);
      expect(registry.extendTtl(expId, state, 60_000, validMatch)).toBeNull();

      // 4. Explicit rebindSession() STILL rotates jti & clerkGeneration and fires invalidation immediately.
      expect(host.rebindSession(session.id, state, 20 * 60_000, binding)).toBe(true);
      const rebound = host.peekToolSession(session.id)!;
      expect(rebound.clerkGeneration).not.toBe(originalGen);
      expect(rebound.executionContext!.jti).not.toBe(originalJti);
      expect(invalidated).toHaveBeenCalledOnce();
      unwatch();
    } finally {
      session.revoke();
      unregister();
      await leases.close();
      vi.useRealTimers();
    }
  });
});

describe('Epic D-Fix 2 · Local relay end-to-end unrestricted chat/worker Twilio authorization & fail-closed fencing', () => {
  const toolName = 'twilio_list_numbers';
  const signingKey = deriveCapabilitySigningKey('epic-d-fix-2-local-relay-twilio-key');

  class DenyingAwarenessPolicy extends AgentAwarenessPolicy {
    override allowsTool(): boolean {
      return false;
    }
  }

  async function createLocalRelayHarness(options: {
    suffix:           string;
    agentId:          string;
    taskIndex?:       number;
    leaseScopes?:     string[];
    awarenessPolicy?: AgentAwarenessPolicy;
  }) {
    const binding: AgentContainerRuntimeBinding = {
      podId:         `sulla-agent-relay-dfix2-${ options.suffix }`,
      subject:       SYNTHETIC_SUBJECT,
      orgId:         'org-synthetic',
      agentId:       options.agentId,
      jobId:         `job-relay-dfix2-${ options.suffix }`,
      taskIndex:     options.taskIndex ?? 0,
      threadId:      `thread-relay-dfix2-${ options.suffix }`,
      deviceId:      SYNTHETIC_DEVICE,
      workspacePath: '/fixture',
    };
    const host = new MCPServerHost();
    host['port'] = 1;
    let latestLeaseToken: string | undefined;
    const leases = new ContainerSessionLeases(
      binding,
      host,
      options.leaseScopes ?? ['*'],
      `relay-dfix2-lifecycle-${ options.suffix }`,
      signingKey,
      120_000,
      {
        replace: async(_name: string, value: string) => { latestLeaseToken = value },
        remove:  async() => { latestLeaseToken = undefined },
      },
      '2',
    );
    const unregister = agentContainerRuntimeRegistry.register(binding, leases);

    const issueLocalBrokerContext = vi.fn(async(input: {
      agentId:         string;
      podId:           string;
      jobId?:          string;
      orgId?:          string;
      credentialScope: NonNullable<ToolExecutionContext['credential_scope']>;
      threadId:        string;
    }): Promise<ToolExecutionContext> => ({
      v:                1,
      iss:              'sulla-desktop',
      aud:              'sulla-tools',
      sub:              binding.subject,
      org_id:           binding.orgId,
      agent_id:         input.agentId,
      pod_id:           input.podId,
      job_id:           input.jobId,
      thread_id:        input.threadId,
      credential_scope: input.credentialScope,
      scopes:           [],
      iat:              Math.floor(Date.now() / 1_000),
      exp:              Math.floor(Date.now() / 1_000) + 300,
      jti:              'broker-relay-dfix2-jti',
      request_id:       'broker-relay-dfix2-req',
    }));

    const resolver = new TwilioToolSessionResolver(
      host,
      { issueLocalBrokerContext },
      () => 'installation-secret-token',
      options.awarenessPolicy ?? new AgentAwarenessPolicy(),
      Date.now,
      agentContainerRuntimeRegistry,
    );
    const guard = new RelayTwilioExecutionGuard({ createResolver: async() => resolver });
    const { relay, internals, redis } = createInMemoryRelay({ allowLocalToolSessionForwarding: true });

    let tunnelSocket!: FakeRelaySocket;
    let relayConnection: any;
    const tunnel = new RelayToolTunnel({
      relayUrl:      'http://127.0.0.1:30126',
      deviceToken:   'synthetic-device-token',
      deviceId:      async() => SYNTHETIC_DEVICE,
      currentUserId: async() => SYNTHETIC_SUBJECT,
      createSocket:  () => {
        tunnelSocket = new FakeRelaySocket();
        const origSend = tunnelSocket.send.bind(tunnelSocket);
        tunnelSocket.send = (raw: string) => {
          origSend(raw);
          void internals.onDeviceMessage(relayConnection, raw);
        };
        return tunnelSocket as any;
      },
      execute: async(ctx, _category, _tool, args, signal, context): Promise<RelayToolResult> => {
        const worker = {
          boundCaller:      undefined as any,
          bindTwilioCaller: vi.fn(function(this: any, caller: unknown) { this.boundCaller = caller }),
        };
        try {
          const bound = await guard.bindForwarded(worker, toolName, { ...ctx, on_server: false }, signal, context?.localToolSession);
          try {
            return {
              success: true,
              result:  {
                agentId:    worker.boundCaller.execution.agent_id,
                boundPod:   worker.boundCaller.execution.pod_id,
                taskIndex:  worker.boundCaller.execution.task_index,
                generation: worker.boundCaller.execution.tool_session_generation,
                channel:    worker.boundCaller.channel,
                args,
              },
            };
          } finally {
            bound.cleanup();
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const code = message.startsWith(`${ TWILIO_CONTAINER_DENIAL }:`) ? TWILIO_CONTAINER_DENIAL : 'twilio_authorization_failed';
          return { success: false, error: { code, message, details: { httpStatus: 403 } } };
        }
      },
    });

    const relayDev = attachFakeDevice(internals, redis, 'local-replica-1');
    relayConnection = relayDev.connection;
    const origRelaySend = relayDev.socket.send.bind(relayDev.socket);
    relayDev.socket.send = (raw: string) => {
      origRelaySend(raw);
      void tunnel.handleMessage(raw);
    };

    tunnel.start();
    await vi.waitFor(() => expect(tunnelSocket).toBeDefined());
    tunnelSocket.readyState = 1;
    tunnelSocket.emit('open');

    const executor = new RelayDesktopExecutor({
      relayUrl:                        'http://127.0.0.1:30126',
      serviceToken:                    SYNTHETIC_TOKEN,
      allowLocalToolSessionForwarding: true,
      fetchImpl:                       async(url, init) => {
        const parsed = new URL(String(url));
        const res = new FakeHttpResponse();
        const headers = Object.fromEntries(new Headers(init?.headers));
        void relay.handleHttp(makeFakeHttpRequest(parsed.pathname, headers, JSON.parse(String(init?.body))), res as any);
        await res.ended;
        return new Response(res.bodyText, { status: res.statusCode, headers: res.headers });
      },
    });

    const prepareClaims = async(sessionId: string, requestId: string): Promise<RelayToolExecutionContext> => {
      await leases.prepare(sessionId);
      if (!latestLeaseToken) throw new Error('Expected prepared CLI lease token');
      const claims = await verifyCapabilityToken(latestLeaseToken, signingKey, { category: 'twilio', tool: toolName });
      return { ...claims, request_id: requestId };
    };

    const assertNoSessionLeak = (sessionId: string) => {
      expect(redis.dumpAllValues()).not.toContain(sessionId);
      const nonExecuteFrames = [
        ...relayDev.socket.sent.filter(f => f.action !== 'execute'),
        ...tunnelSocket.sent,
      ];
      expect(JSON.stringify(nonExecuteFrames)).not.toContain(sessionId);
      expect((tunnel as any).outbox.size).toBe(0);
    };

    const close = async() => {
      tunnel.stop();
      await relay.stop();
      unregister();
      await leases.close();
    };

    return {
      binding,
      host,
      executor,
      issueLocalBrokerContext,
      prepareClaims,
      assertNoSessionLeak,
      close,
    };
  }

  // Story: Ordinary chat sessions (account-manager, sulla-desktop, custom exec agent) and unrestricted delegated workers succeed end-to-end over the local relay across Turn 1 (reused: false) and Turn 2 (reused: true, rebindSession + rotated tool_session_generation) with zero token leakage
  // Asked: 2026-12-18 · Source: Epic D-Fix 2 (TwilioToolSessionResolver unrestricted chat/worker authorization, PR #4241)
  // Catches: local container Twilio calls from ordinary chat or unrestricted workers failing with 403 over the local relay on Turn 1 or Turn 2
  it.each([
    {
      label:     'account-manager ordinary chat (agent.tools: [])',
      suffix:    'acct-mgr',
      agentId:   'account-manager',
      taskIndex: 0,
      metadata:  { wsChannel: 'sulla-desktop', agent: { tools: [] } } as Record<string, unknown>,
    },
    {
      label:     'sulla-desktop ordinary chat (agent: undefined)',
      suffix:    'sulla-desktop',
      agentId:   'sulla-desktop',
      taskIndex: 0,
      metadata:  { wsChannel: 'sulla-desktop' } as Record<string, unknown>,
    },
    {
      label:     'custom agent with exec tool (agent.tools: ["exec"])',
      suffix:    'custom-exec',
      agentId:   'custom-exec-agent',
      taskIndex: 0,
      metadata:  { wsChannel: 'sulla-desktop', agent: { tools: ['exec'] } } as Record<string, unknown>,
    },
    {
      label:     'unrestricted delegated worker (task_index: 1)',
      suffix:    'worker-t1',
      agentId:   'codex-sol-worker',
      taskIndex: 1,
      metadata:  { wsChannel: 'sulla-desktop', delegatedJobId: 'job-relay-dfix2-worker-t1', delegatedTaskIndex: 1 } as Record<string, unknown>,
    },
  ])('succeeds end-to-end over local relay for $label across Turn 1 and Turn 2', async(persona) => {
    const h = await createLocalRelayHarness({
      suffix:      persona.suffix,
      agentId:     persona.agentId,
      taskIndex:   persona.taskIndex,
      leaseScopes: ['*'],
    });
    const makeState = () => ({
      metadata: {
        agentId:  h.binding.agentId,
        threadId: h.binding.threadId,
        jobId:    h.binding.jobId,
        ...persona.metadata,
      },
    } as unknown as BaseThreadState);

    const turn1 = h.host.acquireContainerSession(makeState(), 120_000, h.binding);
    try {
      expect(turn1.reused).toBe(false);
      const turn1Jti = h.host.peekToolSession(turn1.session.id)!.executionContext!.jti;
      const turn1Claims = await h.prepareClaims(turn1.session.id, `req-relay-t1-${ persona.suffix }`);

      const turn1Res = await h.executor.execute(turn1Claims, 'twilio', 'list_numbers', { accountId: 'alpha' }, {
        deadlineMs:        10_000,
        twilioToolSession: turn1.session.id,
      });
      expect(turn1Res).toEqual({
        success: true,
        result:  {
          agentId:    persona.agentId,
          boundPod:   h.binding.podId,
          taskIndex:  persona.taskIndex,
          generation: turn1Jti,
          channel:    'sulla-desktop',
          args:       { accountId: 'alpha' },
        },
      });
      h.assertNoSessionLeak(turn1.session.id);

      // Turn 2: persistent container session is reused and rebound with rotated tool_session_generation.
      const turn2 = h.host.acquireContainerSession(makeState(), 120_000, h.binding);
      expect(turn2.reused).toBe(true);
      expect(turn2.session.id).toBe(turn1.session.id);
      const turn2Jti = h.host.peekToolSession(turn2.session.id)!.executionContext!.jti;
      expect(turn2Jti).not.toBe(turn1Jti);

      // Stale Turn 1 lease fails closed over the local relay after Turn 2 rebind.
      const staleRes = await h.executor.execute(
        { ...turn1Claims, request_id: `req-relay-stale-${ persona.suffix }` },
        'twilio',
        'list_numbers',
        {},
        { deadlineMs: 10_000, twilioToolSession: turn2.session.id },
      );
      expect(staleRes).toMatchObject({
        success: false,
        error:   { code: TWILIO_CONTAINER_DENIAL, details: { httpStatus: 403 } },
      });

      // Refreshed Turn 2 lease succeeds end-to-end over the local relay.
      const turn2Claims = await h.prepareClaims(turn2.session.id, `req-relay-t2-${ persona.suffix }`);
      expect(turn2Claims.tool_session_generation).toBe(turn2Jti);

      const turn2Res = await h.executor.execute(turn2Claims, 'twilio', 'list_numbers', { accountId: 'beta' }, {
        deadlineMs:        10_000,
        twilioToolSession: turn2.session.id,
      });
      expect(turn2Res).toEqual({
        success: true,
        result:  {
          agentId:    persona.agentId,
          boundPod:   h.binding.podId,
          taskIndex:  persona.taskIndex,
          generation: turn2Jti,
          channel:    'sulla-desktop',
          args:       { accountId: 'beta' },
        },
      });
      h.assertNoSessionLeak(turn2.session.id);
    } finally {
      turn1.session.revoke();
      await h.close();
    }
  });

  // Story: Denied sessions (empty/malformed/restricted/Support-Tab allowedToolNames, restricted/malformed agent.tools, disallowed awarenessPolicy, and Turn 2 sessionContext.scopes tightening) fail closed with 403 over the local relay even with launch-time JWT scopes ['*']
  // Asked: 2026-12-18 · Source: Epic D-Fix 2 (TwilioToolSessionResolver unrestricted chat/worker authorization, PR #4241, PR #4245)
  // Catches: admitting disallowed sessions or Turn 2 scope drift across the local relay into Vault broker context issuance
  it('enforces 403 fail-closed authorization over the local relay for empty/malformed/restricted allowlists, restricted/malformed agent.tools, awareness denial, and Turn 2 scope tightening', async() => {
    const deniedMetadataCases: Array<{ label: string; metadata: Record<string, unknown> }> = [
      { label: 'explicit empty allowedToolNames: []', metadata: { allowedToolNames: [] } },
      { label: 'malformed allowedToolNames: null', metadata: { allowedToolNames: null } },
      { label: "malformed allowedToolNames: 'exec'", metadata: { allowedToolNames: 'exec' } },
      { label: 'malformed allowedToolNames: {}', metadata: { allowedToolNames: {} } },
      { label: 'restricted allowedToolNames: ["files/search"]', metadata: { allowedToolNames: ['files/search'] } },
      { label: 'Support Tab allowedToolNames: ["support.*"]', metadata: { allowedToolNames: ['support.*'] } },
      { label: 'restricted agent.tools: ["files/search"]', metadata: { agent: { tools: ['files/search'] } } },
      { label: 'malformed agent.tools: null', metadata: { agent: { tools: null } } },
      { label: "malformed agent.tools: 'exec'", metadata: { agent: { tools: 'exec' } } },
      { label: 'malformed agent.tools: [123]', metadata: { agent: { tools: [123] } } },
      { label: "malformed agent.tools: [' ']", metadata: { agent: { tools: [' '] } } },
    ];

    // 1. Stories 2-5 over the local relay with launch-time JWT scopes: ['*'].
    const h = await createLocalRelayHarness({
      suffix:      'denied-matrix',
      agentId:     'account-manager',
      leaseScopes: ['*'],
    });
    const session = h.host.registerSession({
      metadata: { agentId: h.binding.agentId, threadId: h.binding.threadId, jobId: h.binding.jobId, agent: { tools: [] } },
    } as unknown as BaseThreadState, 120_000, h.binding);

    try {
      for (const [idx, c] of deniedMetadataCases.entries()) {
        const nextState = {
          metadata: {
            agentId:  h.binding.agentId,
            threadId: h.binding.threadId,
            jobId:    h.binding.jobId,
            ...c.metadata,
          },
        } as unknown as BaseThreadState;
        expect(h.host.rebindSession(session.id, nextState, 120_000, h.binding)).toBe(true);
        const claims = await h.prepareClaims(session.id, `req-relay-denied-${ idx }`);
        expect(claims.scopes).toEqual(['*']);

        const res = await h.executor.execute(claims, 'twilio', 'list_numbers', {}, {
          deadlineMs:        10_000,
          twilioToolSession: session.id,
        });
        expect(res, c.label).toMatchObject({
          success: false,
          error:   { code: TWILIO_CONTAINER_DENIAL, details: { httpStatus: 403 } },
        });
        expect(JSON.stringify(res), c.label).not.toContain(session.id);
      }
      expect(h.issueLocalBrokerContext).not.toHaveBeenCalled();

      // 2. Story 7 over the local relay: Turn 1 unrestricted succeeds, then Turn 2 rebindSession narrows
      // sessionContext.scopes to ['files/search'] while launch-time forwarded.scopes remains ['*'].
      const unrestrictedState = {
        metadata: {
          agentId:   h.binding.agentId,
          threadId:  h.binding.threadId,
          jobId:     h.binding.jobId,
          wsChannel: 'sulla-desktop',
          agent:     { tools: [] },
        },
      } as unknown as BaseThreadState;
      expect(h.host.rebindSession(session.id, unrestrictedState, 120_000, h.binding)).toBe(true);
      const t1Claims = await h.prepareClaims(session.id, 'req-relay-scope-t1');
      const t1Res = await h.executor.execute(t1Claims, 'twilio', 'list_numbers', {}, {
        deadlineMs:        10_000,
        twilioToolSession: session.id,
      });
      expect(t1Res).toMatchObject({ success: true });
      const brokerCallsAfterTurn1 = h.issueLocalBrokerContext.mock.calls.length;

      // Narrow sessionContext.scopes to ['files/search'] even when allowedToolNames explicitly lists the tool
      // so the test specifically proves the sessionContext.scopes parity guard over the local relay.
      const narrowedTurn2State = {
        metadata: {
          agentId:          h.binding.agentId,
          threadId:         h.binding.threadId,
          jobId:            h.binding.jobId,
          allowedToolNames: [toolName],
          agent:            { tools: ['files/search'] },
        },
      } as unknown as BaseThreadState;
      expect(h.host.rebindSession(session.id, narrowedTurn2State, 120_000, h.binding)).toBe(true);
      expect(h.host.peekToolSession(session.id)!.executionContext!.scopes).toEqual(['files/search']);
      const t2Claims = await h.prepareClaims(session.id, 'req-relay-scope-t2');
      expect(t2Claims.scopes).toEqual(['*']);

      const t2Res = await h.executor.execute(t2Claims, 'twilio', 'list_numbers', {}, {
        deadlineMs:        10_000,
        twilioToolSession: session.id,
      });
      expect(t2Res).toMatchObject({
        success: false,
        error:   { code: TWILIO_CONTAINER_DENIAL, details: { httpStatus: 403 } },
      });
      expect(h.issueLocalBrokerContext.mock.calls.length).toBe(brokerCallsAfterTurn1);
      h.assertNoSessionLeak(session.id);
    } finally {
      session.revoke();
      await h.close();
    }

    // 3. Story 6 over the local relay: allowedToolNames: undefined with awarenessPolicy disallowing the tool.
    const awarenessHarness = await createLocalRelayHarness({
      suffix:          'awareness-denied',
      agentId:         'account-manager',
      leaseScopes:     ['*'],
      awarenessPolicy: new DenyingAwarenessPolicy(),
    });
    const awarenessSession = awarenessHarness.host.registerSession({
      metadata: {
        agentId:  awarenessHarness.binding.agentId,
        threadId: awarenessHarness.binding.threadId,
        jobId:    awarenessHarness.binding.jobId,
        agent:    { tools: [] },
      },
    } as unknown as BaseThreadState, 120_000, awarenessHarness.binding);

    try {
      const claims = await awarenessHarness.prepareClaims(awarenessSession.id, 'req-relay-awareness-denied');
      const res = await awarenessHarness.executor.execute(claims, 'twilio', 'list_numbers', {}, {
        deadlineMs:        10_000,
        twilioToolSession: awarenessSession.id,
      });
      expect(res).toMatchObject({
        success: false,
        error:   { code: TWILIO_CONTAINER_DENIAL, details: { httpStatus: 403 } },
      });
      expect(awarenessHarness.issueLocalBrokerContext).not.toHaveBeenCalled();
      awarenessHarness.assertNoSessionLeak(awarenessSession.id);
    } finally {
      awarenessSession.revoke();
      await awarenessHarness.close();
    }
  });
});
