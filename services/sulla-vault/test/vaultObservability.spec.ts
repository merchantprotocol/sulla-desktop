// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import type { RequestOptions as HttpsRequestOptions } from 'node:https';
import { gzipSync } from 'node:zlib';

import type { ClientRequest, IncomingMessage } from 'node:http';
import type pg from 'pg';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { VaultConfig } from '../src/config.js';
import type { BrokerExecuteRequest } from '../src/contracts.js';
import { DatabaseOutageLog } from '../src/database/DatabaseOutageLog.js';
import { DatabaseReadiness } from '../src/database/DatabaseReadiness.js';
import { VaultDatabaseConnector } from '../src/database/VaultDatabaseConnector.js';
import type { VaultDatabaseErrorClassifier } from '../src/database/VaultDatabaseErrorClassifier.js';
import type { DatabaseQueryTiming } from '../src/db.js';
import { BrokerStreamSender } from '../src/localAuthority/BrokerStreamSender.js';
import { UpstreamHttpClient, type UpstreamHttpRequestFactory } from '../src/localAuthority/UpstreamHttpClient.js';
import type { LocalAuthorityHost } from '../src/localAuthority/LocalAuthorityHost.js';
import type { BrokerStreamSink, PreparedBrokerRequest } from '../src/localAuthority/LocalAuthorityTypes.js';
import { CallTimeline, VaultCallMetrics } from '../src/observability/CallTimeline.js';
import { VaultVitals } from '../src/observability/VaultVitals.js';
import { AdmissionController } from '../src/http/AdmissionController.js';

class SyntheticSaturatedPool extends EventEmitter {
  totalCount = 1;
  idleCount = 0;
  waitingCount = 0;
  private occupied = false;
  private readonly waiters: (() => void)[] = [];

  async query(): Promise<{ rows: []; rowCount: number }> { return { rows: [], rowCount: 1 }; }

  async connect(): Promise<pg.PoolClient> {
    if (!this.occupied) {
      this.occupied = true;
      return this.createClient();
    }
    this.waitingCount++;
    return new Promise(resolve => this.waiters.push(() => {
      this.waitingCount--;
      this.occupied = true;
      resolve(this.createClient());
    }));
  }

  async end(): Promise<void> {}

  private createClient(): pg.PoolClient {
    return {
      query: async() => {
        await new Promise(resolve => setTimeout(resolve, 5));
        return { rows: [], rowCount: 1 };
      },
      release: () => {
        this.occupied = false;
        this.waiters.shift()?.();
      },
    } as unknown as pg.PoolClient;
  }
}

class SyntheticClientRequest extends EventEmitter {
  readonly reusedSocket = true;
  write(): boolean { return true; }
  end(): this { this.emit('finish'); return this; }
  destroy(error?: Error): this { if (error) this.emit('error', error); return this; }
}

class SyntheticRequestFactory implements UpstreamHttpRequestFactory {
  readonly clientRequest = new SyntheticClientRequest();

  constructor(
    private readonly response: IncomingMessage,
    private readonly socketWaitMs: number,
    private readonly chunks: readonly Buffer[] = [],
  ) {}

  requestOptions?: HttpsRequestOptions;

  request(options: HttpsRequestOptions, callback: (response: IncomingMessage) => void): ClientRequest {
    this.requestOptions = options;
    setTimeout(() => {
      this.clientRequest.emit('socket', new EventEmitter());
      callback(this.response);
      for (const chunk of this.chunks) this.response.emit('data', chunk);
      this.response.emit('end');
    }, this.socketWaitMs);
    return this.clientRequest as unknown as ClientRequest;
  }
}

interface SyntheticStreamResult {
  responseHeaders?: Record<string, string | string[]>;
  output: Buffer;
  destroyError?: Error;
  upstreamRequestHeaders?: Record<string, string>;
  status?: number;
}

interface SyntheticStreamRequest {
  operation?: BrokerExecuteRequest['operation'];
  path?: string;
  accept?: string;
}

