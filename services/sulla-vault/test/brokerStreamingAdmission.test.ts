// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';
import { request as httpRequest, createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Readable, Writable } from 'node:stream';
import type { RequestOptions as HttpsRequestOptions } from 'node:https';

import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';

import type { VaultConfig } from '../src/config.js';
import type { BrokerExecuteRequest } from '../src/contracts.js';
import { BrokerExecutionRoutes } from '../src/http/BrokerExecutionRoutes.js';
import { VaultErrorHandler } from '../src/http/VaultErrorHandler.js';
import { VaultRequestInput } from '../src/http/VaultRequestInput.js';
import { VaultRequestPipeline } from '../src/http/VaultRequestPipeline.js';
import { AdmissionController } from '../src/http/AdmissionController.js';
import {
  CREDENTIAL_JSON_INSPECTION_RESERVATION_MULTIPLIER, MAX_CREDENTIAL_RESPONSE_FRAME_BYTES,
} from '../src/localAuthority/LocalAuthorityLimits.js';
import { BrokerStreamSender } from '../src/localAuthority/BrokerStreamSender.js';
import { UpstreamHttpClient, type UpstreamHttpRequestFactory } from '../src/localAuthority/UpstreamHttpClient.js';
import type { LocalAuthorityHost } from '../src/localAuthority/LocalAuthorityHost.js';
import type { BrokerStreamSink, PreparedBrokerRequest } from '../src/localAuthority/LocalAuthorityTypes.js';
import type { LocalVaultAuthority } from '../src/localAuthority.js';
import { VaultCallInstrumentation } from '../src/observability/VaultCallInstrumentation.js';

interface TestServer {
  origin: string;
  server: Server;
  close(): Promise<void>;
}

function start(app: express.Express): Promise<TestServer> {
  return new Promise((resolve, reject) => {
    const server = createServer(app);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const address = server.address();
      if (!address || typeof address === 'string') { reject(new Error('Synthetic Vault did not bind')); return; }
      resolve({
        origin: `http://127.0.0.1:${ address.port }`,
        server,
        close: async() => {
          server.closeAllConnections();
          if (server.listening) await new Promise<void>(done => server.close(() => done()));
        },
      });
    });
  });
}

function post(
  origin: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string | Buffer,
): Promise<{ status: number; headers: IncomingMessage['headers']; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(`${ origin }${ path }`, { method: 'POST', headers }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(Buffer.from(chunk)));
      response.once('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) }));
      response.once('error', reject);
    });
    request.once('error', reject);
    request.end(body);
  });
}

function vaultApp(options: {
  admission: AdmissionController;
  bodyLimit?: number;
  calls?: VaultCallInstrumentation;
}): { app: express.Express; calls: VaultCallInstrumentation } {
  const app = express();
  const calls = options.calls ?? new VaultCallInstrumentation(() => undefined);
  calls.register(app);
  new VaultRequestPipeline({
    extensionOrigins: [],
    maxRequestBodyBytes: options.bodyLimit ?? 36 * 1024 * 1024,
  } as unknown as VaultConfig, calls, options.admission).register(app);
  return { app, calls };
}

const brokerHeaders = { 'x-sulla-service-id': 'synthetic-broker', authorization: 'Bearer synthetic-token' };

class SyntheticUpstreamResponse extends Readable {
  statusCode = 200;
  headers = { 'content-type': 'text/plain' };
  private sent = false;
  _read(): void {
    if (this.sent) return;
    this.sent = true;
    this.push(Buffer.from('synthetic upstream response'));
    this.push(null);
  }
}

class GatedSyntheticUpstreamResponse extends Readable {
  statusCode = 200;
  headers = { 'content-type': 'text/plain' };
  private sentFirst = false;
  private ended = false;

  _read(): void {
    if (!this.sentFirst) {
      this.sentFirst = true;
      this.push(Buffer.from('first'));
    }
  }

  finish(): void {
    if (this.ended) return;
    this.ended = true;
    this.push(Buffer.from('second'));
    this.push(null);
  }
}

class GatedJsonUpstreamResponse extends Readable {
  readonly statusCode = 200;
  readonly headers: Record<string, string>;
  private sent = false;
  private ended = false;

  constructor(private readonly body: Buffer, declareLength = true) {
    super();
    this.headers = {
      'content-type': 'application/json',
      ...(declareLength ? { 'content-length': String(body.byteLength) } : {}),
    };
  }

  _read(): void {
    if (this.sent) return;
    this.sent = true;
    this.push(this.body);
  }

  override resume(): this {
    // The sender drains a refused response directly, before the scanner has attached its data listener.
    if (this.listenerCount('data') === 0) this.finish();
    return super.resume();
  }

  finish(): void {
    if (this.ended) return;
    if (!this.sent) {
      this.sent = true;
      this.push(this.body);
    }
    this.ended = true;
    this.push(null);
  }
}

class ChunkedGatedJsonUpstreamResponse extends Readable {
  readonly statusCode = 200;
  readonly headers = { 'content-type': 'application/json' };
  private firstChunkSent = false;
  private waitingNotified = false;
  emittedBytes = 0;

  constructor(
    private readonly firstChunk: Buffer,
    private readonly remainingChunk: Buffer,
    private readonly onFirstChunkDrained: () => void,
  ) { super(); }

