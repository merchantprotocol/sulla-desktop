// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { EventEmitter } from 'node:events';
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
import { LocalVaultError } from '../src/localAuthority/LocalVaultError.js';
import { BrokerStreamSender } from '../src/localAuthority/BrokerStreamSender.js';
import { UpstreamHttpClient, type UpstreamHttpRequestFactory } from '../src/localAuthority/UpstreamHttpClient.js';
import type { LocalAuthorityHost } from '../src/localAuthority/LocalAuthorityHost.js';
import type { BrokerStreamSink, PreparedBrokerRequest } from '../src/localAuthority/LocalAuthorityTypes.js';
import { CallTimeline, VaultCallMetrics } from '../src/observability/CallTimeline.js';
import { VaultVitals } from '../src/observability/VaultVitals.js';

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

  constructor(private readonly response: IncomingMessage, private readonly socketWaitMs: number) {}

  request(_options: HttpsRequestOptions, callback: (response: IncomingMessage) => void): ClientRequest {
    setTimeout(() => {
      this.clientRequest.emit('socket', new EventEmitter());
      callback(this.response);
      this.response.emit('end');
    }, this.socketWaitMs);
    return this.clientRequest as unknown as ClientRequest;
  }
}

interface SyntheticStreamResult {
  responseHeaders?: Record<string, string>;
  output: Buffer;
  destroyError?: Error;
  upstreamRequestHeaders?: Record<string, string>;
  status?: number;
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
    this.response = new EventEmitter() as IncomingMessage;
    Object.assign(this.response, {
      statusCode,
      headers: responseHeaders,
      pause: () => undefined,
      resume: () => undefined,
      destroy: () => this.response,
    });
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