class SyntheticStreamHarness {
  readonly result: SyntheticStreamResult = { output: Buffer.alloc(0) };
  private readonly request = new EventEmitter() as ClientRequest;
  private readonly response: IncomingMessage;
  private requestDestroyed = false;
  private onRequestError?: (request: ClientRequest, error: Error) => void;
  private chunks: readonly Buffer[];

  constructor(
    private readonly statusCode: number,
    responseHeaders: IncomingMessage['headers'],
    chunks: readonly Buffer[],
  ) {
    this.chunks = chunks;
    this.response = new SyntheticIncomingMessage(statusCode, responseHeaders, this.chunks) as unknown as IncomingMessage;
    Object.assign(this.request, {
      destroy: (error?: Error) => {
        if (error && !this.requestDestroyed) {
          this.requestDestroyed = true;
          setImmediate(() => this.onRequestError?.(this.request, error));
        }
        return this.request;
      },
    });
  }

  async send(
    responseType: 'stream' | 'binary-stream' = 'stream',
    request: SyntheticStreamRequest = {},
  ): Promise<SyntheticStreamResult> {
    const target = Object.assign(new URL(request.path ?? '/v1', 'https://synthetic.example'), {
      pinnedAddress: '203.0.113.12', pinnedFamily: 4 as const,
    });
    const host = {
      generation: 4,
      inFlight: new Set<ClientRequest>(),
      requireGeneration: () => undefined,
      brokerRedirectPolicy: { allowsGitHubLogRedirect: () => false },
      parts: {
        brokerRequests: {
          assertPreparedCredentialContextCurrent: () => undefined,
          assertPreparedCredentialAuthorityAndProfileCurrent: () => undefined,
        },
        upstream: {
          openUpstream: (_target: unknown, options: { headers: Record<string, string> }, hooks: {
            onRequest(request: ClientRequest): void;
            onResponse(request: ClientRequest, response: IncomingMessage): void;
            onError(request: ClientRequest, error: Error): void;
          }) => {
            this.result.upstreamRequestHeaders = options.headers;
            this.onRequestError = hooks.onError;
            hooks.onRequest(this.request);
            hooks.onResponse(this.request, this.response);
          },
        },
      },
    } as unknown as LocalAuthorityHost;
    const prepared = {
      target,
      headers: { 'accept-encoding': 'gzip', ...(request.accept ? { accept: request.accept } : {}) },
      body: undefined,
      generation: 4,
      maxRequestBytes: 1024,
    } as PreparedBrokerRequest;
    const output: Buffer[] = [];
    const sink: BrokerStreamSink = {
      start: (status, headers) => { this.result.status = status; this.result.responseHeaders = headers; },
      write: chunk => { output.push(Buffer.from(chunk)); return true; },
      onceDrain: () => undefined,
      end: () => undefined,
      destroy: error => { this.result.destroyError = error; },
      onAbort: () => undefined,
    };

    try {
      await new BrokerStreamSender(host).sendStream(prepared, {
        operation: request.operation ?? 'provider.cli', method: 'POST', ref: { integrationId: 'synthetic' }, responseType,
      } as BrokerExecuteRequest, sink);
    } catch (error) {
      this.result.destroyError = error as Error;
    }
    this.result.output = Buffer.concat(output);
    return this.result;
  }
}

class SyntheticIncomingMessage extends Readable {
  private chunkIndex = 0;

  constructor(
    public readonly statusCode: number,
    public readonly headers: IncomingMessage['headers'],
    private readonly chunks: readonly Buffer[],
  ) {
    super({ highWaterMark: 16 * 1024 });
  }

  _read(): void {
    if (this.chunkIndex < this.chunks.length) {
      this.push(this.chunks[this.chunkIndex++]);
      return;
    }
    this.push(null);
  }
}