  _read(): void {
    if (!this.firstChunkSent) {
      this.firstChunkSent = true;
      this.emittedBytes += this.firstChunk.byteLength;
      this.push(this.firstChunk);
      return;
    }
    if (!this.waitingNotified) {
      this.waitingNotified = true;
      this.onFirstChunkDrained();
    }
  }

  override resume(): this {
    if (this.listenerCount('data') === 0) this.finish();
    return super.resume();
  }

  finish(): void {
    if (!this.firstChunkSent) {
      this.firstChunkSent = true;
      this.emittedBytes += this.firstChunk.byteLength;
      this.push(this.firstChunk);
    }
    if (this.emittedBytes < this.firstChunk.byteLength + this.remainingChunk.byteLength) {
      this.emittedBytes += this.remainingChunk.byteLength;
      this.push(this.remainingChunk);
    }
    this.push(null);
  }

  sendRemainingChunk(): void {
    this.emittedBytes += this.remainingChunk.byteLength;
    this.push(this.remainingChunk);
    this.push(null);
  }
}

class ReservationTestBrokerSink implements BrokerStreamSink {
  status = 0;
  started = false;
  ended = false;
  failure?: Error;
  readonly chunks: Buffer[] = [];

  constructor(
    private readonly reserve: (bytes: number) => boolean,
    private readonly release: () => void,
  ) {}

  start(status: number): void { this.status = status; this.started = true; }
  write(chunk: Buffer): boolean { this.chunks.push(Buffer.from(chunk)); return true; }
  onceDrain(): () => void { return () => undefined; }
  reserveResponseBytes(bytes: number): boolean { return this.reserve(bytes); }
  end(): void { this.ended = true; this.release(); }
  destroy(error: Error): void { this.failure = error; this.release(); }
  onAbort(_callback: () => void): void {}
}

class SyntheticUpstreamRequest extends Writable {
  readonly reusedSocket = true;
  readonly received: Buffer[] = [];

  constructor(
    private readonly respond: (response: IncomingMessage) => void,
    private readonly onFirstBodyChunk: () => void,
    private readonly makeResponse: () => Readable = () => new SyntheticUpstreamResponse(),
  ) {
    // A real ClientRequest stays open after its body ends until the response completes.
    super({ highWaterMark: 16 * 1024, autoDestroy: false });
  }

  _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.received.push(Buffer.from(chunk));
    if (this.received.length === 1) this.onFirstBodyChunk();
    callback();
  }

  _final(callback: (error?: Error | null) => void): void {
    this.emit('socket', new EventEmitter());
    callback();
    setImmediate(() => this.respond(this.makeResponse() as unknown as IncomingMessage));
  }
}

class SyntheticUpstreamRequestFactory implements UpstreamHttpRequestFactory {
  lastRequest?: SyntheticUpstreamRequest;

  constructor(
    private readonly onFirstBodyChunk: () => void,
    private readonly makeResponse: () => Readable = () => new SyntheticUpstreamResponse(),
    private readonly connectionError?: Error,
  ) {}

  request(_options: HttpsRequestOptions, callback: (response: IncomingMessage) => void): import('node:http').ClientRequest {
    this.lastRequest = new SyntheticUpstreamRequest(callback, this.onFirstBodyChunk, this.makeResponse);
    if (this.connectionError) {
      const request = this.lastRequest;
      setImmediate(() => request.emit('error', this.connectionError));
    }
    return this.lastRequest as unknown as import('node:http').ClientRequest;
  }
}

function streamMetadata(): BrokerExecuteRequest {
  return {
    claims: { sub: 'synthetic-user', agent_id: 'synthetic-agent', pod_id: 'synthetic-pod' } as BrokerExecuteRequest['claims'],
    operation: 'provider.cli',
    ref: { integrationId: 'synthetic' },
    url: 'https://synthetic.example/stream',
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    injections: [],
    responseType: 'stream',
  };
}