  async send(secrets: string[], responseType: 'stream' | 'binary-stream' = 'stream'): Promise<SyntheticStreamResult> {
    const target = Object.assign(new URL('https://synthetic.example/v1'), {
      pinnedAddress: '203.0.113.12', pinnedFamily: 4 as const,
    });
    const host = {
      generation: 4,
      inFlight: new Set<ClientRequest>(),
      requireGeneration: () => undefined,
      brokerRedirectPolicy: { allowsGitHubLogRedirect: () => false },
      parts: {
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
            setImmediate(() => {
              for (const chunk of this.chunks) this.response.emit('data', chunk);
              this.response.emit('end');
            });
          },
        },
      },
    } as unknown as LocalAuthorityHost;
    const prepared = {
      target,
      headers: { 'accept-encoding': 'gzip' },
      body: undefined,
      secrets,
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
        operation: 'provider.cli', method: 'POST', ref: { integrationId: 'synthetic' }, responseType,
      } as BrokerExecuteRequest, sink);
    } catch (error) {
      this.result.destroyError = error as Error;
    }
    this.result.output = Buffer.concat(output);
    return this.result;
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

  it('reports per-call HTTP agent socket wait separately from upstream header wait', async() => {
    // risk: latency diagnosis — requests queued for an Agent socket must not be mislabeled as provider response time.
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
        operation: 'synthetic', method: 'GET', headers: {}, timeoutMs: 1_000, generation: 4,
        failureMessage: 'synthetic failure', timeoutError: () => new LocalVaultError('upstream_timeout', 504, 'synthetic timeout'),
        timeline,
      }, {
        onRequest: () => undefined,
        onResponse: () => resolve(),
        onError: (_request, error) => reject(error),
      });
    });
    await completed;
    timeline.finish(200);

    const payload = JSON.parse(timelineLines[0].slice('[VaultCallTiming] '.length)) as Record<string, number>;
    expect(payload.upstreamAgentSocketWaitMs).toBeGreaterThanOrEqual(10);
    expect(payload.upstreamHeadersMs).toBeLessThan(payload.upstreamAgentSocketWaitMs);
  });

  it('passes a gzip stream and its structural headers through byte-for-byte', async() => {
    // risk: availability/data integrity — compressed provider streams must reach clients intact.
    const compressedBody = gzipSync(Buffer.from('{"content":"synthetic compressed response"}'));
    let upstreamHeaders: Record<string, string> | undefined;
    const upstreamRequest = new EventEmitter() as ClientRequest;
    const upstreamResponse = new EventEmitter() as IncomingMessage;
    Object.assign(upstreamResponse, {
      statusCode: 200,
      headers: {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        'content-length': String(compressedBody.byteLength),
      },
    });

    const host = {
      generation: 4,
      inFlight: new Set<ClientRequest>(),
      requireGeneration: () => undefined,
      brokerRedirectPolicy: { allowsGitHubLogRedirect: () => false },
      parts: {
        upstream: {
          openUpstream: (_target: unknown, options: { headers: Record<string, string> }, hooks: {
            onRequest(request: ClientRequest): void;
            onResponse(request: ClientRequest, response: IncomingMessage): void;
          }) => {
            upstreamHeaders = options.headers;
            hooks.onRequest(upstreamRequest);
            hooks.onResponse(upstreamRequest, upstreamResponse);
            setImmediate(() => {
              upstreamResponse.emit('data', compressedBody);
              upstreamResponse.emit('end');
            });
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
      secrets: [],
      generation: 4,
      maxRequestBytes: 1024,
    } as PreparedBrokerRequest;
    const outputChunks: Buffer[] = [];
    let responseHeaders: Record<string, string> | undefined;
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

  it.each([
    { label: 'successful JSON response', status: 200, contentType: 'application/json' },
    { label: 'failed text response', status: 401, contentType: 'text/plain; charset=utf-8' },
  ])('does not forward a reflected credential in a $label', async({ status, contentType }) => {
    // risk: credential custody — successful and error payloads can reflect injected upstream credentials across chunk boundaries.
    const marker = 'SYNTHETIC_STREAM_CREDENTIAL_MARKER_82e1';
    const reflected = Buffer.from(`safe prefix Bearer ${ marker } safe suffix`);
    const harness = new SyntheticStreamHarness(status, { 'content-type': contentType }, [
      reflected.subarray(0, 18), reflected.subarray(18, 33), reflected.subarray(33),
    ]);
    const result = await harness.send([marker, `Bearer ${ marker }`]);

    expect(result.status).toBe(status);
    expect(result.upstreamRequestHeaders?.['accept-encoding']).toBe('identity');
    expect(result.output.toString('utf8')).not.toContain(marker);
    expect(result.output.toString('utf8')).not.toContain(`Bearer ${ marker }`);
    expect(result.destroyError).toMatchObject({ code: 'invalid_upstream_response', status: 502 });
  });

  it('fails closed on compressed responses whenever injected credentials need inspection', async() => {
    // risk: credential custody — a MIME label or opaque compression must not bypass response protection.
    const marker = 'SYNTHETIC_COMPRESSED_CREDENTIAL_MARKER_82e1';
    const compressed = gzipSync(Buffer.from(`Bearer ${ marker }`));
    const harness = new SyntheticStreamHarness(200, {
      'content-type': 'application/json',
      'content-encoding': 'gzip',
    }, [compressed]);
    const result = await harness.send([marker]);

    expect(result.upstreamRequestHeaders?.['accept-encoding']).toBe('identity');
    expect(result.responseHeaders).toBeUndefined();
    expect(result.output).toHaveLength(0);
    expect(result.destroyError).toMatchObject({ code: 'invalid_upstream_response', status: 502 });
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
    metrics.start(true);
    const sampler = new VaultVitals({ totalCount: 3, idleCount: 2, waitingCount: 1 }, metrics, line => lines.push(line), 20).start();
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
      'openSockets', 'activeHandles',
    ]) expect(payload).toHaveProperty(key);
    expect(payload.inFlightCalls).toBe(1);
    expect(payload.inFlightStreams).toBe(1);
    expect(payload.pgPoolWaiting).toBe(1);
  });
});
