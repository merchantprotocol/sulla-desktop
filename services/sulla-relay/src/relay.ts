// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';

import { Redis } from 'ioredis';
import { WebSocket, WebSocketServer } from 'ws';

import { bearerToken, tokenMatches, verifyDeviceToken } from './auth.js';
import { DEFAULT_MAX_HUMAN_WAIT_MS, DEFAULT_MAX_HUMAN_WAIT_PER_DEVICE } from './config.js';
import { InFlightResultFallback, type TrackedInFlightRouteInput } from './InFlightResultFallback.js';
import { RedisHealthProbe } from './RedisHealthProbe.js';
import { RelayHttpResponseStream } from './RelayHttpResponseStream.js';
import { RelayPendingCallDeadline, type RelayHumanWaitTimeoutReason } from './RelayPendingCallDeadline.js';
import { RelayRequestLedger, type RelayLedgerRedis, type RelayRequestRecord, type RelayResultWrite } from './RequestLedger.js';
import { HUMAN_WAIT_IDLE_LIMIT_MS } from '../../../packages/runtime-protocol/src/humanWaitHeartbeat.js';
import { ToolDeadlinePolicy } from '../../../packages/runtime-protocol/src/toolDeadlinePolicy.js';
import {
  LocalRelayTargetPolicy,
  RELAY_LOCAL_TOOL_SESSION_HEADER,
  RELAY_TOOL_RESULT_MAX_BYTES,
  RELAY_TUNNEL_WIRE_MAX_BYTES,
} from '../../../packages/relay-protocol/src/index.js';

import type { RelayConfig } from './config.js';
import type {
  RelayEnvelope,
  RelayError,
  RelayToolCallEnvelope,
  RelayToolCallProgressEnvelope,
  RelayToolExecutionContext,
  RelayToolResultEnvelope,
} from '../../../packages/relay-protocol/src/index.js';
import type { IncomingMessage, ServerResponse } from 'node:http';

export interface RelayRedisClient extends RelayLedgerRedis {
  status?: string;
  connect(): Promise<unknown>;
  set(key: string, value: string, mode: 'EX', ttlSeconds: number): Promise<unknown>;
  set(key: string, value: string, mode: 'EX', ttlSeconds: number, condition: 'NX'): Promise<unknown>;
  set(key: string, value: string, mode: 'PX', ttlMs: number, condition: 'NX'): Promise<unknown>;
  del(key: string): Promise<number>;
  publish(channel: string, message: string): Promise<number>;
  ping(): Promise<string>;
  quit(): Promise<unknown>;
  disconnect(): void;
  subscribe?(channel: string): Promise<unknown>;
  on(event: string, listener: (...args: any[]) => void): unknown;
}

export interface RelayServiceDependencies {
  redis?:           RelayRedisClient;
  subscriber?:      RelayRedisClient;
  ledger?:          RelayRequestLedger;
  inFlightResults?: InFlightResultFallback;
  clock?:           () => number;
}

interface DeviceConnection {
  socket:             WebSocket;
  deviceId:           string;
  userId:             string;
  connectionId:       string;
  inflight:           Set<string>;
  activeHumanWaits?:  Set<string>;
  heartbeat:          ReturnType<typeof setInterval>;
  heartbeatNonce:     string | null;
  heartbeatSentAt:    number;
  heartbeatRtts:      number[];
  lastHeartbeatRttMs: number;
}

interface PendingHttp {
  stream:         RelayHttpResponseStream;
  deadline:       RelayPendingCallDeadline;
  ownerReplicaId: string;
  deviceId:       string;
  category:       string;
  tool:           string;
  operationTypes: string[];
  startedAt:      number;
  deadlineMs:     number;
  fingerprint:    string;
  requestId:      string;
}

interface LocalRoute {
  originReplicaId: string;
  deviceId:        string;
  timer:           ReturnType<typeof setTimeout>;
  envelope:        RelayToolCallEnvelope;
  connectionId:    string;
  connection:      DeviceConnection;
  startedAt:       number;
}

type BusMessage =
  | { kind: 'call'; envelope: RelayToolCallEnvelope }
  | { kind: 'progress'; envelope: RelayToolCallProgressEnvelope }
  | { kind: 'result'; envelope: RelayToolResultEnvelope }
  | { kind: 'cancel'; requestId: string; deviceId: string };

/** Desktop enforces its fresh lease budget; relay retains the route for a late result receipt. */
const RESULT_GRACE_MS = 1_000;
const RESULT_RETENTION_MS = 10 * 60_000;
const HEARTBEAT_INTERVAL_MS = 5_000;
const HEARTBEAT_TIMEOUT_MS = 15_000;
const MIN_DISPATCH_SAFETY_MS = 250;
const presenceKey = (deviceId: string) => `sulla:relay:device:${ deviceId }`;
const replicaChannel = (replicaId: string) => `sulla:relay:replica:${ replicaId }`;
const callKey = (deviceId: string, requestId: string) => `${ deviceId }\0${ requestId }`;
const REFRESH_PRESENCE_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if raw then
  local current = cjson.decode(raw)
  if current.connectionId ~= ARGV[1] then return 0 end