describe('broker streaming and memory admission', () => {
  const servers: TestServer[] = [];
  afterEach(async() => { await Promise.all(servers.splice(0).map(server => server.close())); });

  it('forwards a large raw request body upstream before the caller finishes sending it', async() => {
    // risk: memory exhaustion — the Vault must not serialize or buffer a large request envelope before upstream writes begin.
    let firstUpstreamChunk!: () => void;
    const firstChunk = new Promise<void>(resolve => { firstUpstreamChunk = resolve; });
    const upstreamFactory = new SyntheticUpstreamRequestFactory(() => firstUpstreamChunk());
    const target = Object.assign(new URL('https://synthetic.example/stream'), {
      pinnedAddress: '203.0.113.12', pinnedFamily: 4 as const,
    });
    const host = {
      generation: 4,
      inFlight: new Set(),
      requireGeneration: () => undefined,
      brokerRedirectPolicy: { allowsGitHubLogRedirect: () => false },
    } as unknown as LocalAuthorityHost;
    const upstream = new UpstreamHttpClient(host, undefined, undefined, upstreamFactory);
    const prepared = {
      target,
      headers: { 'content-type': 'application/octet-stream' },
      body: undefined,
      secrets: [],
      generation: 4,
      maxRequestBytes: 1024 * 1024,
    } as PreparedBrokerRequest;
    const sender = new BrokerStreamSender({
      ...host,
      parts: { upstream },
    } as LocalAuthorityHost);
    const authority = {
      requireBrokerIdentity: () => undefined,
      executeStream: async(
        input: BrokerExecuteRequest,
        _serviceId: string,
        _token: string | undefined,
        sink: BrokerStreamSink,
        timeline: Parameters<LocalVaultAuthority['executeStream']>[4],
        requestBody: IncomingMessage,
        signal?: AbortSignal,
      ) => sender.sendStream(prepared, input, sink, timeline, requestBody, signal),
    } as unknown as LocalVaultAuthority;
    const { app, calls } = vaultApp({ admission: new AdmissionController({ budgetBytes: 64 * 1024 * 1024, rssBytes: () => 0 }) });
    new BrokerExecutionRoutes(authority, new VaultRequestInput({} as VaultConfig), calls).register(app);
    new VaultErrorHandler(calls).register(app);
    const server = await start(app);
    servers.push(server);

    const metadata = JSON.stringify(streamMetadata());
    let callerFinished = false;
    const request = httpRequest(`${ server.origin }/v1/broker/execute-stream`, {
      method: 'POST',
      headers: {
        ...brokerHeaders,
        'content-type': 'application/vnd.sulla.broker-stream',
        'x-sulla-broker-request': metadata,
      },
    }, response => {
      response.resume();
    });
    const result = new Promise<number>((resolve, reject) => {
      request.once('response', response => {
        const chunks: Buffer[] = [];
        response.on('data', chunk => chunks.push(Buffer.from(chunk)));
        response.once('end', () => resolve(response.statusCode ?? 0));
        response.once('error', reject);
      });
      request.once('error', reject);
    });
    request.once('finish', () => { callerFinished = true; });
    request.write(Buffer.alloc(64 * 1024, 0x41));
    await firstChunk;
    expect(callerFinished).toBe(false);
    const remaining = Buffer.alloc(350 * 1024 - 64 * 1024, 0x42);
    request.end(remaining);

    expect(await result).toBe(200);
    expect(Buffer.concat(upstreamFactory.lastRequest?.received ?? []).byteLength).toBe(350 * 1024);
  });

  it('streams upstream response chunks to the client before the upstream response ends', async() => {
    // risk: memory exhaustion — a slow response must flow to the client with backpressure, not be buffered whole.
    const upstreamResponse = new GatedSyntheticUpstreamResponse();
    const upstreamFactory = new SyntheticUpstreamRequestFactory(() => undefined, () => upstreamResponse);
    const target = Object.assign(new URL('https://synthetic.example/stream'), {
      pinnedAddress: '203.0.113.12', pinnedFamily: 4 as const,
    });
    const host = {
      generation: 4,
      inFlight: new Set(),
      requireGeneration: () => undefined,
      brokerRedirectPolicy: { allowsGitHubLogRedirect: () => false },
    } as unknown as LocalAuthorityHost;
    const upstream = new UpstreamHttpClient(host, undefined, undefined, upstreamFactory);
    const prepared = {
      target,
      headers: { 'content-type': 'application/octet-stream' },
      body: undefined,
      secrets: [],
      generation: 4,
      maxRequestBytes: 1024 * 1024,
    } as PreparedBrokerRequest;
    const sender = new BrokerStreamSender({ ...host, parts: { upstream } } as LocalAuthorityHost);
    const authority = {
      requireBrokerIdentity: () => undefined,
      executeStream: async(
        input: BrokerExecuteRequest,
        _serviceId: string,
        _token: string | undefined,
        sink: BrokerStreamSink,
        timeline: Parameters<LocalVaultAuthority['executeStream']>[4],
        requestBody: IncomingMessage,
        signal?: AbortSignal,
      ) => sender.sendStream(prepared, input, sink, timeline, requestBody, signal),
    } as unknown as LocalVaultAuthority;
    const { app, calls } = vaultApp({ admission: new AdmissionController({ budgetBytes: 64 * 1024 * 1024, rssBytes: () => 0 }) });
    new BrokerExecutionRoutes(authority, new VaultRequestInput({} as VaultConfig), calls).register(app);
    new VaultErrorHandler(calls).register(app);
    const server = await start(app);
    servers.push(server);

    const request = httpRequest(`${ server.origin }/v1/broker/execute-stream`, {
      method: 'POST',
      headers: {
        ...brokerHeaders,
        'content-type': 'application/vnd.sulla.broker-stream',
        'x-sulla-broker-request': JSON.stringify(streamMetadata()),
      },
    });
    const firstChunk = new Promise<Buffer>((resolve, reject) => {
      request.once('response', response => {
        response.once('data', chunk => resolve(Buffer.from(chunk)));
        response.once('error', reject);
      });
      request.once('error', reject);
    });
    const completed = new Promise<Buffer>((resolve, reject) => {
      request.once('response', response => {
        const chunks: Buffer[] = [];
        response.on('data', chunk => chunks.push(Buffer.from(chunk)));
        response.once('end', () => resolve(Buffer.concat(chunks)));
        response.once('error', reject);
      });
      request.once('error', reject);
    });
    request.end(Buffer.from('request body'));

    expect((await firstChunk).toString()).toBe('first');
    expect(upstreamResponse.readableEnded).toBe(false);
    upstreamResponse.finish();
    expect((await completed).toString()).toBe('firstsecond');
  });

  it('aborts upstream request and response streams when the client disconnects', async() => {
    // risk: resource exhaustion — downstream cancellation must not leave upstream sockets or streams running.
    const upstreamResponse = new GatedSyntheticUpstreamResponse();
    const upstreamFactory = new SyntheticUpstreamRequestFactory(() => undefined, () => upstreamResponse);
    const target = Object.assign(new URL('https://synthetic.example/stream'), {
      pinnedAddress: '203.0.113.12', pinnedFamily: 4 as const,
    });
    const host = {
      generation: 4,
      inFlight: new Set(),
      requireGeneration: () => undefined,
      brokerRedirectPolicy: { allowsGitHubLogRedirect: () => false },
    } as unknown as LocalAuthorityHost;
    const upstream = new UpstreamHttpClient(host, undefined, undefined, upstreamFactory);
    const prepared = {
      target,
      headers: { 'content-type': 'application/octet-stream' },
      body: undefined,
      secrets: [],
      generation: 4,
      maxRequestBytes: 1024 * 1024,
    } as PreparedBrokerRequest;
    const sender = new BrokerStreamSender({ ...host, parts: { upstream } } as LocalAuthorityHost);
    const authority = {
      requireBrokerIdentity: () => undefined,
      executeStream: async(
        input: BrokerExecuteRequest,
        _serviceId: string,
        _token: string | undefined,
        sink: BrokerStreamSink,
        timeline: Parameters<LocalVaultAuthority['executeStream']>[4],
        requestBody: IncomingMessage,
        signal?: AbortSignal,
      ) => sender.sendStream(prepared, input, sink, timeline, requestBody, signal),
    } as unknown as LocalVaultAuthority;
    const { app, calls } = vaultApp({ admission: new AdmissionController({ budgetBytes: 64 * 1024 * 1024, rssBytes: () => 0 }) });
    new BrokerExecutionRoutes(authority, new VaultRequestInput({} as VaultConfig), calls).register(app);
    new VaultErrorHandler(calls).register(app);
    const server = await start(app);
    servers.push(server);

    const request = httpRequest(`${ server.origin }/v1/broker/execute-stream`, {
      method: 'POST',
      headers: {
        ...brokerHeaders,
        'content-type': 'application/vnd.sulla.broker-stream',
        'x-sulla-broker-request': JSON.stringify(streamMetadata()),
      },
    });
    request.once('error', () => undefined);
    const firstChunk = new Promise<void>((resolve, reject) => {
      request.once('response', response => {
        response.once('error', () => undefined);
        response.once('data', () => { response.destroy(); resolve(); });
      });
      request.once('error', reject);
    });
    request.end(Buffer.from('request body'));
    await firstChunk;

    const upstreamRequest = upstreamFactory.lastRequest;
    expect(upstreamRequest).toBeDefined();
    if (!upstreamRequest) throw new Error('Synthetic upstream request was not created');
    if (!upstreamRequest.destroyed) await new Promise<void>(resolve => upstreamRequest.once('close', () => resolve()));
    if (!upstreamResponse.destroyed) await new Promise<void>(resolve => upstreamResponse.once('close', () => resolve()));
    expect(upstreamRequest.destroyed).toBe(true);
    expect(upstreamResponse.destroyed).toBe(true);
  });

  it('sheds a new call within 100 ms at the budget, then admits again after the held call finishes', async() => {
    // risk: availability — memory pressure must reject only new calls, not cancel admitted broker work or strand admission.
    const admission = new AdmissionController({
      budgetBytes: 100,
      responseWindowBytes: 50,
      chunkedRequestReservationBytes: 20,
      rssBytes: () => 20,
    });
    const { app } = vaultApp({ admission });
    let release!: () => void;
    let reached!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { reached = resolve; });
    app.post('/v1/broker/execute', async(request: import('express').Request, response: ServerResponse) => {
      if (request.header('x-hold')) { reached(); await held; }
      response.end('{"ok":true}');
    });
    new VaultErrorHandler().register(app);
    const server = await start(app);
    servers.push(server);

    const first = post(server.origin, '/v1/broker/execute', { ...brokerHeaders, 'content-length': '0', 'x-hold': '1' });
    await started;
    const began = performance.now();
    const refused = await post(server.origin, '/v1/broker/execute', { ...brokerHeaders, 'content-length': '0' });
    expect(performance.now() - began).toBeLessThan(100);
    expect(refused.status).toBe(503);
    expect(refused.headers['retry-after']).toBe('1');
    expect(refused.body.toString()).toContain('VAULT_BUSY');
    release();
    expect((await first).status).toBe(200);
    expect((await post(server.origin, '/v1/broker/execute', { ...brokerHeaders, 'content-length': '0' })).status).toBe(200);
    expect(admission.snapshot()).toMatchObject({ inFlightCount: 0, rejectedCount: 1, reservedBytes: 0 });
  });

  it('admits fifty concurrent 20 KB credential-bearing JSON responses when their actual reservations fit', async() => {
    // risk: availability — small JSON responses must not inherit a fixed maximum-size inspection reservation.
    const body = Buffer.from(JSON.stringify({ value: 'x'.repeat(20 * 1024 - 12) }));
    expect(body.byteLength).toBe(20 * 1024);
    const inspectionReservationBytes = body.byteLength * CREDENTIAL_JSON_INSPECTION_RESERVATION_MULTIPLIER;
    const perCallBudget = Math.max(128 * 1024, inspectionReservationBytes);
    const admission = new AdmissionController({
      budgetBytes: 50 * perCallBudget,
      rssBytes: () => 0,
    });
    const middleware = admission.middleware();
    const upstreamResponses: GatedJsonUpstreamResponse[] = [];
    const responseWaiters = new Map<number, () => void>();
    const waitForResponseCount = (count: number): Promise<void> => {
      if (upstreamResponses.length >= count) return Promise.resolve();
      return new Promise(resolve => responseWaiters.set(count, resolve));
    };
    const upstreamFactory = new SyntheticUpstreamRequestFactory(() => undefined, () => {
      const response = new GatedJsonUpstreamResponse(body);
      upstreamResponses.push(response);
      for (const [count, resolve] of responseWaiters) {
        if (upstreamResponses.length >= count) { responseWaiters.delete(count); resolve(); }
      }
      return response;
    });
    const target = Object.assign(new URL('https://synthetic.example/stream'), {
      pinnedAddress: '203.0.113.12', pinnedFamily: 4 as const,
    });
    const host = {
      generation: 4,
      inFlight: new Set(),
      requireGeneration: () => undefined,
      brokerRedirectPolicy: { allowsGitHubLogRedirect: () => false },
    } as unknown as LocalAuthorityHost;
    const upstream = new UpstreamHttpClient(host, undefined, undefined, upstreamFactory);
    const prepared = {
      target,
      headers: { 'content-type': 'application/octet-stream' },
      body: undefined,
      secrets: ['synthetic-secret-credential'],
      generation: 4,
      maxRequestBytes: 1024 * 1024,
    } as PreparedBrokerRequest;
    const sender = new BrokerStreamSender({ ...host, parts: { upstream } } as LocalAuthorityHost);
    const input = streamMetadata();
    const responses: Array<{
      statusCode: number;
      headersSent: boolean;
      headers: Record<string, string>;
      body?: unknown;
      locals: Record<string, unknown>;
      emit(event: string): boolean;
    }> = [];
    const admitted: Array<{ reserve: (bytes: number) => boolean; response: (typeof responses)[number] }> = [];

    for (let index = 0; index < 50; index++) {
      const requestHeaders: Record<string, string> = {
        'content-type': 'application/vnd.sulla.broker-stream',
        'x-sulla-broker-request': JSON.stringify(streamMetadata()),
        'content-length': '0',
      };
      const request = Object.assign(new EventEmitter(), {
        method: 'POST',
        path: '/v1/broker/execute-stream',
        headers: requestHeaders,
        header(name: string) { return requestHeaders[name.toLowerCase()]; },
        pause() {},
      });
      const response = Object.assign(new EventEmitter(), {
        statusCode: 200,
        headersSent: false,
        headers: {} as Record<string, string>,
        body: undefined as unknown,
        locals: {} as Record<string, unknown>,
        setHeader(name: string, value: string) { this.headers[name.toLowerCase()] = value; return this; },
        status(statusCode: number) { this.statusCode = statusCode; return this; },
        json(body: unknown) { this.body = body; this.headersSent = true; return this; },
      });
      responses.push(response);
      middleware(
        request as unknown as import('express').Request,
        response as unknown as import('express').Response,
        error => { if (error) throw error; },
      );
      const reserve = response.locals.reserveBrokerResponseBytes as ((bytes: number) => boolean) | undefined;
      if (response.statusCode !== 503 && reserve) admitted.push({ reserve, response });
    }

    const sinks = admitted.map(({ reserve, response }) => new ReservationTestBrokerSink(
      reserve, () => response.emit('finish'),
    ));
    const sends = sinks.map(sink => sender.sendStream(prepared, input, sink, undefined, undefined, undefined).then(
      () => ({ status: 'fulfilled' as const }),
      error => ({ status: 'rejected' as const, error }),
    ));
    await waitForResponseCount(admitted.length);
    const peak = admission.snapshot();
    for (const response of upstreamResponses) if (!response.destroyed) response.finish();
    const outcomes = await Promise.all(sends);
    for (const { response } of admitted) response.emit('close');

    expect(responses.every(response => response.statusCode !== 503)).toBe(true);
    expect(admitted).toHaveLength(50);
    expect(outcomes.every(outcome => outcome.status === 'fulfilled')).toBe(true);
    expect(sinks.every(sink => sink.started && sink.ended && sink.status === 200)).toBe(true);
    expect(peak).toMatchObject({ inFlightCount: 50, reservedBytes: 50 * perCallBudget, rejectedCount: 0 });
    expect(admission.snapshot()).toMatchObject({ inFlightCount: 0, reservedBytes: 0 });
  });

  it('admits near-cap JSON responses only within budget, returns retryable 503, and releases each reservation', async() => {
    // risk: memory exhaustion — overlapping near-cap JSON inspections reserve the full working set before buffering.
    const body = Buffer.from(JSON.stringify({ value: 'x'.repeat(MAX_CREDENTIAL_RESPONSE_FRAME_BYTES - 12) }));
    expect(body.byteLength).toBe(MAX_CREDENTIAL_RESPONSE_FRAME_BYTES);
    const upstreamResponses: GatedJsonUpstreamResponse[] = [];
    let openedTwo!: () => void;
    const twoOpened = new Promise<void>(resolve => { openedTwo = resolve; });
    const responseWaiters = new Map<number, () => void>();
    const waitForResponseCount = (count: number): Promise<void> => {
      if (upstreamResponses.length >= count) return Promise.resolve();
      return new Promise(resolve => responseWaiters.set(count, resolve));
    };
    const upstreamFactory = new SyntheticUpstreamRequestFactory(() => undefined, () => {
      const response = new GatedJsonUpstreamResponse(body);
      upstreamResponses.push(response);
      if (upstreamResponses.length === 2) openedTwo();
      for (const [count, resolve] of responseWaiters) {
        if (upstreamResponses.length >= count) { responseWaiters.delete(count); resolve(); }
      }
      return response;
    });
    const target = Object.assign(new URL('https://synthetic.example/stream'), {
      pinnedAddress: '203.0.113.12', pinnedFamily: 4 as const,
    });
    const host = {
      generation: 4,
      inFlight: new Set(),
      requireGeneration: () => undefined,
      brokerRedirectPolicy: { allowsGitHubLogRedirect: () => false },
    } as unknown as LocalAuthorityHost;
    const upstream = new UpstreamHttpClient(host, undefined, undefined, upstreamFactory);
    const prepared = {
      target,
      headers: { 'content-type': 'application/octet-stream' },
      body: undefined,
      secrets: ['synthetic-secret-credential'],
      generation: 4,
      maxRequestBytes: 1024 * 1024,
    } as PreparedBrokerRequest;
    const sender = new BrokerStreamSender({ ...host, parts: { upstream } } as LocalAuthorityHost);
    const authority = {
      requireBrokerIdentity: () => undefined,
      executeStream: async(
        input: BrokerExecuteRequest,
        _serviceId: string,
        _token: string | undefined,
        sink: BrokerStreamSink,
        timeline: Parameters<LocalVaultAuthority['executeStream']>[4],
        requestBody: IncomingMessage,
        signal?: AbortSignal,
      ) => sender.sendStream(prepared, input, sink, timeline, requestBody, signal),
    } as unknown as LocalVaultAuthority;
    const perCallBudget = Math.max(128 * 1024, body.byteLength * CREDENTIAL_JSON_INSPECTION_RESERVATION_MULTIPLIER);
    const admission = new AdmissionController({ budgetBytes: 2 * perCallBudget, rssBytes: () => 0 });
    const { app, calls } = vaultApp({ admission });
    new BrokerExecutionRoutes(authority, new VaultRequestInput({} as VaultConfig), calls).register(app);
    new VaultErrorHandler(calls).register(app);
    const server = await start(app);
    servers.push(server);

    const headers = {
      ...brokerHeaders,
      'content-type': 'application/vnd.sulla.broker-stream',
      'x-sulla-broker-request': JSON.stringify(streamMetadata()),
      'content-length': '0',
    };
    const first = post(server.origin, '/v1/broker/execute-stream', headers);
    await waitForResponseCount(1);
    const second = post(server.origin, '/v1/broker/execute-stream', headers);
    let secondRefused!: () => void;
    const secondRefusal = new Promise<void>(resolve => { secondRefused = resolve; });
    void second.then(
      result => { if (result.status !== 200) secondRefused(); },
      () => secondRefused(),
    );
    const bothAdmitted = await Promise.race([twoOpened.then(() => true), secondRefusal.then(() => false)]);
    const peak = admission.snapshot();
    const third = post(server.origin, '/v1/broker/execute-stream', headers);
    const thirdOutcome = await Promise.race([
      waitForResponseCount(bothAdmitted ? 3 : 2).then(() => ({ opened: true as const })),
      third.then(result => ({ opened: false as const, result })),
    ]);

    upstreamResponses[0]?.finish();
    const firstResult = await first;
    const fourth = post(server.origin, '/v1/broker/execute-stream', headers);
    const fourthOutcome = await Promise.race([
      waitForResponseCount(upstreamResponses.length + 1).then(() => ({ opened: true as const })),
      fourth.then(result => ({ opened: false as const, result })),
    ]);
    for (const response of upstreamResponses) if (!response.destroyed) response.finish();
    const [secondResult, thirdResult, fourthResult] = await Promise.all([second, third, fourth]);

    expect(bothAdmitted).toBe(true);
    expect(peak).toMatchObject({ inFlightCount: 2, reservedBytes: 2 * perCallBudget });
    expect(thirdOutcome).toMatchObject({ opened: false, result: { status: 503 } });
    expect(thirdResult.headers['x-sulla-vault-error']).toBe('VAULT_BUSY');
    expect(Number(thirdResult.headers['retry-after'])).toBeGreaterThan(0);
    expect(fourthOutcome).toMatchObject({ opened: true });
    expect([firstResult.status, secondResult.status, thirdResult.status, fourthResult.status]).toEqual([200, 200, 503, 200]);
    expect(Number(thirdResult.headers['retry-after'])).toBeGreaterThan(0);
    expect(admission.snapshot()).toMatchObject({ inFlightCount: 0, reservedBytes: 0 });
  });

  it('refuses a chunked JSON inspection that grows beyond budget and releases its partial reservation', async() => {
    // risk: memory exhaustion — unknown-length JSON must grow its reservation while buffering and shed cleanly mid-body.
    const body = Buffer.from(JSON.stringify({ value: 'x'.repeat(128 * 1024 - 12) }));
    const firstChunk = body.subarray(0, 64 * 1024);
    const remainingChunk = body.subarray(firstChunk.byteLength);
    let responseReady!: (response: ChunkedGatedJsonUpstreamResponse) => void;
    const opened = new Promise<ChunkedGatedJsonUpstreamResponse>(resolve => { responseReady = resolve; });
    let firstChunkDrained!: () => void;
    const firstChunkWasProcessed = new Promise<void>(resolve => { firstChunkDrained = resolve; });
    const upstreamFactory = new SyntheticUpstreamRequestFactory(() => undefined, () => {
      const response = new ChunkedGatedJsonUpstreamResponse(firstChunk, remainingChunk, firstChunkDrained);
      responseReady(response);
      return response;
    });
    const target = Object.assign(new URL('https://synthetic.example/stream'), {
      pinnedAddress: '203.0.113.12', pinnedFamily: 4 as const,
    });
    const host = {
      generation: 4,
      inFlight: new Set(),
      requireGeneration: () => undefined,
      brokerRedirectPolicy: { allowsGitHubLogRedirect: () => false },
    } as unknown as LocalAuthorityHost;
    const upstream = new UpstreamHttpClient(host, undefined, undefined, upstreamFactory);
    const prepared = {
      target,
      headers: { 'content-type': 'application/octet-stream' },
      body: undefined,
      secrets: ['synthetic-secret-credential'],
      generation: 4,
      maxRequestBytes: 1024 * 1024,
    } as PreparedBrokerRequest;
    const sender = new BrokerStreamSender({ ...host, parts: { upstream } } as LocalAuthorityHost);
    const authority = {
      requireBrokerIdentity: () => undefined,
      executeStream: async(
        input: BrokerExecuteRequest,
        _serviceId: string,
        _token: string | undefined,
        sink: BrokerStreamSink,
        timeline: Parameters<LocalVaultAuthority['executeStream']>[4],
        requestBody: IncomingMessage,
        signal?: AbortSignal,
      ) => sender.sendStream(prepared, input, sink, timeline, requestBody, signal),
    } as unknown as LocalVaultAuthority;
    const admission = new AdmissionController({ budgetBytes: 1536 * 1024, rssBytes: () => 0 });
    const { app, calls } = vaultApp({ admission });
    new BrokerExecutionRoutes(authority, new VaultRequestInput({} as VaultConfig), calls).register(app);
    new VaultErrorHandler(calls).register(app);
    const server = await start(app);
    servers.push(server);

    const request = post(server.origin, '/v1/broker/execute-stream', {
      ...brokerHeaders,
      'content-type': 'application/vnd.sulla.broker-stream',
      'x-sulla-broker-request': JSON.stringify(streamMetadata()),
      'content-length': '0',
    });
    const response = await opened;
    const firstChunkAdmitted = await Promise.race([firstChunkWasProcessed.then(() => true), request.then(() => false)]);
    const afterFirstChunk = admission.snapshot();
    response.sendRemainingChunk();
    const result = await request;

    expect(firstChunkAdmitted).toBe(true);
    expect(response.emittedBytes).toBeGreaterThanOrEqual(128 * 1024);
    expect(afterFirstChunk.inFlightCount).toBe(1);
    expect(afterFirstChunk.reservedBytes).toBeGreaterThan(128 * 1024);
    expect(result.status).toBe(503);
    expect(result.headers['x-sulla-vault-error']).toBe('VAULT_BUSY');
    expect(Number(result.headers['retry-after'])).toBeGreaterThan(0);
    expect(result.body.toString()).toContain('VAULT_BUSY');
    expect(admission.snapshot()).toMatchObject({ inFlightCount: 0, reservedBytes: 0 });
  });

  it('releases its reservation when the upstream connection fails before headers', async() => {
    // risk: permanent load shedding — a failed upstream connect must not strand an admitted call's reservation.
    const connectionError = Object.assign(new Error('synthetic connect failure'), { code: 'ECONNREFUSED', syscall: 'connect' });
    const upstreamFactory = new SyntheticUpstreamRequestFactory(() => undefined, undefined, connectionError);
    const target = Object.assign(new URL('https://synthetic.example/stream'), {
      pinnedAddress: '203.0.113.12', pinnedFamily: 4 as const,
    });
    const host = {
      generation: 4,
      inFlight: new Set(),
      requireGeneration: () => undefined,
      brokerRedirectPolicy: { allowsGitHubLogRedirect: () => false },
    } as unknown as LocalAuthorityHost;
    const upstream = new UpstreamHttpClient(host, undefined, undefined, upstreamFactory);
    const prepared = {
      target,
      headers: { 'content-type': 'application/octet-stream' },
      body: undefined,
      secrets: [],
      generation: 4,
      maxRequestBytes: 1024 * 1024,
    } as PreparedBrokerRequest;
    const sender = new BrokerStreamSender({ ...host, parts: { upstream } } as LocalAuthorityHost);
    const authority = {
      requireBrokerIdentity: () => undefined,
      executeStream: async(
        input: BrokerExecuteRequest,
        _serviceId: string,
        _token: string | undefined,
        sink: BrokerStreamSink,
        timeline: Parameters<LocalVaultAuthority['executeStream']>[4],
        requestBody: IncomingMessage,
        signal?: AbortSignal,
      ) => sender.sendStream(prepared, input, sink, timeline, requestBody, signal),
    } as unknown as LocalVaultAuthority;
    const admission = new AdmissionController({
      budgetBytes: 10_000,
      responseWindowBytes: 1_000,
      chunkedRequestReservationBytes: 1_000,
      rssBytes: () => 0,
    });
    const { app, calls } = vaultApp({ admission });
    new BrokerExecutionRoutes(authority, new VaultRequestInput({} as VaultConfig), calls).register(app);
    new VaultErrorHandler(calls).register(app);
    const server = await start(app);
    servers.push(server);

    const response = await post(server.origin, '/v1/broker/execute-stream', {
      ...brokerHeaders,
      'content-type': 'application/vnd.sulla.broker-stream',
      'x-sulla-broker-request': JSON.stringify(streamMetadata()),
      'content-length': '0',
    });

    expect(response.status).toBe(502);
    expect(admission.snapshot()).toMatchObject({ inFlightCount: 0, reservedBytes: 0 });
  });

  it('sheds only new calls while event-loop p99 lag exceeds its threshold, then resumes after lag recovers', async() => {
    // risk: availability under CPU starvation — active work must finish while new broker work is shed.
    let eventLoopLagP99Ms = 0;
    const admission = new AdmissionController({
      budgetBytes: 10_000,
      responseWindowBytes: 1_000,
      rssBytes: () => 0,
      eventLoopLagP99Ms: () => eventLoopLagP99Ms,
      eventLoopLagThresholdMs: 1_000,
    });
    const { app } = vaultApp({ admission });
    let release!: () => void;
    let reached!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { reached = resolve; });
    app.post('/v1/broker/execute', async(request: import('express').Request, response: ServerResponse) => {
      if (request.header('x-hold')) { reached(); await held; }
      response.end('{"ok":true}');
    });
    new VaultErrorHandler().register(app);
    const server = await start(app);
    servers.push(server);

    const first = post(server.origin, '/v1/broker/execute', { ...brokerHeaders, 'content-length': '0', 'x-hold': '1' });
    await started;
    eventLoopLagP99Ms = 1_250;
    const began = performance.now();
    const refused = await post(server.origin, '/v1/broker/execute', { ...brokerHeaders, 'content-length': '0' });
    expect(performance.now() - began).toBeLessThan(100);
    expect(refused.status).toBe(503);
    expect(refused.headers['retry-after']).toBe('1');
    expect(refused.body.toString()).toContain('VAULT_BUSY');
    release();
    expect((await first).status).toBe(200);

    eventLoopLagP99Ms = 0;
    expect((await post(server.origin, '/v1/broker/execute', { ...brokerHeaders, 'content-length': '0' })).status).toBe(200);
    expect(admission.snapshot()).toMatchObject({ inFlightCount: 0, rejectedCount: 1, reservedBytes: 0 });
  });

  it('releases a request reservation when the client aborts its response', async() => {
    // risk: permanent load shedding — a disconnected caller must not leak its memory reservation.
    const admission = new AdmissionController({ budgetBytes: 10_000, responseWindowBytes: 1_000, rssBytes: () => 0 });
    const { app } = vaultApp({ admission });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    app.post('/v1/broker/execute-stream', async(_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.write('started');
      await held;
      response.end('finished');
    });
    new VaultErrorHandler().register(app);
    const server = await start(app);
    servers.push(server);

    const request = httpRequest(`${ server.origin }/v1/broker/execute-stream`, {
      method: 'POST', headers: { ...brokerHeaders, 'content-length': '0' },
    });
    request.end();
    await new Promise<void>((resolve, reject) => {
      request.once('response', response => {
        response.once('data', () => { response.destroy(); resolve(); });
        response.once('error', () => resolve());
      });
      request.once('error', error => {
        if ((error as NodeJS.ErrnoException).code === 'ECONNRESET') resolve();
        else reject(error);
      });
    });
    await new Promise<void>(resolve => setTimeout(resolve, 10));
    expect(admission.snapshot().inFlightCount).toBe(0);
    release();
    expect((await post(server.origin, '/v1/broker/execute-stream', { ...brokerHeaders, 'content-length': '0' })).status).toBe(200);
  });

  it('returns 413 for oversize and 400 for malformed JSON without blocking a normal broker call', async() => {
    // risk: request isolation — parser failures must release admission immediately so a valid neighboring call still runs.
    const admission = new AdmissionController({
      budgetBytes: 10_000,
      responseWindowBytes: 5_000,
      chunkedRequestReservationBytes: 16,
      rssBytes: () => 0,
    });
    const { app } = vaultApp({ admission, bodyLimit: 16 });
    app.post('/v1/broker/execute', (_request, response) => response.status(200).json({ ok: true }));
    new VaultErrorHandler().register(app);
    const server = await start(app);
    servers.push(server);

    const oversized = await post(server.origin, '/v1/broker/execute', {
      ...brokerHeaders, 'content-type': 'application/json', 'content-length': '64',
    }, 'x'.repeat(64));
    const malformed = await post(server.origin, '/v1/broker/execute', {
      ...brokerHeaders, 'content-type': 'application/json', 'content-length': '1',
    }, '{');
    const normal = await post(server.origin, '/v1/broker/execute', {
      ...brokerHeaders, 'content-type': 'application/json', 'content-length': '2',
    }, '{}');

    expect(oversized.status).toBe(413);
    expect(malformed.status).toBe(400);
    expect(normal.status).toBe(200);
    expect(admission.snapshot()).toMatchObject({ inFlightCount: 0, reservedBytes: 0 });
  });
});
