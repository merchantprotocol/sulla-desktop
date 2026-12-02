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
import { BrokerCredentialFields } from '../src/localAuthority/BrokerCredentialFields.js';
import { LocalVaultError } from '../src/localAuthority/LocalVaultError.js';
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

  request(_options: HttpsRequestOptions, callback: (response: IncomingMessage) => void): ClientRequest {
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
  responseHeaders?: Record<string, string>;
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
    secrets: string[],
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
      secrets,
      generation: 4,
      maxRequestBytes: 1024,
    } as PreparedBrokerRequest;
    const output: Buffer[] = [];
    const sink: BrokerStreamSink = {
      start: (status, headers) => { this.result.status = status; this.result.responseHeaders = headers; },
      write: chunk => { output.push(Buffer.from(chunk)); return true; },
      onceDrain: () => undefined,
      reserveResponseBytes: () => true,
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

  it.each([200, 401])('scrubs decoded credential values from buffered JSON responses with status %s', async(status) => {
    // risk: credential custody — JSON Unicode escapes must be normalized before a successful or failed body is returned.
    const marker = 'SYNTHETIC_BUFFERED_JSON_CREDENTIAL_82e1';
    const escaped = [...marker].map(character => `\\u${ character.charCodeAt(0).toString(16).padStart(4, '0') }`).join('');
    const body = Buffer.from(`{"nested":{"credential":"${ escaped }"}}`);
    const response = Object.assign(new EventEmitter(), {
      statusCode: status,
      headers: { 'content-type': 'application/json', 'content-length': String(body.byteLength) },
      pause: () => undefined,
      resume: () => undefined,
      destroy: () => undefined,
    }) as unknown as IncomingMessage;
    const host = {
      generation: 1,
      inFlight: new Set<ClientRequest>(),
      requireGeneration: () => undefined,
      brokerRedirectPolicy: { allowsGitHubLogRedirect: () => false },
    } as unknown as LocalAuthorityHost;
    const target = Object.assign(new URL('https://synthetic.example/v1'), {
      pinnedAddress: '203.0.113.12', pinnedFamily: 4 as const,
    });
    const factory = new SyntheticRequestFactory(response, 0, [body.subarray(0, 29), body.subarray(29)]);
    const result = await new UpstreamHttpClient(host, undefined, undefined, factory).send(
      target, 'GET', {}, undefined, 'json', [marker], 1,
    );

    expect(result.status).toBe(status);
    expect(result.body).toEqual({ nested: { credential: '[REDACTED]' } });
    expect(JSON.stringify(result.body)).not.toContain(marker);
    expect(result.headers['content-length']).toBe(String(Buffer.byteLength(JSON.stringify(result.body))));
  });

  it.each([204, 200])('returns an empty credential-bearing JSON body with status %s instead of a 502', async(status) => {
    // risk: availability — an empty body has nothing to echo, so inspecting it as JSON must not fail the call.
    const marker = 'SYNTHETIC_EMPTY_BODY_CREDENTIAL_82e1';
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
      brokerRedirectPolicy: { allowsGitHubLogRedirect: () => false },
    } as unknown as LocalAuthorityHost;
    const target = Object.assign(new URL('https://synthetic.example/v1'), {
      pinnedAddress: '203.0.113.12', pinnedFamily: 4 as const,
    });
    const factory = new SyntheticRequestFactory(response, 0, []);
    const result = await new UpstreamHttpClient(host, undefined, undefined, factory).send(
      target, 'DELETE', {}, undefined, 'json', [marker], 1,
    );

    expect(result.status).toBe(status);
    expect(result.body).toBe('');
  });

  it('fails closed on a nested URL-escaped credential in buffered JSON', async() => {
    // risk: credential custody — decoded JSON values with unsupported nested escape layers must not be returned raw.
    const marker = 'SYNTHETIC_NESTED_URL_CREDENTIAL_82e1/+==';
    const nestedEncoding = encodeURIComponent(encodeURIComponent(encodeURIComponent(marker)));
    const body = Buffer.from(JSON.stringify({ token: nestedEncoding }));
    const response = Object.assign(new EventEmitter(), {
      statusCode: 200,
      headers: { 'content-type': 'application/json', 'content-length': String(body.byteLength) },
      pause: () => undefined,
      resume: () => undefined,
      destroy: () => undefined,
    }) as unknown as IncomingMessage;
    const host = {
      generation: 1,
      inFlight: new Set<ClientRequest>(),
      requireGeneration: () => undefined,
      brokerRedirectPolicy: { allowsGitHubLogRedirect: () => false },
    } as unknown as LocalAuthorityHost;
    const target = Object.assign(new URL('https://synthetic.example/v1'), {
      pinnedAddress: '203.0.113.12', pinnedFamily: 4 as const,
    });
    const factory = new SyntheticRequestFactory(response, 0, [body]);
    const request = new UpstreamHttpClient(host, undefined, undefined, factory).send(
      target, 'GET', {}, undefined, 'json', [marker], 1,
    );

    await expect(request).rejects.toMatchObject({ code: 'invalid_upstream_response', status: 502 });
  });

  it('checks unsupported nested encodings after scrubbing a literal credential match', () => {
    // risk: credential custody — one literal match must not hide a second encoded credential in the same JSON value.
    const marker = 'SYNTHETIC_MIXED_CREDENTIAL_82e1/+==';
    const nestedEncoding = encodeURIComponent(encodeURIComponent(encodeURIComponent(marker)));
    const value = JSON.stringify({ token: `${ marker } ${ nestedEncoding }` });

    expect(() => BrokerCredentialFields.scrubJsonResponse(value, [marker])).toThrow(/unsupported escaped representation/i);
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
      reserveResponseBytes: () => true,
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
    const responseText = contentType.includes('json')
      ? `{"message":"safe prefix Bearer ${ marker } safe suffix"}`
      : `safe prefix Bearer ${ marker } safe suffix`;
    const reflected = Buffer.from(responseText);
    const harness = new SyntheticStreamHarness(status, { 'content-type': contentType }, [
      reflected.subarray(0, 18), reflected.subarray(18, 33), reflected.subarray(33),
    ]);
    const result = await harness.send([marker, `Bearer ${ marker }`]);

    expect(result.status).toBe(status);
    expect(result.upstreamRequestHeaders?.['accept-encoding']).toBe('identity');
    expect(result.output.toString('utf8')).not.toContain(marker);
    expect(result.output.toString('utf8')).not.toContain(`Bearer ${ marker }`);
    if (contentType.includes('json')) {
      expect(result.output.toString('utf8')).toContain('[REDACTED]');
      expect(result.destroyError).toBeUndefined();
    } else expect(result.destroyError).toMatchObject({ code: 'invalid_upstream_response', status: 502 });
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
    expect(result.destroyError).toMatchObject({ code: 'invalid_upstream_response', status: 502, reason: 'upstream_compressed' });
  });

  it('scrubs decoded JSON frames in credential-bearing event streams', async() => {
    // risk: credential custody — parsed SSE JSON values may encode a reflected credential with Unicode escapes.
    const marker = 'SYNTHETIC_EVENT_JSON_CREDENTIAL_82e1';
    const escaped = [...marker].map(character => `\\u${ character.charCodeAt(0).toString(16).padStart(4, '0') }`).join('');
    const reflected = Buffer.from(`event: message\ndata: {"token":"${ escaped }"}\n\n`);
    const harness = new SyntheticStreamHarness(200, { 'content-type': 'text/event-stream; charset=utf-8' }, [
      reflected.subarray(0, 37), reflected.subarray(37, 69), reflected.subarray(69),
    ]);
    const result = await harness.send([marker]);

    expect(result.output.toString('utf8')).toContain('data: {"token":"[REDACTED]"}');
    expect(result.output.toString('utf8')).not.toContain(marker);
    expect(result.destroyError).toBeUndefined();
  });

  it('fails closed on nested URL escapes in streamed JSON frames', async() => {
    // risk: credential custody — streaming JSON must share the bounded decoded-value policy used by buffered responses.
    const marker = 'SYNTHETIC_NESTED_STREAM_CREDENTIAL_82e1/+==';
    const nestedEncoding = encodeURIComponent(encodeURIComponent(encodeURIComponent(marker)));
    const reflected = Buffer.from(`{"token":${ JSON.stringify(nestedEncoding) }}`);
    const harness = new SyntheticStreamHarness(200, { 'content-type': 'application/json; charset=utf-8' }, [
      reflected.subarray(0, 15), reflected.subarray(15),
    ]);
    const result = await harness.send([marker]);

    expect(result.output).toHaveLength(0);
    expect(result.output.toString('utf8')).not.toContain(marker);
    expect(result.destroyError).toMatchObject({ code: 'invalid_upstream_response', status: 502 });
  });

  it('fails closed on escaped credentials in a text representation instead of trusting its MIME label', async() => {
    // risk: credential custody — non-JSON text that uses a JSON-style escape is unsupported, not raw-forwarded.
    const marker = 'SYNTHETIC_ESCAPED_TEXT_CREDENTIAL_82e1';
    const escaped = [...marker].map(character => `\\u${ character.charCodeAt(0).toString(16).padStart(4, '0') }`).join('');
    const harness = new SyntheticStreamHarness(200, { 'content-type': 'text/plain; charset=utf-8' }, [
      Buffer.from(`safe prefix \\u0053`), Buffer.from(`${ escaped.slice(6) } safe suffix`),
    ]);
    const result = await harness.send([marker]);

    expect(result.output.toString('utf8')).not.toContain(marker);
    expect(result.output.toString('utf8')).not.toContain('\\u0053');
    expect(result.destroyError).toMatchObject({ code: 'invalid_upstream_response', status: 502 });
  });

  it('streams an untyped credential-bearing reply intact instead of rejecting its missing content-type', async() => {
    // risk: availability of credential-bearing providers — chatgpt.com answers without a content-type.
    const marker = 'SYNTHETIC_UNTYPED_CREDENTIAL_82e1';
    const body = 'upstream reply without a media type, nothing secret here';
    const result = await new SyntheticStreamHarness(200, {}, [Buffer.from(body.slice(0, 20)), Buffer.from(body.slice(20))]).send([marker]);

    expect(result.destroyError).toBeUndefined();
    expect(result.status).toBe(200);
    expect(result.output.toString('utf8')).toBe(body);
  });

  it('frames an untyped Codex /responses stream as SSE so escaped JSON deltas survive', async() => {
    // risk: availability — raw-text inspection would reject every JSON \\u escape in a model delta.
    const marker = 'SYNTHETIC_CODEX_CREDENTIAL_82e1';
    const frames = Buffer.from('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"\\u003cb\\u003e"}\n\n');
    const result = await new SyntheticStreamHarness(200, {}, [frames.subarray(0, 40), frames.subarray(40)])
      .send([marker], 'stream', { path: '/backend-api/codex/responses', accept: 'text/event-stream' });

    expect(result.destroyError).toBeUndefined();
    const data = /data: (.*)/.exec(result.output.toString('utf8'))?.[1];
    expect(JSON.parse(data ?? 'null')).toEqual({ type: 'response.output_text.delta', delta: '<b>' });
  });

  it('passes a clean credential-bearing text/event-stream with a utf-8 charset', async() => {
    // risk: availability — the declared SSE representation must keep streaming.
    const marker = 'SYNTHETIC_SSE_CREDENTIAL_82e1';
    const body = 'event: message\ndata: {"ok":true}\n\n';
    const result = await new SyntheticStreamHarness(200, { 'content-type': 'text/event-stream; charset=utf-8' }, [Buffer.from(body)]).send([marker]);

    expect(result.destroyError).toBeUndefined();
    expect(result.output.toString('utf8')).toBe(body);
  });

  it('rejects a credential-bearing binary media type before output and names only the media type', async() => {
    // risk: credential custody — opaque representations on a textual adapter cannot be inspected.
    const marker = 'SYNTHETIC_UNSUPPORTED_CREDENTIAL_82e1';
    const result = await new SyntheticStreamHarness(200, { 'content-type': 'application/octet-stream; name=leak' }, [Buffer.from(marker)]).send([marker]);

    expect(result.output).toHaveLength(0);
    expect(result.responseHeaders).toBeUndefined();
    expect(result.destroyError).toMatchObject({ code: 'invalid_upstream_response', status: 502, reason: 'upstream_media_type_unsupported' });
    expect(result.destroyError?.message).toContain('media type: application/octet-stream)');
    expect(result.destroyError?.message).not.toContain('leak');
  });

  it('still blocks a credential echoed in an untyped reply, even split across chunks', async() => {
    // risk: credential custody — accepting untyped bodies must not let a reflected token through.
    const marker = 'SYNTHETIC_UNTYPED_ECHO_CREDENTIAL_82e1';
    const reflected = `error: bad header Bearer ${ marker } rejected`;
    const split = reflected.indexOf(marker) + 10;
    const result = await new SyntheticStreamHarness(200, {}, [Buffer.from(reflected.slice(0, split)), Buffer.from(reflected.slice(split))]).send([marker]);

    expect(result.output.toString('utf8')).not.toContain(marker.slice(0, 10));
    expect(result.destroyError).toMatchObject({ code: 'invalid_upstream_response', message: 'Upstream response echoed a credential', reason: 'upstream_echoed_credential' });
  });

  it('streams a clean credential-bearing git pack byte-for-byte', async() => {
    // risk: availability of brokered git fetch/push — binary packs are not UTF-8 and must pass unchanged.
    const marker = 'SYNTHETIC_GIT_CREDENTIAL_82e1';
    const pack = Buffer.concat([Buffer.from('0008NAK\nPACK'), Buffer.from([0xff, 0xfe, 0x00, 0x80, 0xc3]), Buffer.alloc(4096, 0x5a)]);
    const result = await new SyntheticStreamHarness(200, { 'content-type': 'application/x-git-upload-pack-result' }, [
      pack.subarray(0, 7), pack.subarray(7, 2000), pack.subarray(2000),
    ]).send([marker], 'binary-stream', { operation: 'github.git', path: '/owner/repo.git/git-upload-pack' });

    expect(result.destroyError).toBeUndefined();
    expect(result.status).toBe(200);
    expect(result.output.equals(pack)).toBe(true);
  });

  it('blocks a git pack that echoes the credential split across chunks', async() => {
    // risk: credential custody — a reflected token in an opaque stream is caught across chunk boundaries.
    const marker = 'SYNTHETIC_GIT_ECHO_CREDENTIAL_82e1';
    const pack = Buffer.concat([Buffer.alloc(300, 0x41), Buffer.from(marker), Buffer.from([0xff, 0x00])]);
    const split = 300 + 12;
    const result = await new SyntheticStreamHarness(200, { 'content-type': 'application/x-git-receive-pack-result' }, [
      pack.subarray(0, split), pack.subarray(split),
    ]).send([marker], 'binary-stream', { operation: 'github.git', path: '/owner/repo.git/git-receive-pack' });

    expect(result.output.includes(Buffer.from(marker.slice(0, 12)))).toBe(false);
    expect(result.destroyError).toMatchObject({ code: 'invalid_upstream_response', message: 'Upstream response echoed a credential', reason: 'upstream_echoed_credential' });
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