end
redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
return 1
`;

function relayError(code: RelayError['code'], message: string, retryable = false): RelayError {
  return { code, message, ...(retryable ? { retryable: true } : {}) };
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  if (response.writableEnded) return;
  const encoded = JSON.stringify(body);
  response.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(encoded) });
  response.end(encoded);
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) throw new Error('Request body exceeds 2 MB');
    chunks.push(Buffer.from(chunk));
  }
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('JSON object required');
  return parsed as Record<string, unknown>;
}

export class RelayService {
  readonly webSockets = new WebSocketServer({ noServer: true, maxPayload: RELAY_TUNNEL_WIRE_MAX_BYTES });
  private readonly redis:           RelayRedisClient;
  private readonly subscriber:      RelayRedisClient;
  private readonly ledger:          RelayRequestLedger;
  private readonly inFlightResults: InFlightResultFallback;
  private readonly clock:           () => number;
  private readonly redisHealth:     RedisHealthProbe;
  private readonly targetPolicy = new LocalRelayTargetPolicy();
  private readonly allowLocalToolSessionForwarding: boolean;
  private readonly maxHumanWaitMs: number;
  private readonly maxHumanWaitPerDevice: number;
  private readonly devices = new Map<string, DeviceConnection>();
  private readonly pendingHttp = new Map<string, PendingHttp>();
  private readonly localRoutes = new Map<string, LocalRoute>();
  /** Transient same-replica local Twilio tool session tokens; never persisted, logged, or published. */
  private readonly localToolSessions = new Map<string, string>();

  constructor(private readonly config: RelayConfig, dependencies: RelayServiceDependencies = {}) {
    this.allowLocalToolSessionForwarding = config.allowLocalToolSessionForwarding === true;
    const rawMaxHumanWaitMs = config.maxHumanWaitMs ?? Math.min(config.maxDeadlineMs, DEFAULT_MAX_HUMAN_WAIT_MS);
    this.maxHumanWaitMs = Number.isFinite(rawMaxHumanWaitMs) && rawMaxHumanWaitMs > 0
      ? Math.min(config.maxDeadlineMs, Math.floor(rawMaxHumanWaitMs))
      : Math.min(config.maxDeadlineMs, DEFAULT_MAX_HUMAN_WAIT_MS);
    const rawMaxHumanWaitPerDevice = config.maxHumanWaitPerDevice ?? DEFAULT_MAX_HUMAN_WAIT_PER_DEVICE;
    this.maxHumanWaitPerDevice = Number.isInteger(rawMaxHumanWaitPerDevice) && rawMaxHumanWaitPerDevice >= 1
      ? rawMaxHumanWaitPerDevice
      : DEFAULT_MAX_HUMAN_WAIT_PER_DEVICE;
    this.clock = dependencies.clock ?? Date.now;
    this.redis = dependencies.redis ?? new Redis(config.redisUrl, { lazyConnect: true, maxRetriesPerRequest: 2 });
    const duplicable = this.redis as RelayRedisClient & { duplicate?: () => RelayRedisClient };
    this.subscriber = dependencies.subscriber ?? (typeof duplicable.duplicate === 'function' ? duplicable.duplicate() : this.redis);
    this.ledger = dependencies.ledger ?? new RelayRequestLedger(this.redis, RESULT_RETENTION_MS, this.clock);
    this.inFlightResults = dependencies.inFlightResults ?? new InFlightResultFallback();
    // ioredis reconnects (and resubscribes) with backoff; /healthz reports the outage meanwhile.
    this.redis.on('error', (error: Error) => console.warn('[sulla-relay] Redis command connection error; reconnecting:', error.message));
    if (this.subscriber !== this.redis) {
      this.subscriber.on('error', (error: Error) => console.warn('[sulla-relay] Redis subscriber connection error; reconnecting:', error.message));
    }
    this.redis.on('ready', () => {
      this.restoreConnectedDevicesPresence().catch(error =>
        console.warn('[sulla-relay] Failed to restore device presence after Redis reconnect:', error instanceof Error ? error.message : String(error)),
      );
    });
    this.redisHealth = new RedisHealthProbe(this.redis);
  }

  async start(): Promise<void> {
    const clients = this.subscriber === this.redis ? [this.redis] : [this.redis, this.subscriber];
    await Promise.all(clients.map(client => client.connect()));
    await this.subscriber.subscribe?.(replicaChannel(this.config.replicaId));
    this.subscriber.on('message', (_channel: string, raw: string) => this.onBusMessage(raw));
    this.webSockets.on('connection', (socket, request) => {
      this.acceptDevice(socket, request).catch(error => console.error('[sulla-relay] Device admission failed:', error));
    });
  }

  async stop(): Promise<void> {
    const connections = [...this.devices.values()];
    for (const connection of connections) {
      clearInterval(connection.heartbeat);
      this.humanWaitsFor(connection).clear();
    }
    // Remove local ownership before closing sockets so their asynchronous close
    // handlers cannot race Redis shutdown and attempt a second presence cleanup.
    this.devices.clear();
    this.localToolSessions.clear();
    let presenceCleanupError: unknown;
    await Promise.all(connections.map(async connection => {
      try {
        const current = await this.getPresence(connection.deviceId);
        if (current?.connectionId === connection.connectionId) await this.redis.del(presenceKey(connection.deviceId));
      } catch (error) {
        presenceCleanupError ??= error;
      } finally {
        connection.socket.close(1012, 'relay_shutdown');
      }
    }));
    for (const pending of this.pendingHttp.values()) {
      pending.deadline.dispose();
      pending.stream.dispose();
    }
    for (const route of this.localRoutes.values()) clearTimeout(route.timer);
    this.pendingHttp.clear();
    this.localRoutes.clear();
    this.inFlightResults.clear();
    this.webSockets.close();
    // Redis may already be closed (it is stopped alongside the relay); quit() then rejects
    // with "Connection is closed". Fall back to a hard disconnect so shutdown always completes.
    const clients = this.subscriber === this.redis ? [this.redis] : [this.redis, this.subscriber];
    await Promise.all(clients.map(async client => {
      try { await client.quit() } catch { client.disconnect() }
    }));
    // Continue closing service resources, then surface any presence failure.
    if (presenceCleanupError) throw presenceCleanupError;
  }

  async healthy(): Promise<boolean> {
    return await this.redisHealth.reachable();
  }

  upgrade(request: IncomingMessage, socket: any, head: Buffer): void {
    const url = new URL(request.url ?? '/', 'http://relay');
    if (url.pathname !== '/v1/tunnel') { socket.destroy(); return }
    try {
      const token = bearerToken(request.headers.authorization) || url.searchParams.get('token') || '';
      const claims = verifyDeviceToken(token, this.config.deviceTokenSecret);
      const requestedDevice = url.searchParams.get('deviceId');
      if (requestedDevice && requestedDevice !== claims.device_id) throw new Error('Device token does not match requested device');
      (request as IncomingMessage & { relayClaims?: typeof claims }).relayClaims = claims;
      this.webSockets.handleUpgrade(request, socket, head, ws => this.webSockets.emit('connection', ws, request));
    } catch {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
    }
  }

  async handleHttp(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://relay');
    if (request.method === 'GET' && url.pathname === '/healthz') {
      // 503 while Redis is unreachable so the container healthcheck (and Desktop) see it.
      if (await this.healthy()) sendJson(response, 200, { ok: true, replicaId: this.config.replicaId, devices: this.devices.size });
      else sendJson(response, 503, { ok: false, error: 'redis_unavailable' });
      return;
    }
    const resultMatch = /^\/v1\/devices\/([^/]+)\/tools\/results\/([^/]+)$/.exec(url.pathname);
    const toolMatch = /^\/v1\/devices\/([^/]+)\/tools\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (!resultMatch && (request.method !== 'POST' || !toolMatch)) {
      sendJson(response, 404, { error: relayError('BAD_REQUEST', 'Route not found') }); return;
    }
    if (!tokenMatches(bearerToken(request.headers.authorization), this.config.internalToken)) {
      sendJson(response, 401, { error: relayError('FORBIDDEN', 'Invalid relay service token') }); return;
    }
    if (request.method === 'GET' && resultMatch) {
      const [deviceId, requestId] = resultMatch.slice(1).map(decodeURIComponent);
      const fingerprint = request.headers['x-sulla-request-fingerprint'];
      if (typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(fingerprint)) {
        sendJson(response, 400, { error: relayError('BAD_REQUEST', 'A request fingerprint is required') }); return;
      }
      const record = await this.ledger.get(deviceId, requestId);
      if (!record) { sendJson(response, 404, { error: relayError('DEADLINE_EXCEEDED', 'No retained result exists for this request') }); return }
      if (record.fingerprint !== fingerprint) {
        sendJson(response, 409, { error: relayError('REQUEST_ID_REUSE', 'Request identity does not match the retained request') }); return;
      }
      if (record.result) this.sendResultResponse(response, record.result);
      else sendJson(response, 202, { error: relayError('REQUEST_IN_PROGRESS', 'The original request has no stored result yet', true) });
      return;
    }
    if (request.method !== 'POST' || !toolMatch) {
      sendJson(response, 404, { error: relayError('BAD_REQUEST', 'Route not found') }); return;
    }
    let body: Record<string, unknown>;
    try { body = await readJson(request) } catch (error) {
      sendJson(response, 400, { error: relayError('BAD_REQUEST', error instanceof Error ? error.message : String(error)) }); return;
    }
    const [deviceId, category, tool] = toolMatch.slice(1).map(decodeURIComponent);
    const ctx = body.ctx as RelayToolExecutionContext | undefined;
    const requestedDeadline = Number(body.deadlineMs);
    if (!ctx || typeof ctx.sub !== 'string' || typeof ctx.request_id !== 'string' || !ctx.request_id
      || ctx.request_id.length > 256 || !Number.isFinite(requestedDeadline) || requestedDeadline <= 0) {
      sendJson(response, 400, { error: relayError('BAD_REQUEST', 'ctx, request_id and a positive deadlineMs are required') }); return;
    }
    let presence: { replicaId: string; userId: string; connectionId: string } | null;
    try {
      presence = await this.resolvePresence(deviceId);
    } catch (error) {
      console.warn('[sulla-relay] Redis unavailable during presence lookup:', error instanceof Error ? error.message : String(error));
      sendJson(response, 503, {
        error: {
          code:              'INTERNAL' as const,
          message:           'Relay Redis is temporarily unavailable; tool call was not dispatched',
          retryable:         true,
          sideEffectUnknown: false,
        },
      });
      return;
    }
    if (!presence) { sendJson(response, 503, { error: relayError('DEVICE_OFFLINE', 'Desktop device is offline', true) }); return }
    if (ctx.sub !== presence.userId || (ctx.device_id && ctx.device_id !== deviceId)) {
      sendJson(response, 403, { error: relayError('FORBIDDEN', 'Tool context does not match the target Desktop') }); return;
    }
    const deadlineMs = Math.min(requestedDeadline, this.config.maxDeadlineMs);
    const requestId = ctx.request_id;
    let registration: Awaited<ReturnType<RelayRequestLedger['register']>>;
    try {
      registration = await this.ledger.register({
        requestId, deviceId, userId: presence.userId, originReplicaId: this.config.replicaId, deadlineMs,
        identity: { ctx, category, tool, args: body.args },
      });
    } catch (error) {
      console.warn('[sulla-relay] Redis unavailable during request registration:', error instanceof Error ? error.message : String(error));
      sendJson(response, 503, {
        error: {
          code:              'INTERNAL' as const,
          message:           'Relay Redis is temporarily unavailable; tool call was not dispatched',
          retryable:         true,
          sideEffectUnknown: false,
        },
      });
      return;
    }
    if (registration.kind === 'conflict') {
      sendJson(response, 409, { error: relayError('REQUEST_ID_REUSE', 'request_id is already bound to a different user, context or tool payload') }); return;
    }
    if (registration.kind === 'existing') {
      if (registration.record.result) this.sendResultResponse(response, registration.record.result);
      else sendJson(response, 202, { error: relayError('REQUEST_IN_PROGRESS', 'The original request is still running; it will not be dispatched again', true) });
      return;
    }
    const requestFingerprint = registration.record.fingerprint;
    const envelope: RelayToolCallEnvelope = {
      type:            'tool-call',
      action:          'offer',
      requestId,
      deviceId,
      originReplicaId: this.config.replicaId,
      requestFingerprint,
      ctx,
      category,
      tool,
      args:            body.args,
      operationTypes:  Array.isArray(body.operationTypes) ? body.operationTypes.filter((type): type is string => typeof type === 'string') : [],
    };
    const isLocalReplica = presence.replicaId === this.config.replicaId;
    const localToolSession = this.allowLocalToolSessionForwarding
      && isLocalReplica
      && this.targetPolicy.isLocalToolSessionCategory(category)
      ? this.targetPolicy.normalizeToolSession(request.headers[RELAY_LOCAL_TOOL_SESSION_HEADER.toLowerCase()])
      : undefined;
    const startedAt = performance.now();
    const key = callKey(deviceId, requestId);
    const stream = new RelayHttpResponseStream(response);
    const deadline = new RelayPendingCallDeadline({
      deadlineMs,
      resultGraceMs:        RESULT_GRACE_MS,
      humanWaitIdleLimitMs: HUMAN_WAIT_IDLE_LIMIT_MS,
      maxHumanWaitMs:       this.maxHumanWaitMs,
      callbacks:            {
        onWorkTimeout: () => {
          this.timeoutRequest(key).catch(error => console.error('[sulla-relay] Timeout cleanup failed:', error));
        },
        onHumanWaitTimeout: reason => {
          this.timeoutHumanWait(key, reason).catch(error => console.error('[sulla-relay] Human-wait timeout cleanup failed:', error));
        },
      },
    });
    this.pendingHttp.set(key, {
      stream, deadline, ownerReplicaId: presence.replicaId, deviceId, category, tool,
      operationTypes: envelope.operationTypes ?? [], startedAt, deadlineMs, fingerprint: requestFingerprint, requestId,
    });
    response.on('close', () => {
      if (!response.writableEnded && this.pendingHttp.has(key)) {
        this.cancelRequest(key).catch(error => console.error('[sulla-relay] Cancellation failed:', error));
      }
    });
    if (isLocalReplica) {
      if (localToolSession !== undefined) this.localToolSessions.set(key, localToolSession);
      this.dispatchLocal(envelope).catch(error => {
        this.localToolSessions.delete(key);
        console.error('[sulla-relay] Dispatch failed:', error);
      });
    } else {
      this.localToolSessions.delete(key);
      let delivered = 0;
      try {
        delivered = await this.publish(presence.replicaId, { kind: 'call', envelope });
      } catch (error) {
        console.warn('[sulla-relay] Redis unavailable during cross-replica dispatch:', error instanceof Error ? error.message : String(error));
        await this.completeBeforeDispatch(envelope, {
          code:              'INTERNAL',
          message:           'Relay Redis became unavailable before delivery; safe to retry',
          retryable:         true,
          sideEffectUnknown: false,
        });
        return;
      }
      if (delivered === 0) {
        await this.completeBeforeDispatch(envelope, relayError('DEVICE_OFFLINE', 'Desktop relay replica is offline', true));
      }
    }
  }

  private async acceptDevice(socket: WebSocket, request: IncomingMessage): Promise<void> {
    const claims = (request as IncomingMessage & { relayClaims?: { sub: string; device_id: string } }).relayClaims;
    if (!claims) { socket.close(1008, 'unauthorized'); return }
    const previous = this.devices.get(claims.device_id);
    previous?.socket.close(1008, 'superseded');
    const connectionId = crypto.randomUUID();
    const connection: DeviceConnection = {
      socket,
      deviceId:           claims.device_id,
      userId:             claims.sub,
      connectionId,
      inflight:           new Set(),
      activeHumanWaits:   new Set(),
      heartbeatNonce:     null,
      heartbeatSentAt:    0,
      lastHeartbeatRttMs: 0,
      heartbeatRtts:      [],
      heartbeat:          setInterval(() => this.pingDevice(connection), HEARTBEAT_INTERVAL_MS),
    };
    this.devices.set(claims.device_id, connection);
    socket.on('pong', data => {
      this.onHeartbeatPong(connection, Buffer.from(data)).catch(error => console.error('[sulla-relay] Presence refresh failed:', error));
    });
    socket.on('message', raw => {
      this.onDeviceMessage(connection, String(raw)).catch(error => console.error('[sulla-relay] Device message failed:', error));
    });
    socket.on('close', () => {
      this.removeDevice(connection).catch(error => console.error('[sulla-relay] Device removal failed:', error));
    });
    socket.on('error', () => {
      this.removeDevice(connection).catch(error => console.error('[sulla-relay] Device removal failed:', error));
    });
    try {
      await this.writePresence(connection);
    } catch (error) {
      // Keep the authenticated socket live; Redis 'ready' and heartbeat pongs restore presence when Redis returns.
      console.warn('[sulla-relay] Failed to write initial device presence (will restore on Redis reconnect):', error instanceof Error ? error.message : String(error));
    }
  }

  private pingDevice(connection: DeviceConnection): void {
    if (this.devices.get(connection.deviceId)?.connectionId !== connection.connectionId) return;
    if (connection.heartbeatNonce) {
      if (performance.now() - connection.heartbeatSentAt >= HEARTBEAT_TIMEOUT_MS) connection.socket.terminate();
      return;
    }
    const nonce = crypto.randomBytes(16).toString('hex');
    connection.heartbeatNonce = nonce;
    connection.heartbeatSentAt = performance.now();
    connection.socket.ping(nonce, false, error => {
      if (error && this.devices.get(connection.deviceId)?.connectionId === connection.connectionId) {
        connection.socket.terminate();
      }
    });
  }

  private async onHeartbeatPong(connection: DeviceConnection, payload: Buffer): Promise<void> {
    if (this.devices.get(connection.deviceId)?.connectionId !== connection.connectionId) return;
    if (!connection.heartbeatNonce || payload.toString('utf8') !== connection.heartbeatNonce) return;
    const rtt = Math.max(0, performance.now() - connection.heartbeatSentAt);
    connection.heartbeatNonce = null;
    connection.heartbeatRtts.push(rtt);
    if (connection.heartbeatRtts.length > 3) connection.heartbeatRtts.shift();
    connection.lastHeartbeatRttMs = Math.max(...connection.heartbeatRtts);
    await this.refreshPresence(connection.deviceId, connection.connectionId);
  }

  private async writePresence(connection: DeviceConnection): Promise<void> {
    await this.redis.set(presenceKey(connection.deviceId), JSON.stringify({
      replicaId: this.config.replicaId, userId: connection.userId, connectionId: connection.connectionId,
    }), 'EX', this.config.presenceTtlSeconds);
  }

  private async writePresenceIfAbsent(connection: DeviceConnection): Promise<void> {
    await this.redis.set(
      presenceKey(connection.deviceId),
      JSON.stringify({ replicaId: this.config.replicaId, userId: connection.userId, connectionId: connection.connectionId }),
      'EX',
      this.config.presenceTtlSeconds,
      'NX',
    );
  }

  private async restoreConnectedDevicesPresence(): Promise<void> {
    for (const connection of [...this.devices.values()]) {
      if (connection.socket.readyState !== WebSocket.OPEN) continue;
      if (this.devices.get(connection.deviceId)?.connectionId !== connection.connectionId) continue;
      await this.writePresenceIfAbsent(connection);
    }
  }

  private async resolvePresence(deviceId: string): Promise<{ replicaId: string; userId: string; connectionId: string } | null> {
    const existing = await this.getPresence(deviceId);
    if (existing) return existing;
    const local = this.devices.get(deviceId);
    if (!local || local.socket.readyState !== WebSocket.OPEN) return null;
    await this.writePresenceIfAbsent(local);
    return await this.getPresence(deviceId) ?? {
      replicaId:    this.config.replicaId,
      userId:       local.userId,
      connectionId: local.connectionId,
    };
  }

  private async refreshPresence(deviceId: string, connectionId: string): Promise<void> {
    const connection = this.devices.get(deviceId);
    if (connection?.connectionId !== connectionId) return;
    const refreshed = Number(await this.redis.eval(
      REFRESH_PRESENCE_SCRIPT, 1, presenceKey(deviceId), connectionId,
      JSON.stringify({ replicaId: this.config.replicaId, userId: connection.userId, connectionId }), String(this.config.presenceTtlSeconds),
    ));
    if (refreshed !== 1) {
      connection.socket.close(1008, 'superseded');
    }
  }

  private async removeDevice(connection: DeviceConnection): Promise<void> {
    clearInterval(connection.heartbeat);
    this.humanWaitsFor(connection).clear();
    if (this.devices.get(connection.deviceId)?.connectionId !== connection.connectionId) return;
    this.devices.delete(connection.deviceId);
    this.clearDeviceLocalToolSessions(connection.deviceId);
    const current = await this.getPresence(connection.deviceId);
    if (current?.connectionId === connection.connectionId) await this.redis.del(presenceKey(connection.deviceId));
  }

  private async getPresence(deviceId: string): Promise<{ replicaId: string; userId: string; connectionId: string } | null> {
    const raw = await this.redis.get(presenceKey(deviceId));
    if (!raw) return null;
    try { return JSON.parse(raw) } catch { return null }
  }

  private async dispatchLocal(envelope: RelayToolCallEnvelope): Promise<void> {
    const key = callKey(envelope.deviceId, envelope.requestId);
    if (this.localRoutes.has(key)) return;
    let remainingMs: number;
    try {
      remainingMs = await this.ledger.remainingMs(envelope.deviceId, envelope.requestId);
    } catch (error) {
      this.localToolSessions.delete(key);
      console.warn('[sulla-relay] Redis unavailable before local dispatch:', error instanceof Error ? error.message : String(error));
      await this.completeBeforeDispatch(envelope, {
        code:              'INTERNAL',
        message:           'Relay Redis became unavailable before delivery; safe to retry',
        retryable:         true,
        sideEffectUnknown: false,
      });
      return;
    }
    if (remainingMs <= 0) {
      this.localToolSessions.delete(key);
      await this.completeBeforeDispatch(envelope, relayError('DEADLINE_EXCEEDED', 'Tool request lease expired before delivery', true));
      return;
    }
    const connection = this.devices.get(envelope.deviceId);
    if (connection?.socket.readyState !== WebSocket.OPEN) {
      this.localToolSessions.delete(key);
      await this.completeBeforeDispatch(envelope, relayError('DEVICE_OFFLINE', 'Desktop device is offline', true));
      return;
    }
    if (envelope.ctx?.sub !== connection.userId) {
      this.localToolSessions.delete(key);
      await this.completeBeforeDispatch(envelope, relayError('FORBIDDEN', 'Tool context does not match connected Desktop'));
      return;
    }
    if (connection.inflight.size >= this.config.maxInFlightPerDevice) {
      this.localToolSessions.delete(key);
      await this.completeBeforeDispatch(envelope, relayError('BACKPRESSURE', 'Desktop has reached its in-flight tool-call limit', true));
      return;
    }
    connection.inflight.add(key);
    const timer = setTimeout(() => {
      this.expireLocalRoute(key).catch(error => console.error('[sulla-relay] Route expiry failed:', error));
    }, remainingMs + RESULT_GRACE_MS + RESULT_RETENTION_MS);
    const route: LocalRoute = {
      originReplicaId: envelope.originReplicaId!, deviceId: envelope.deviceId, timer,
      envelope, connectionId: connection.connectionId, connection, startedAt: performance.now(),
    };
    this.localRoutes.set(key, route);
    this.inFlightResults.track(this.routeFallbackInput(route, remainingMs));
    try {
      this.sendToDevice(connection, { ...envelope, action: 'offer', remainingMs });
    } catch {
      clearTimeout(timer);
      this.localRoutes.delete(key);
      this.inFlightResults.delete(envelope.deviceId, envelope.requestId);
      this.localToolSessions.delete(key);
      connection.inflight.delete(key);
      await this.completeBeforeDispatch(envelope, relayError('DEVICE_OFFLINE', 'Desktop tunnel closed before the request was delivered', true));
    }
  }

  private async claimLocal(connection: DeviceConnection, claim: Extract<RelayEnvelope, { type: 'tool-call-claim' }>): Promise<void> {
    if (claim.deviceId !== connection.deviceId) return;
    const key = callKey(claim.deviceId, claim.requestId);
    const route = this.localRoutes.get(key);
    if (!route || route.envelope.requestFingerprint !== claim.requestFingerprint || route.envelope.ctx?.sub !== connection.userId) return;
    const safetyMs = Math.max(MIN_DISPATCH_SAFETY_MS, Math.ceil(connection.lastHeartbeatRttMs));
    let grant: Awaited<ReturnType<RelayRequestLedger['grantExecution']>>;
    try {
      grant = await this.ledger.grantExecution(claim.deviceId, claim.requestId, claim.requestFingerprint, safetyMs);
    } catch (error) {
      this.localToolSessions.delete(key);
      console.warn('[sulla-relay] Redis unavailable during execution grant:', error instanceof Error ? error.message : String(error));
      await this.failUnstartedClaim(key, route, connection);
      return;
    }
    if (grant.kind === 'expired') {
      this.localToolSessions.delete(key);
      await this.completeBeforeDispatch(route.envelope, relayError('DEADLINE_EXCEEDED', 'Tool request lease expired before execution was authorized', true));
      this.removeLocalRoute(key, route);
      if (connection.socket.readyState === WebSocket.OPEN) {
        this.sendToDevice(connection, { type: 'tool-call', action: 'cancel', requestId: claim.requestId, deviceId: claim.deviceId });
      }
      return;
    }
    if (grant.kind === 'missing') {
      this.localToolSessions.delete(key);
      await this.failUnstartedClaim(key, route, connection);
      return;
    }
    if (grant.kind !== 'granted') {
      this.localToolSessions.delete(key);
      return;
    }
    if (this.localRoutes.get(key) !== route) {
      this.localToolSessions.delete(key);
      return;
    }
    if (route.connection !== connection) {
      route.connection.inflight.delete(key);
      this.humanWaitsFor(route.connection).delete(claim.requestId);
      connection.inflight.add(key);
      route.connection = connection;
      route.connectionId = connection.connectionId;
    }
    this.inFlightResults.ensureTracked(this.routeFallbackInput(route, grant.remainingMs));
    this.inFlightResults.markGranted(claim.deviceId, claim.requestId, grant.remainingMs);
    // Pop the transient local Twilio session token so it exists only on this ephemeral execute frame.
    const localToolSession = this.localToolSessions.get(key);
    this.localToolSessions.delete(key);
    const attachedSession = localToolSession
      && this.allowLocalToolSessionForwarding
      && route.originReplicaId === this.config.replicaId
      && this.targetPolicy.isLocalToolSessionCategory(route.envelope.category ?? '')
      ? localToolSession
      : undefined;
    if (connection.socket.readyState !== WebSocket.OPEN) return;
    this.sendToDevice(connection, {
      ...route.envelope,
      action:      'execute',
      remainingMs: grant.remainingMs,
      ...(attachedSession ? { localToolSession: attachedSession } : {}),
    });
  }

  private async failUnstartedClaim(key: string, route: LocalRoute, connection: DeviceConnection): Promise<void> {
    if (this.inFlightResults.isGranted(route.deviceId, route.envelope.requestId)) return;
    this.removeLocalRoute(key, route);
    if (connection.socket.readyState === WebSocket.OPEN) {
      this.sendToDevice(connection, {
        type: 'tool-call', action: 'cancel', requestId: route.envelope.requestId, deviceId: route.deviceId,
      });
    }
    const result: RelayToolResultEnvelope = {
      type:               'tool-result',
      requestId:          route.envelope.requestId,
      deviceId:           route.deviceId,
      requestFingerprint: route.envelope.requestFingerprint,
      resultRevision:     1,
      error:              {
        code:              'INTERNAL',
        message:           'Relay lease state was lost before tool execution started; safe to retry',
        retryable:         true,
        sideEffectUnknown: false,
      },
    };
    try {
      await this.routeResult(route.originReplicaId, result);
    } catch (error) {
      console.warn('[sulla-relay] Failed to route pre-dispatch claim error:', error instanceof Error ? error.message : String(error));
    }
  }

  private async expireLocalRoute(key: string): Promise<void> {
    const route = this.localRoutes.get(key);
    this.localToolSessions.delete(key);
    if (!route) return;
    let record: RelayRequestRecord | null = null;
    try {
      record = await this.ledger.get(route.deviceId, route.envelope.requestId);
    } catch {
      record = null;
    }
    const inFlight = this.inFlightResults.get(route.deviceId, route.envelope.requestId);
    if (!record?.executionGranted && !record?.result && !inFlight?.executionGranted && !inFlight?.hasResult) {
      await this.completeBeforeDispatch(route.envelope, relayError('DEADLINE_EXCEEDED', 'Tool request lease expired before execution was authorized', true));
    }
    this.removeLocalRoute(key, route);
    if (route.connection.socket.readyState === WebSocket.OPEN) {
      this.sendToDevice(route.connection, { type: 'tool-call', action: 'cancel', requestId: route.envelope.requestId, deviceId: route.deviceId });
    }
  }

  private removeLocalRoute(key: string, route: LocalRoute): void {
    this.localToolSessions.delete(key);
    if (this.localRoutes.get(key) !== route) return;
    clearTimeout(route.timer);
    this.localRoutes.delete(key);
    this.inFlightResults.delete(route.deviceId, route.envelope.requestId);
    route.connection.inflight.delete(key);
    this.humanWaitsFor(route.connection).delete(route.envelope.requestId);
  }

  private async completeBeforeDispatch(envelope: RelayToolCallEnvelope, error: RelayError): Promise<void> {
    const result: RelayToolResultEnvelope = {
      type: 'tool-result', requestId: envelope.requestId, deviceId: envelope.deviceId,
      requestFingerprint: envelope.requestFingerprint, resultRevision: 1, error,
    };
    let write: RelayResultWrite | null = null;
    let record: RelayRequestRecord | null = null;
    try {
      write = await this.ledger.storeResult(result);
      if (write === 'fingerprint-mismatch' || write === 'conflict') return;
      if (write !== 'missing') {
        record = await this.ledger.get(envelope.deviceId, envelope.requestId);
      }
    } catch (redisError) {
      console.warn('[sulla-relay] Redis unavailable during pre-dispatch completion:', redisError instanceof Error ? redisError.message : String(redisError));
    }
    if (record?.result) {
      await this.routeResult(record.originReplicaId, record.result);
      return;
    }
    if (envelope.originReplicaId) {
      try {
        await this.routeResult(envelope.originReplicaId, result);
      } catch (routeError) {
        console.warn('[sulla-relay] Failed to deliver pre-dispatch error after Redis state loss:', routeError instanceof Error ? routeError.message : String(routeError));
      }
    }
  }

  private async onDeviceMessage(connection: DeviceConnection, raw: string): Promise<void> {
    let envelope: RelayEnvelope;
    try { envelope = JSON.parse(raw) as RelayEnvelope } catch { return }
    if (envelope.type === 'tool-call-claim') {
      await this.claimLocal(connection, envelope);
      return;
    }
    if (envelope.type === 'tool-call-progress') {
      await this.handleDeviceProgress(connection, envelope);
      return;
    }
    if (envelope.type !== 'tool-result' || envelope.deviceId !== connection.deviceId || !envelope.requestFingerprint) return;
    await this.handleDeviceResult(connection, envelope);
  }

  private async handleDeviceResult(connection: DeviceConnection, envelope: RelayToolResultEnvelope): Promise<void> {
    const key = callKey(envelope.deviceId, envelope.requestId);
    const route = this.localRoutes.get(key);
    if (route) {
      this.inFlightResults.ensureTracked(this.routeFallbackInput(route, this.config.maxDeadlineMs));
    }
    const bounded = this.boundResult(envelope);
    let redisUnavailable = !this.isRedisReady();
    let record: RelayRequestRecord | null = null;

    if (!redisUnavailable) {
      try {
        record = await this.ledger.get(envelope.deviceId, envelope.requestId);
      } catch (error) {
        redisUnavailable = true;
        console.warn('[sulla-relay] Redis unavailable reading request record for tool result:', error instanceof Error ? error.message : String(error));
      }
    }

    if (record) {
      if (record.userId !== connection.userId) return;
      let write: RelayResultWrite | null = null;
      let saved: RelayRequestRecord | null = null;
      try {
        write = await this.ledger.storeResult(bounded);
        if (write === 'fingerprint-mismatch' || write === 'conflict') return;
        if (write !== 'missing') {
          saved = await this.ledger.get(envelope.deviceId, envelope.requestId);
        }
      } catch (error) {
        redisUnavailable = true;
        console.warn('[sulla-relay] Redis unavailable storing tool result:', error instanceof Error ? error.message : String(error));
      }

      if (saved?.result && saved.fingerprint) {
        this.inFlightResults.recordResult(saved.result, connection.userId);
        await this.deliverAndAckResult(connection, key, route, saved.originReplicaId, saved.fingerprint, saved.result, false);
        return;
      }
      if (write !== 'missing' && !redisUnavailable) return;
    }

    // Ephemeral Redis restarted (ledger record wiped) or is currently unreachable.
    // Validate strictly against the live in-memory route (userId, SHA-256 fingerprint,
    // revision monotonicity, hash conflict) before delivering the real Desktop result.
    const decision = this.inFlightResults.recordResult(bounded, connection.userId);
    if (decision.kind !== 'accepted') return;

    if (!redisUnavailable) {
      try {
        const restored = await this.ledger.restoreResult(decision.ledgerRecord, decision.result);
        if (restored === 'fingerprint-mismatch' || restored === 'conflict') return;
      } catch (error) {
        console.warn('[sulla-relay] Best-effort ledger restore failed after Redis restart:', error instanceof Error ? error.message : String(error));
      }
    }

    const delivered = await this.deliverAndAckResult(
      connection,
      key,
      route,
      decision.record.originReplicaId,
      decision.record.fingerprint,
      decision.result,
      true,
    );
    if (delivered) {
      console.warn(`[sulla-relay] Delivered in-flight result for ${ envelope.requestId } via local route fallback after Redis state loss`);
    }
  }

  private async deliverAndAckResult(
    connection: DeviceConnection,
    key: string,
    route: LocalRoute | undefined,
    originReplicaId: string,
    fingerprint: string,
    result: RelayToolResultEnvelope,
    requireCrossReplicaDelivery: boolean,
  ): Promise<boolean> {
    if (originReplicaId === this.config.replicaId) {
      this.finishHttp(result);
    } else {
      let receivers = 0;
      try {
        receivers = await this.publish(originReplicaId, { kind: 'result', envelope: result });
      } catch (error) {
        console.warn('[sulla-relay] Cross-replica result publish failed; waiting for Desktop outbox retry:', error instanceof Error ? error.message : String(error));
        return false;
      }
      if (requireCrossReplicaDelivery && receivers === 0) {
        console.warn(`[sulla-relay] Origin replica ${ originReplicaId } not yet subscribed after Redis restart; waiting for Desktop outbox retry`);
        return false;
      }
    }

    if (connection.socket.readyState === WebSocket.OPEN) {
      this.sendToDevice(connection, {
        type:               'tool-result-ack',
        requestId:          result.requestId,
        deviceId:           result.deviceId,
        requestFingerprint: fingerprint,
        resultRevision:     result.resultRevision ?? 1,
      });
    }
    if (!result.provisional) {
      connection.inflight.delete(key);
      this.humanWaitsFor(connection).delete(result.requestId);
      if (route) this.removeLocalRoute(key, route);
    }
    return true;
  }

  private isRedisReady(): boolean {
    return this.redis.status === undefined || this.redis.status === 'ready';
  }

  private routeFallbackInput(route: LocalRoute, fallbackDeadlineMs: number): TrackedInFlightRouteInput {
    const pending = this.pendingHttp.get(callKey(route.deviceId, route.envelope.requestId));
    return {
      deviceId:        route.deviceId,
      requestId:       route.envelope.requestId,
      userId:          route.envelope.ctx?.sub ?? route.connection.userId,
      originReplicaId: route.originReplicaId,
      category:        route.envelope.category ?? '',
      tool:            route.envelope.tool ?? '',
      fingerprint:     route.envelope.requestFingerprint ?? '',
      deadlineMs:      pending?.deadlineMs ?? fallbackDeadlineMs,
      createdAt:       this.clock(),
    };
  }

  private async handleDeviceProgress(connection: DeviceConnection, envelope: RelayToolCallProgressEnvelope): Promise<void> {
    if (envelope.deviceId !== connection.deviceId || !envelope.requestId || !envelope.requestFingerprint) return;
    if (envelope.state !== 'started' && envelope.state !== 'heartbeat' && envelope.state !== 'resumed') return;
    const key = callKey(envelope.deviceId, envelope.requestId);
    const route = this.localRoutes.get(key);
    if (!route || route.envelope.requestFingerprint !== envelope.requestFingerprint || route.envelope.ctx?.sub !== connection.userId) {
      return;
    }
    const isLocalOrigin = route.originReplicaId === this.config.replicaId;
    const pending = isLocalOrigin ? this.pendingHttp.get(key) : undefined;
    if (isLocalOrigin && (!pending || pending.fingerprint !== envelope.requestFingerprint || pending.deadline.isDone)) {
      return;
    }
    if (route.connection !== connection) {
      route.connection.inflight.delete(key);
      this.humanWaitsFor(route.connection).delete(envelope.requestId);
      connection.inflight.add(key);
      route.connection = connection;
      route.connectionId = connection.connectionId;
    }

    const activeWaits = this.humanWaitsFor(connection);
    const maxTotalTtlMs = this.maxHumanWaitMs + RESULT_RETENTION_MS;

    if (envelope.state === 'started') {
      const alreadyTracked = activeWaits.has(envelope.requestId);
      if (!alreadyTracked && activeWaits.size >= this.maxHumanWaitPerDevice) {
        await this.rejectHumanWaitBackpressure(key, route, envelope.requestId, envelope.deviceId);
        return;
      }
      activeWaits.add(envelope.requestId);
      const extended = await this.ledger.extendForHumanWait(
        envelope.deviceId,
        envelope.requestId,
        envelope.requestFingerprint,
        HUMAN_WAIT_IDLE_LIMIT_MS + RESULT_RETENTION_MS,
        maxTotalTtlMs,
      );
      if (!extended || this.localRoutes.get(key) !== route
        || (isLocalOrigin && (this.pendingHttp.get(key) !== pending || pending?.deadline.isDone))) {
        if (!alreadyTracked) activeWaits.delete(envelope.requestId);
        return;
      }
      if (pending) {
        pending.stream.enterHumanWait();
        pending.deadline.enterHumanWait();
        if (pending.deadline.isDone) return;
      }
      this.rearmBoundedLocalRouteTimer(key, route, HUMAN_WAIT_IDLE_LIMIT_MS + RESULT_RETENTION_MS);
      if (!isLocalOrigin) await this.publish(route.originReplicaId, { kind: 'progress', envelope });
      return;
    }

    if (envelope.state === 'heartbeat') {
      const alreadyTracked = activeWaits.has(envelope.requestId);
      if (!alreadyTracked) {
        if (activeWaits.size >= this.maxHumanWaitPerDevice) {
          await this.rejectHumanWaitBackpressure(key, route, envelope.requestId, envelope.deviceId);
          return;
        }
        activeWaits.add(envelope.requestId);
      }
      const extended = await this.ledger.extendForHumanWait(
        envelope.deviceId,
        envelope.requestId,
        envelope.requestFingerprint,
        HUMAN_WAIT_IDLE_LIMIT_MS + RESULT_RETENTION_MS,
        maxTotalTtlMs,
      );
      if (!extended || this.localRoutes.get(key) !== route
        || (isLocalOrigin && (this.pendingHttp.get(key) !== pending || pending?.deadline.isDone))) {
        if (!alreadyTracked) activeWaits.delete(envelope.requestId);
        return;
      }
      if (pending) {
        pending.stream.enterHumanWait();
        if (pending.deadline.isWaitingOnHuman) pending.deadline.heartbeat();
        else pending.deadline.enterHumanWait();
        if (pending.deadline.isDone) return;
      }
      this.rearmBoundedLocalRouteTimer(key, route, HUMAN_WAIT_IDLE_LIMIT_MS + RESULT_RETENTION_MS);
      if (!isLocalOrigin) await this.publish(route.originReplicaId, { kind: 'progress', envelope });
      return;
    }

    // state === 'resumed'
    activeWaits.delete(envelope.requestId);
    if (pending) {
      // Keep emitting HTTP whitespace heartbeats after resume until sendResult() completes (MF-3).
      const postResumeBudgetMs = pending.deadline.resumeFromHumanWait();
      this.rearmExactLocalRouteTimer(key, route, postResumeBudgetMs + RESULT_GRACE_MS + RESULT_RETENTION_MS);
      try {
        await this.ledger.extendForHumanWait(
          envelope.deviceId,
          envelope.requestId,
          envelope.requestFingerprint,
          postResumeBudgetMs + RESULT_RETENTION_MS,
          maxTotalTtlMs,
        );
      } catch (error) {
        console.warn('[sulla-relay] Failed to extend ledger TTL on human-wait resume:', error instanceof Error ? error.message : String(error));
      }
      return;
    }
    let record: RelayRequestRecord | null = null;
    try {
      record = await this.ledger.getForIdentity(envelope.deviceId, envelope.requestId, envelope.requestFingerprint);
    } catch (error) {
      console.warn('[sulla-relay] Redis unavailable reading ledger on cross-replica human-wait resume:', error instanceof Error ? error.message : String(error));
    }
    if (this.localRoutes.get(key) !== route) return;
    const inFlight = this.inFlightResults.get(envelope.deviceId, envelope.requestId);
    const fallbackBudgetMs = Math.min(record?.deadlineMs ?? inFlight?.deadlineMs ?? this.config.maxDeadlineMs, this.config.maxDeadlineMs);
    this.rearmExactLocalRouteTimer(key, route, fallbackBudgetMs + RESULT_GRACE_MS + RESULT_RETENTION_MS);
    try {
      await this.ledger.extendForHumanWait(
        envelope.deviceId,
        envelope.requestId,
        envelope.requestFingerprint,
        fallbackBudgetMs + RESULT_RETENTION_MS,
        maxTotalTtlMs,
      );
    } catch (error) {
      console.warn('[sulla-relay] Failed to extend ledger TTL on cross-replica human-wait resume:', error instanceof Error ? error.message : String(error));
    }
    await this.publish(route.originReplicaId, { kind: 'progress', envelope });
  }

  private applyBusProgress(envelope: RelayToolCallProgressEnvelope): void {
    const key = callKey(envelope.deviceId, envelope.requestId);
    const pending = this.pendingHttp.get(key);
    if (!pending || pending.fingerprint !== envelope.requestFingerprint || pending.deadline.isDone) return;
    if (envelope.state === 'started') {
      pending.stream.enterHumanWait();
      pending.deadline.enterHumanWait();
    } else if (envelope.state === 'heartbeat') {
      pending.stream.enterHumanWait();
      if (pending.deadline.isWaitingOnHuman) pending.deadline.heartbeat();
      else pending.deadline.enterHumanWait();
    } else if (envelope.state === 'resumed') {
      pending.deadline.resumeFromHumanWait();
    }
  }

  private async rejectHumanWaitBackpressure(
    key: string,
    route: LocalRoute,
    requestId: string,
    deviceId: string,
  ): Promise<void> {
    const error = relayError('BACKPRESSURE', 'Too many concurrent human approval waits on this device', true);
    const pending = this.pendingHttp.get(key);
    if (pending) {
      this.pendingHttp.delete(key);
      pending.deadline.dispose();
      pending.stream.sendResult(503, { error });
    } else if (route.originReplicaId !== this.config.replicaId) {
      await this.routeResult(route.originReplicaId, {
        type: 'tool-result', requestId, deviceId,
        requestFingerprint: route.envelope.requestFingerprint, resultRevision: 1, error,
      });
    }
    this.cancelLocal(requestId, deviceId);
  }

  private rearmBoundedLocalRouteTimer(key: string, route: LocalRoute, requestedMs: number): void {
    const startedAt = route.startedAt ?? performance.now();
    const elapsedMs = Math.max(0, performance.now() - startedAt);
    const maxRemainingMs = Math.max(0, (this.maxHumanWaitMs + RESULT_RETENTION_MS) - elapsedMs);
    this.rearmExactLocalRouteTimer(key, route, Math.min(Math.max(0, requestedMs), maxRemainingMs));
  }

  private rearmExactLocalRouteTimer(key: string, route: LocalRoute, delayMs: number): void {
    clearTimeout(route.timer);
    route.timer = setTimeout(() => {
      this.expireLocalRoute(key).catch(error => console.error('[sulla-relay] Route expiry failed:', error));
    }, Math.max(0, delayMs));
  }

  private humanWaitsFor(connection: DeviceConnection): Set<string> {
    connection.activeHumanWaits ??= new Set();
    return connection.activeHumanWaits;
  }

  private clearDeviceLocalToolSessions(deviceId: string): void {
    const prefix = `${ deviceId }\0`;
    for (const key of this.localToolSessions.keys()) {
      if (key.startsWith(prefix)) this.localToolSessions.delete(key);
    }
  }

  private boundResult(envelope: RelayToolResultEnvelope): RelayToolResultEnvelope {
    if (Buffer.byteLength(JSON.stringify(envelope), 'utf8') <= RELAY_TOOL_RESULT_MAX_BYTES) return envelope;
    return {
      type: 'tool-result', requestId: envelope.requestId, deviceId: envelope.deviceId,
      requestFingerprint: envelope.requestFingerprint, resultRevision: envelope.resultRevision,
      ...(envelope.provisional ? { provisional: true } : {}), ...(envelope.late ? { late: true } : {}),
      error: relayError('RESULT_TOO_LARGE', `Tool result exceeds the ${ RELAY_TOOL_RESULT_MAX_BYTES} byte per-result limit`),
    };
  }

  private async routeResult(originReplicaId: string, envelope: RelayToolResultEnvelope): Promise<void> {
    if (originReplicaId === this.config.replicaId) this.finishHttp(envelope);
    else await this.publish(originReplicaId, { kind: 'result', envelope });
  }

  private resultStatusCode(envelope: RelayToolResultEnvelope): number {
    return envelope.error?.code === 'FORBIDDEN'
      ? 403
      : envelope.error?.code === 'DEVICE_OFFLINE'
        ? 503
        : envelope.error?.code === 'BACKPRESSURE'
          ? 429
          : envelope.error?.code === 'DEADLINE_EXCEEDED' ? 504
            : envelope.error?.code === 'REQUEST_IN_PROGRESS' ? 202
              : envelope.error?.code === 'RESULT_TOO_LARGE' ? 413
                : envelope.error ? 500 : 200;
  }

  private resultBody(envelope: RelayToolResultEnvelope): unknown {
    return envelope.error ? { error: envelope.error } : { result: envelope.result };
  }

  private sendResultResponse(response: ServerResponse, envelope: RelayToolResultEnvelope): void {
    sendJson(response, this.resultStatusCode(envelope), this.resultBody(envelope));
  }

  private finishHttp(envelope: RelayToolResultEnvelope): void {
    const key = callKey(envelope.deviceId, envelope.requestId);
    const pending = this.pendingHttp.get(key);
    if (!pending) return;
    this.pendingHttp.delete(key);
    pending.deadline.complete();
    pending.stream.sendResult(this.resultStatusCode(envelope), this.resultBody(envelope));
  }

  private async timeoutRequest(key: string): Promise<void> {
    const pending = this.pendingHttp.get(key);
    if (!pending) return;
    this.pendingHttp.delete(key);
    this.localToolSessions.delete(key);
    pending.deadline.dispose();
    const elapsedMs = Math.max(0, Math.round(performance.now() - pending.startedAt));
    const details = new ToolDeadlinePolicy().timeoutDetails(
      `${ pending.category }/${ pending.tool }`, pending.deadlineMs, elapsedMs, pending.operationTypes);
    pending.stream.sendResult(504, {
      error: { ...relayError('DEADLINE_EXCEEDED', 'Desktop tool call deadline exceeded', true), details },
    });
    // Do not cancel here: the result may still arrive after an interrupted/ambiguous write.
    // The Desktop owns its deadline abort, and the relay keeps the request route for retrieval.
  }

  private async timeoutHumanWait(key: string, reason: RelayHumanWaitTimeoutReason): Promise<void> {
    const pending = this.pendingHttp.get(key);
    if (!pending) return;
    this.pendingHttp.delete(key);
    this.localToolSessions.delete(key);
    pending.deadline.dispose();
    const message = reason === 'hard_cap'
      ? 'Desktop tool call exceeded the maximum human approval wait duration'
      : 'Desktop stopped sending human approval wait heartbeats';
    pending.stream.sendResult(504, {
      error: {
        code:              'DEADLINE_EXCEEDED' as const,
        message,
        retryable:         false,
        sideEffectUnknown: true,
      },
    });
    await this.publishOrCancelLocal(pending.ownerReplicaId, pending.requestId, pending.deviceId);
  }

  private async cancelRequest(key: string): Promise<void> {
    const pending = this.pendingHttp.get(key);
    if (!pending) return;
    this.pendingHttp.delete(key);
    pending.deadline.dispose();
    pending.stream.dispose();
    this.localToolSessions.delete(key);
    await this.publishOrCancelLocal(pending.ownerReplicaId, pending.requestId, pending.deviceId);
  }

  private async publishOrCancelLocal(ownerReplicaId: string, requestId: string, deviceId: string): Promise<void> {
    if (ownerReplicaId === this.config.replicaId) this.cancelLocal(requestId, deviceId);
    else await this.publish(ownerReplicaId, { kind: 'cancel', requestId, deviceId });
  }

  private cancelLocal(requestId: string, deviceId: string): void {
    const key = callKey(deviceId, requestId);
    this.localToolSessions.delete(key);
    const route = this.localRoutes.get(key);
    if (route) this.removeLocalRoute(key, route);
    const connection = this.devices.get(deviceId);
    if (connection) {
      this.humanWaitsFor(connection).delete(requestId);
      if (connection.socket.readyState === WebSocket.OPEN) {
        this.sendToDevice(connection, { type: 'tool-call', action: 'cancel', requestId, deviceId });
      }
    }
  }

  private sendToDevice(connection: DeviceConnection, envelope: RelayEnvelope): void {
    if (connection.socket.readyState !== WebSocket.OPEN) throw new Error('Desktop relay socket is not open');
    connection.socket.send(JSON.stringify(envelope));
  }

  private async publish(replicaId: string, message: BusMessage): Promise<number> {
    return await this.redis.publish(replicaChannel(replicaId), JSON.stringify(message));
  }

  private async onBusMessage(raw: string): Promise<void> {
    let message: BusMessage;
    try { message = JSON.parse(raw) as BusMessage } catch { return }
    if (message.kind === 'call') await this.dispatchLocal(message.envelope);
    else if (message.kind === 'progress') this.applyBusProgress(message.envelope);
    else if (message.kind === 'result') this.finishHttp(message.envelope);
    else this.cancelLocal(message.requestId, message.deviceId);
  }
}