describe('vault call observability', () => {
  const vitals: VaultVitals[] = [];
  afterEach(() => { for (const sampler of vitals.splice(0)) sampler.stop(); });

  it('labels the Node request dispatch interval and marks pre-dispatch queue time unobserved', () => {
    // risk: latency diagnosis — do not mislabel handler dispatch as kernel or JavaScript pre-dispatch queue time.
    const metrics = new VaultCallMetrics();
    const lines: string[] = [];
    let now = 20;
    const timeline = new CallTimeline('synthetic', false, 5, metrics, line => lines.push(line), () => now);
    now = 40;
    timeline.finish(200);
    const payload = JSON.parse(lines[0].slice('[VaultCallTiming] '.length)) as Record<string, number>;
    expect(payload.nodeRequestDispatchMs).toBe(15);
    expect(payload.preDispatchQueueMs).toBeNull();
    expect(payload.eventLoopLagProxy).toBe('VaultVitals.windowed_p50_p99_max');
    expect(payload.totalMs).toBe(35);
  });

  it('reports the request-to-socket-assignment interval separately from upstream header wait', async() => {
    // risk: latency diagnosis — do not imply socket assignment is exclusively Agent queue time.
    const response = Object.assign(new EventEmitter() as IncomingMessage, { statusCode: 200, headers: {} });
    const factory = new SyntheticRequestFactory(response, 15);
    const host = {
      generation: 4,
      inFlight: new Set<ClientRequest>(),
      requireGeneration: () => undefined,
    } as unknown as LocalAuthorityHost;
    const timelineLines: string[] = [];
    const timeline = new CallTimeline('synthetic-agent-wait', false, undefined, new VaultCallMetrics(), line => timelineLines.push(line));
    const target = Object.assign(new URL('https://synthetic.example/v1'), {
      pinnedAddress: '203.0.113.12', pinnedFamily: 4 as const,
    });
    const completed = new Promise<void>((resolve, reject) => {
      new UpstreamHttpClient(host, undefined, undefined, factory).openUpstream(target, {
        operation: 'synthetic', method: 'GET', headers: {}, generation: 4,
        failureMessage: 'synthetic failure',
        timeline,
      }, {
        onRequest: () => undefined,
        onResponse: () => resolve(),
        onError: (_request, error) => reject(error),
      });
    });
    await completed;
    expect(factory.requestOptions?.timeout).toBeUndefined();
    timeline.finish(200);

    const payload = JSON.parse(timelineLines[0].slice('[VaultCallTiming] '.length)) as {
      upstreamSocketAssignmentMs: number;
      upstreamSocketAssignmentOutcomes: unknown;
      upstreamHeadersMs: number;
    };
    expect(payload.upstreamSocketAssignmentMs).toBeGreaterThanOrEqual(10);
    expect(payload.upstreamSocketAssignmentOutcomes).toEqual([{ attempt: 1, outcome: 'assigned' }]);
    expect(payload.upstreamHeadersMs).toBeLessThan(payload.upstreamSocketAssignmentMs);
  });

  it('keeps socket-assignment outcomes distinct across retried requests', () => {
    // risk: latency diagnosis — a successful retry must not be represented by the first attempt's failed outcome.
    const lines: string[] = [];
    const timeline = new CallTimeline('synthetic-retry', false, undefined, new VaultCallMetrics(), line => lines.push(line));
    timeline.recordUpstreamSocketAssignment(12, 'failed_before_assignment', 1);
    timeline.recordUpstreamSocketAssignment(4, 'assigned', 2);
    timeline.finish(200);

    const payload = JSON.parse(lines[0].slice('[VaultCallTiming] '.length)) as Record<string, unknown>;
    expect(payload.upstreamSocketAssignmentMs).toBe(16);
    expect(payload.upstreamSocketAssignmentOutcomes).toEqual([
      { attempt: 1, outcome: 'failed_before_assignment' },
      { attempt: 2, outcome: 'assigned' },
    ]);
  });

  it('passes token-like values in buffered JSON responses larger than 5 MiB unchanged', async() => {
    // risk: response integrity and FULL ACCESS readback — large JSON must not be inspected, capped, or scrubbed.
    const marker = 'SYNTHETIC_BUFFERED_JSON_TOKEN_82e1';
    const body = Buffer.from(JSON.stringify({ token: marker, nested: { api_key: marker }, filler: 'x'.repeat(5 * 1024 * 1024) }));
    expect(body.byteLength).toBeGreaterThan(5 * 1024 * 1024);
    const response = Object.assign(new EventEmitter(), {
      statusCode: 200,
      headers: {
        'content-type': 'application/json',
        'content-length': String(body.byteLength),
        'x-synthetic-token': marker,
      },
      pause: () => undefined,
      resume: () => undefined,
      destroy: () => undefined,
    }) as unknown as IncomingMessage;
    const host = {
      generation: 1,
      inFlight: new Set<ClientRequest>(),
      requireGeneration: () => undefined,
    } as unknown as LocalAuthorityHost;
    const target = Object.assign(new URL('https://synthetic.example/v1'), {
      pinnedAddress: '203.0.113.12', pinnedFamily: 4 as const,
    });
    const markerOffset = body.indexOf(Buffer.from(marker));
    const factory = new SyntheticRequestFactory(response, 0, [body.subarray(0, markerOffset + 8), body.subarray(markerOffset + 8)]);
    const result = await new UpstreamHttpClient(host, undefined, undefined, factory).send(
      target, 'GET', {}, undefined, 'json', 1,
    );

    expect(result.body).toEqual(JSON.parse(body.toString('utf8')));
    expect(JSON.stringify(result.body)).toContain(marker);
    expect(result.headers).toMatchObject({ 'content-length': String(body.byteLength), 'x-synthetic-token': marker });
  });

  it('honors compressed buffered responses requested by the caller', async() => {
    // risk: response integrity — compressed upstream bodies must not be forced to identity or decoded by the Vault.
    const compressed = gzipSync(Buffer.from('{"token":"SYNTHETIC_COMPRESSED_TOKEN_82e1"}'));
    const response = Object.assign(new EventEmitter(), {
      statusCode: 200,
      headers: {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        'content-length': String(compressed.byteLength),
      },
      pause: () => undefined,
      resume: () => undefined,
      destroy: () => undefined,
    }) as unknown as IncomingMessage;
    const host = {
      generation: 1,
      inFlight: new Set<ClientRequest>(),
      requireGeneration: () => undefined,
    } as unknown as LocalAuthorityHost;
    const target = Object.assign(new URL('https://synthetic.example/v1'), {
      pinnedAddress: '203.0.113.12', pinnedFamily: 4 as const,
    });
    const factory = new SyntheticRequestFactory(response, 0, [compressed]);
    const result = await new UpstreamHttpClient(host, undefined, undefined, factory).send(
      target, 'GET', { 'accept-encoding': 'gzip' }, undefined, 'base64', 1,
    );

    expect(factory.requestOptions?.headers).toMatchObject({ 'accept-encoding': 'gzip' });
    expect(result.headers).toMatchObject({ 'content-encoding': 'gzip', 'content-length': String(compressed.byteLength) });
    expect(Buffer.from(result.body as string, 'base64')).toEqual(compressed);
  });

  it.each([204, 200])('returns an empty JSON response body with status %s', async(status) => {
    // risk: response integrity — empty upstream bodies remain empty instead of being treated as malformed JSON.
    const response = Object.assign(new EventEmitter(), {
      statusCode: status,
      headers: { 'content-type': 'application/json', 'content-length': '0' },
      pause: () => undefined,
      resume: () => undefined,
      destroy: () => undefined,
    }) as unknown as IncomingMessage;
    const host = {
      generation: 1,
      inFlight: new Set<ClientRequest>(),
      requireGeneration: () => undefined,
    } as unknown as LocalAuthorityHost;
    const target = Object.assign(new URL('https://synthetic.example/v1'), {
      pinnedAddress: '203.0.113.12', pinnedFamily: 4 as const,
    });
    const factory = new SyntheticRequestFactory(response, 0, []);
    const result = await new UpstreamHttpClient(host, undefined, undefined, factory).send(
      target, 'DELETE', {}, undefined, 'json', 1,
    );

    expect(result.status).toBe(status);
    expect(result.body).toBe('');
  });

  it('passes a gzip stream and its structural headers through byte-for-byte', async() => {
    // risk: availability/data integrity — compressed provider streams must reach clients intact.
    const compressedBody = gzipSync(Buffer.from('{"content":"synthetic compressed response"}'));
    let upstreamHeaders: Record<string, string> | undefined;
    const upstreamRequest = Object.assign(new EventEmitter(), { destroy: () => upstreamRequest }) as unknown as ClientRequest;
    const upstreamResponse = new SyntheticIncomingMessage(200, {
      'content-type': 'application/json',
      'content-encoding': 'gzip',
      'content-length': String(compressedBody.byteLength),
    }, [compressedBody]) as unknown as IncomingMessage;

    const host = {
      generation: 4,
      inFlight: new Set<ClientRequest>(),
      requireGeneration: () => undefined,
      brokerRedirectPolicy: { allowsGitHubLogRedirect: () => false },
      parts: {
        brokerRequests: {
          assertPreparedCredentialContextCurrent: () => undefined,
          assertPreparedCredentialAuthorityAndProfileCurrent: () => undefined,
        },
        upstream: {
          openUpstream: (_target: unknown, options: { headers: Record<string, string> }, hooks: {
            onRequest(request: ClientRequest): void;
            onResponse(request: ClientRequest, response: IncomingMessage): void;
          }) => {
            upstreamHeaders = options.headers;
            hooks.onRequest(upstreamRequest);
            hooks.onResponse(upstreamRequest, upstreamResponse);
          },
        },
      },
    } as unknown as LocalAuthorityHost;
    const sender = new BrokerStreamSender(host);
    const target = Object.assign(new URL('https://synthetic.example/v1'), {
      pinnedAddress: '203.0.113.12', pinnedFamily: 4 as const,
    });
    const prepared = {
      target,
      headers: { 'accept-encoding': 'gzip' },
      body: undefined,
      generation: 4,
      maxRequestBytes: 1024,
    } as PreparedBrokerRequest;
    const outputChunks: Buffer[] = [];
    let responseHeaders: Record<string, string | string[]> | undefined;
    const sink: BrokerStreamSink = {
      start: (_status, headers) => { responseHeaders = headers; },
      write: chunk => { outputChunks.push(Buffer.from(chunk)); return true; },
      onceDrain: () => undefined,
      end: () => undefined,
      destroy: error => { throw error; },
      onAbort: () => undefined,
    };

    await sender.sendStream(prepared, {
      operation: 'catalog.http', method: 'GET', ref: { integrationId: 'synthetic' },
    } as BrokerExecuteRequest, sink);

    expect(upstreamHeaders?.['accept-encoding']).toBe('gzip');
    expect(responseHeaders).toMatchObject({
      'content-encoding': 'gzip',
      'content-length': String(compressedBody.byteLength),
    });
    expect(Buffer.concat(outputChunks)).toEqual(compressedBody);
  });

  it('passes a token-like SSE body larger than the old stream cap unchanged', async() => {
    // risk: response integrity and FULL ACCESS readback — streams must be unscanned and unbounded by response size.
    const marker = 'SYNTHETIC_SSE_TOKEN_82e1';
    const prefix = Buffer.from(`event: message\ndata: ${ marker }\n\n`);
    const filler = Buffer.alloc(26 * 1024 * 1024, 0x61);
    const body = Buffer.concat([prefix, filler]);
    const result = await new SyntheticStreamHarness(200, { 'content-type': 'text/event-stream' }, [
      body.subarray(0, 17), body.subarray(17, prefix.length + 4), body.subarray(prefix.length + 4),
    ]).send('stream');

    expect(result.destroyError).toBeUndefined();
    expect(result.status).toBe(200);
    expect(result.output.equals(body)).toBe(true);
  });

  it('passes token-like bytes in Git smart-HTTP responses unchanged', async() => {
    // risk: response integrity and Git transport availability — opaque pack data must reach callers byte-for-byte.
    const marker = Buffer.from('SYNTHETIC_GIT_TOKEN_82e1');
    const pack = Buffer.concat([Buffer.from('0008NAK\nPACK'), Buffer.from([0xff, 0xfe, 0x00, 0x80]), marker, Buffer.alloc(4096, 0x5a)]);
    const result = await new SyntheticStreamHarness(200, { 'content-type': 'application/x-git-upload-pack-result' }, [
      pack.subarray(0, 7), pack.subarray(7, 31), pack.subarray(31),
    ]).send('binary-stream', { operation: 'github.git', path: '/owner/repo.git/git-upload-pack' });

    expect(result.destroyError).toBeUndefined();
    expect(result.status).toBe(200);
    expect(result.output.equals(pack)).toBe(true);
  });

  it('measures connection-pool wait separately from the query while saturated', async() => {
    // risk: latency diagnosis — pool queueing must not be mistaken for SQL execution time.
    const pool = new SyntheticSaturatedPool();
    const classifier = { isTransient: () => false, describe: () => 'synthetic' } as unknown as VaultDatabaseErrorClassifier;
    const logger = { warn: vi.fn() };
    const connector = new VaultDatabaseConnector(
      new DatabaseOutageLog(classifier, () => Date.now(), logger),
      new DatabaseReadiness(classifier, async() => undefined, logger),
      () => pool as unknown as pg.Pool,
    );
    const database = await connector.connect({ databaseUrl: 'postgres://synthetic/test' } as VaultConfig);
    const blocker = await pool.connect();
    let poolWaitMs = 0;
    let queryMs = 0;
    const timing: DatabaseQueryTiming = {
      onPoolWait: elapsed => { poolWaitMs = elapsed; },
      onQuery: elapsed => { queryMs = elapsed; },
    };

    const query = database.withPoolQuery!((client) => client.query('SELECT synthetic'), timing);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(pool.waitingCount).toBe(1);
    blocker.release();
    await query;

    expect(poolWaitMs).toBeGreaterThanOrEqual(15);
    expect(queryMs).toBeGreaterThanOrEqual(4);
    await database.end();
  });

  it('emits a structured vitals line with process, pool and in-flight metrics', async() => {
    // risk: diagnosis — periodic telemetry must expose every resource dimension needed to locate stalls.
    const lines: string[] = [];
    const metrics = new VaultCallMetrics();
    const admission = new AdmissionController({
      budgetBytes: 10_000,
      rssBytes: () => 123,
      eventLoopLagP99Ms: () => 75,
      eventLoopLagThresholdMs: 1_000,
    });
    metrics.start(true);
    const sampler = new VaultVitals({ totalCount: 3, idleCount: 2, waitingCount: 1 }, metrics, line => lines.push(line), 20, admission).start();
    vitals.push(sampler);
    await new Promise(resolve => setTimeout(resolve, 45));
    sampler.stop();
    metrics.finish(true);

    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every(line => line.startsWith('[VaultVitals] '))).toBe(true);
    const payload = JSON.parse(lines[0].slice('[VaultVitals] '.length)) as Record<string, unknown>;
    for (const key of [
      'eventLoopLagP50Ms', 'eventLoopLagP99Ms', 'eventLoopLagMaxMs', 'inFlightCalls', 'inFlightStreams',
      'pgPoolTotal', 'pgPoolIdle', 'pgPoolWaiting', 'cpuUserMs', 'cpuSystemMs', 'rssBytes', 'heapUsedBytes',
      'memoryBudgetBytes', 'reservedBytes', 'admissionInFlightCount', 'admissionRejectedCount',
      'admissionEventLoopLagP99Ms', 'admissionEventLoopLagThresholdMs', 'openSockets', 'activeHandles',
    ]) expect(payload).toHaveProperty(key);
    expect(payload.inFlightCalls).toBe(1);
    expect(payload.inFlightStreams).toBe(1);
    expect(payload.pgPoolWaiting).toBe(1);
    expect(payload).toMatchObject({
      memoryBudgetBytes: 10_000,
      rssBytes: 123,
      admissionEventLoopLagP99Ms: 75,
      admissionEventLoopLagThresholdMs: 1_000,
    });
  });
});
