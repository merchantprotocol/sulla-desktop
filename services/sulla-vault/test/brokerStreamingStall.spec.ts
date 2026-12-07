// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createServer, request as httpRequest, type ClientRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { RequestOptions as HttpsRequestOptions } from 'node:https';
import { performance } from 'node:perf_hooks';

import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { BrokerExecuteRequest } from '../src/contracts.js';
import { BrokerExecutionService } from '../src/localAuthority/BrokerExecutionService.js';
import { BrokerCredentialFields } from '../src/localAuthority/BrokerCredentialFields.js';
import { BrokerStreamSender } from '../src/localAuthority/BrokerStreamSender.js';
import { CredentialStreamResponseGuard } from '../src/localAuthority/CredentialStreamResponseGuard.js';
import type { LocalAuthorityHost } from '../src/localAuthority/LocalAuthorityHost.js';
import { UpstreamHttpClient, type UpstreamHttpRequestFactory } from '../src/localAuthority/UpstreamHttpClient.js';
import type { BrokerStreamSink, PreparedBrokerRequest } from '../src/localAuthority/LocalAuthorityTypes.js';
import { CallTimeline, VaultCallMetrics } from '../src/observability/CallTimeline.js';

interface LocalUpstream {
  readonly port: number;
  readonly server: Server;
  close(): Promise<void>;
}

async function listen(handler: (request: IncomingMessage, response: ServerResponse) => void): Promise<LocalUpstream> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Synthetic upstream did not bind');
  return {
    port: address.port,
    server,
    async close() {
      server.closeAllConnections();
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

/** Adapts the real loopback HTTP server to the production client's HTTPS request seam. */
class LocalHttpUpstreamRequestFactory implements UpstreamHttpRequestFactory {
  constructor(private readonly port: number) {}

  request(options: HttpsRequestOptions, callback: (response: IncomingMessage) => void): ClientRequest {
    const request = httpRequest({
      hostname: '127.0.0.1',
      port: this.port,
      path: options.path,
      method: options.method,
      headers: options.headers,
      timeout: options.timeout,
    }, callback);
    request.once('socket', socket => socket.once('connect', () => {
      // UpstreamHttpClient owns a TLS-connect deadline even in this HTTP fixture.
      setImmediate(() => socket.emit('secureConnect'));
    }));
    return request;
  }
}

class RecordingSink implements BrokerStreamSink {
  readonly statuses: number[] = [];
  readonly chunks: Buffer[] = [];
  readonly writesAt: number[] = [];
  ended = false;
  destroyedWith?: Error;
  private abortCallback?: () => void;
  private firstWriteResolve!: () => void;
  readonly firstWrite = new Promise<void>(resolve => { this.firstWriteResolve = resolve; });

  start(status: number): void { this.statuses.push(status); }
  write(chunk: Buffer): boolean {
    this.chunks.push(Buffer.from(chunk));
    this.writesAt.push(performance.now());
    this.firstWriteResolve();
    return true;
  }
  onceDrain(): () => void { return () => {}; }
  reserveResponseBytes(): boolean { return true; }
  end(): void { this.ended = true; }
  destroy(error: Error): void { this.destroyedWith = error; }
  onAbort(callback: () => void): void { this.abortCallback = callback; }
  abort(): void { this.abortCallback?.(); }
  get body(): string { return Buffer.concat(this.chunks).toString('utf8'); }
}

const activeUpstreams: LocalUpstream[] = [];
afterEach(async() => {
  await Promise.all(activeUpstreams.splice(0).map(upstream => upstream.close()));
  vi.restoreAllMocks();
});

function senderFor(port: number): { sender: BrokerStreamSender; host: LocalAuthorityHost; prepared: PreparedBrokerRequest; input: BrokerExecuteRequest } {
  const target = Object.assign(new URL(`https://synthetic.example:${ port }/v1/messages`), {
    pinnedAddress: '127.0.0.1', pinnedFamily: 4 as const,
  });
  const host = {
    generation: 1,
    inFlight: new Set<ClientRequest>(),
    requireGeneration: () => {},
    brokerRedirectPolicy: { allowsGitHubLogRedirect: () => false },
  } as unknown as LocalAuthorityHost;
  const upstream = new UpstreamHttpClient(host, undefined, undefined, new LocalHttpUpstreamRequestFactory(port));
  Object.assign(host, { parts: { upstream } });
  return {
    sender: new BrokerStreamSender(host),
    host,
    prepared: {
      target,
      headers: { accept: 'text/event-stream', 'content-type': 'application/json' },
      body: undefined,
      secrets: ['synthetic-vault-response-credential-0123456789'],
      generation: 1,
      maxRequestBytes: 1024 * 1024,
    } as PreparedBrokerRequest,
    input: {
      operation: 'provider.cli',
      ref: { integrationId: 'anthropic', accountId: 'synthetic-account' },
      url: target.toString(),
      method: 'POST',
      injections: [],
      responseType: 'stream',
    } as BrokerExecuteRequest,
  };
}

function assembleClientDelta(output: readonly Buffer[], kind: 'text' | 'partial_json' | 'thinking' = 'text'): string {
  const field = kind === 'text' ? 'text' : kind;
  const deltaType = kind === 'text' ? 'text_delta' : kind === 'partial_json' ? 'input_json_delta' : 'thinking_delta';
  const values: string[] = [];
  for (const event of Buffer.concat([...output]).toString('utf8').split(/\r?\n\r?\n/).filter(Boolean)) {
    const data = event.split(/\r?\n/)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice('data:'.length).replace(/^ /, ''))
      .join('\n');
    if (!data || data === '[DONE]') continue;
    let payload: { type?: unknown; delta?: Record<string, unknown> };
    try { payload = JSON.parse(data) as typeof payload; } catch { continue; }
    if (payload.type === 'content_block_delta' && payload.delta?.type === deltaType && typeof payload.delta[field] === 'string') {
      values.push(payload.delta[field] as string);
    }
  }
  return values.join('');
}

describe('Vault credential response streaming', () => {
  it('settles invalid whole-body JSON inspection before sending response headers', async() => {
    const upstream = await listen((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"value":');
    });
    activeUpstreams.push(upstream);
    const { sender, prepared, input } = senderFor(upstream.port);
    const sink = new RecordingSink();
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await Promise.race([
      sender.sendStream(prepared, input, sink, new CallTimeline('synthetic-call-id', true, undefined, new VaultCallMetrics(), () => {}))
        .then(() => 'resolved', error => error),
      new Promise<'timed_out'>(resolve => setTimeout(() => resolve('timed_out'), 1_000)),
    ]);

    expect(result).toMatchObject({ code: 'invalid_upstream_response', status: 502, reason: 'response_uninspectable' });
    expect(sink.statuses).toEqual([]);
    expect(sink.destroyedWith).toBeUndefined();
    expect(warnings).toHaveBeenCalledTimes(1);
    expect(String(warnings.mock.calls[0][0])).toContain('"callId":"synthetic-call-id"');
    expect(String(warnings.mock.calls[0][0])).toContain('"stage":"before_output"');
    expect(String(warnings.mock.calls[0][0])).not.toContain(prepared.secrets[0]);
  });

  it('finishes an SSE response promptly with a parsed terminal error when a frame cannot be inspected', async() => {
    const upstream = await listen((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end('data: {"delta":}\n\n');
    });
    activeUpstreams.push(upstream);
    const { sender, prepared, input } = senderFor(upstream.port);
    const sink = new RecordingSink();
    const send = sender.sendStream(prepared, input, sink, new CallTimeline('synthetic-call-id', true, undefined, new VaultCallMetrics(), () => {}));
    const result = await Promise.race([
      send.then(() => ({ kind: 'resolved' as const }), error => ({ kind: 'rejected' as const, error })),
      new Promise<{ kind: 'timed_out' }>(resolve => setTimeout(() => resolve({ kind: 'timed_out' }), 1_000)),
    ]);

    expect(result).toMatchObject({ kind: 'rejected', error: { code: 'invalid_upstream_response', status: 502 } });
    expect(sink.statuses).toEqual([200]);
    const terminalFrames = sink.body.split(/\r?\n\r?\n/).filter(frame => frame.trim()).map(frame => {
      const lines = frame.split(/\r?\n/);
      return {
        event: lines.find(line => line.startsWith('event:'))?.slice(6).trim(),
        data: JSON.parse(lines.filter(line => line.startsWith('data:'))
          .map(line => line.slice(5).replace(/^ /, '')).join('\n')) as unknown,
      };
    });
    expect(terminalFrames).toHaveLength(1);
    expect(terminalFrames[0]).toMatchObject({
      event: 'error',
      data: { type: 'error', error: { type: 'invalid_request_error' }, retryable: false },
    });
    expect(sink.ended).toBe(true);
    expect(sink.destroyedWith).toBeUndefined();
  });

  it('forwards each complete inspected SSE frame before a delayed later frame arrives', async() => {
    let firstFrameSentAt = 0;
    const laterFrameDelayMs = 180;
    const upstream = await listen((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      firstFrameSentAt = performance.now();
      response.write('data: {"type":"delta","text":"first"}\n\n');
      setTimeout(() => response.end('data: {"type":"delta","text":"second"}\n\n'), laterFrameDelayMs);
    });
    activeUpstreams.push(upstream);
    const { sender, prepared, input } = senderFor(upstream.port);
    const sink = new RecordingSink();
    const sending = sender.sendStream(prepared, input, sink);
    await Promise.race([
      sink.firstWrite,
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('complete SSE frame was not forwarded promptly')), 120)),
    ]);

    expect(sink.writesAt[0] - firstFrameSentAt).toBeLessThan(laterFrameDelayMs - 40);
    expect(sink.body).toContain('"first"');
    await sending;
    expect(sink.body).toContain('"second"');
  });

  it('records a mid-stream credential rejection as a denial for the audit caller', async() => {
    const upstream = await listen((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end('data: {"delta":}\n\n');
    });
    activeUpstreams.push(upstream);
    const { sender, host, prepared, input } = senderFor(upstream.port);
    const sink = new RecordingSink();
    const auditBrokerDenial = vi.fn();
    const audit = vi.fn();
    const brokerUpstream = host.parts.upstream;
    Object.assign(host, { parts: {
      upstream: brokerUpstream,
      brokerRequests: {
        validateBrokerRequestIdentity: () => {},
        prepareBrokerRequest: async() => prepared,
      },
      streams: sender,
      brokerAudit: { auditBrokerDenial, audit },
    } });
    const service = new BrokerExecutionService(host);

    const result = await Promise.race([
      service.executeStream(input, 'synthetic-service', 'synthetic-token', sink)
        .then(() => ({ kind: 'resolved' as const }), error => ({ kind: 'rejected' as const, error })),
      new Promise<{ kind: 'timed_out' }>(resolve => setTimeout(() => resolve({ kind: 'timed_out' }), 1_000)),
    ]);

    expect(result).toMatchObject({ kind: 'rejected', error: { code: 'invalid_upstream_response', guardRejection: true } });
    expect(auditBrokerDenial).toHaveBeenCalledWith(input, 'invalid_upstream_response');
    expect(audit).not.toHaveBeenCalled();
    expect(sink.ended).toBe(true);
    expect(sink.destroyedWith).toBeUndefined();
  });

  it('redacts or rejects every response credential variant under randomized network chunk splits', () => {
    const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_/.+%?=\\"';
    const secretArbitrary = fc.array(fc.constantFrom(...alphabet), { minLength: 24, maxLength: 40 })
      .map(characters => `synthetic\\"-${ characters.join('') }`);
    fc.assert(fc.property(secretArbitrary, fc.integer(), (secret, seed) => {
      const variants = BrokerCredentialFields.responseCredentialVariants([secret]);
      let random = seed >>> 0;
      const nextRandom = () => {
        random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
        return random;
      };
      for (const [index, variant] of variants.entries()) {
        const frame = index % 3 === 0
          ? `data: ${ JSON.stringify({ delta: `value-${ variant }-tail` }) }\n\n`
          : index % 3 === 1
            ? `data: echoed ${ variant }\n\n`
            : `id: ${ variant }\ndata: [DONE]\n\n`;
        const bytes = Buffer.from(frame, 'utf8');
        const splitPoints = new Set<number>([0, bytes.byteLength]);
        const variantAt = bytes.indexOf(Buffer.from(variant, 'utf8'));
        if (variantAt >= 0 && variant.length > 1) splitPoints.add(variantAt + Math.floor(variant.length / 2));
        const delimiterAt = bytes.indexOf(Buffer.from('\n\n'));
        if (delimiterAt >= 0) splitPoints.add(delimiterAt + 1);
        let offset = 0;
        while (offset < bytes.byteLength) {
          offset = Math.min(bytes.byteLength, offset + 1 + (nextRandom() % 19));
          splitPoints.add(offset);
        }
        const points = [...splitPoints].sort((left, right) => left - right);
        const chunks = points.slice(1).map((end, point) => bytes.subarray(points[point], end));
        const guard = new CredentialStreamResponseGuard([secret], 'event-stream', bytes.byteLength + 1);
        const output: Buffer[] = [];
        let failed = false;
        for (const chunk of chunks) {
          try { output.push(...guard.push(chunk)); }
          catch { failed = true; break; }
        }
        if (!failed) {
          try { output.push(...guard.finish()); }
          catch { /* Uninspectable/echoing frames are rejected before they are emitted. */ }
        }
        for (const safeFrame of output) {
          const text = safeFrame.toString('utf8');
          expect(text.endsWith('\n\n') || text.endsWith('\r\n\r\n')).toBe(true);
          expect(variants.some(responseVariant => text.includes(responseVariant))).toBe(false);
          expect(text.includes(secret)).toBe(false);
        }
      }
    }), { numRuns: 60, seed: 20261206 });
  });

  it('emits each complete inspected NDJSON line without waiting for another line', () => {
    const secret = 'synthetic-ndjson-response-secret-0123456789';
    const guard = new CredentialStreamResponseGuard([secret], 'ndjson', 4096);
    const output = guard.push(Buffer.from('{"delta":"first"}\n', 'utf8'));

    expect(output).toHaveLength(1);
    expect(output[0].toString('utf8')).toBe('{"delta":"first"}\n');
  });

  it('streams a delta that ends in a public credential prefix without rejecting the reply', () => {
    // risk: availability — model text about token formats must not kill a reply just because it shares a credential's public prefix.
    const secret = 'sk-ant-oat01-synthetic-response-secret-0123456789';
    const frame = `event: content_block_delta\ndata: ${ JSON.stringify({ delta: { text: 'Anthropic OAuth tokens start with sk-ant-oat01-' } }) }\n\n`;
    const guard = new CredentialStreamResponseGuard([secret], 'event-stream', 4096);

    const output = guard.push(Buffer.from(frame, 'utf8'));

    expect(output.map(chunk => chunk.toString('utf8')).join('')).toContain('sk-ant-oat01-');
    expect(guard.finish()).toEqual([]);
  });
  it('never emits a line-break-bearing credential variant split across NDJSON records or SSE events', () => {
    // risk: credential leak — a secret containing record framing must not straddle two separately emitted frames.
    const cases: Array<{
      secret: string;
      format: 'ndjson' | 'event-stream';
      body: string;
      firstPush?: { frame: string; protectedSuffixPrefix: string };
    }> = [
      { secret: 'synthetic-prefix"\n"synthetic-suffix', format: 'ndjson', body: '"synthetic-prefix"\n"synthetic-suffix"\n' },
      {
        secret: 'synthetic-prefix\n\ndata: synthetic-suffix',
        format: 'event-stream',
        body: 'data: synthetic-prefix\n\ndata: synthetic-suffix\n\n',
        firstPush: { frame: 'data: synthetic-prefix\n\n', protectedSuffixPrefix: 'synthetic-prefix\n\n' },
      },
      { secret: 'synthetic-prefix\r\n\r\ndata: synthetic-suffix', format: 'event-stream', body: 'data: synthetic-prefix\r\n\r\ndata: synthetic-suffix' },
    ];
    for (const { secret, format, body, firstPush } of cases) {
      const variants = BrokerCredentialFields.responseCredentialVariants([secret]);
      const bytes = Buffer.from(body, 'utf8');
      for (let split = 1; split < bytes.byteLength; split++) {
        const guard = new CredentialStreamResponseGuard([secret], format, 4096);
        const output: Buffer[] = [];
        let failed = false;
        for (const [chunkIndex, chunk] of [bytes.subarray(0, split), bytes.subarray(split)].entries()) {
          try {
            const released = guard.push(chunk);
            output.push(...released);
          } catch {
            failed = true;
            break;
          }
          if (chunkIndex === 0 && firstPush && split === Buffer.byteLength(firstPush.frame, 'utf8')) {
            expect(Buffer.concat(output).toString('utf8')).not.toContain(firstPush.protectedSuffixPrefix);
          }
        }
        if (!failed) {
          try {
            const released = guard.finish();
            output.push(...released);
          } catch { /* Rejecting the reply is safe; emitted bytes are still checked below. */ }
        }
        const emitted = Buffer.concat(output).toString('utf8');
        expect(variants.some(variant => emitted.includes(variant))).toBe(false);
      }
    }
  });
  it('does not emit a credential reconstructed across decoded SSE deltas split inside a UTF-8 character', () => {
    const secret = 'synthetic-prefix-雪-credential-0123456789';
    const frame = (text: string) => `event: content_block_delta\ndata: ${ JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }) }\n\n`;
    const bytes = Buffer.from(`${ frame('synthetic-prefix-') }${ frame('雪-credential-0123456789') }`, 'utf8');
    const multibyteStart = bytes.indexOf(Buffer.from('雪', 'utf8'));
    const split = multibyteStart + 1;
    const guard = new CredentialStreamResponseGuard([secret], 'event-stream', 4096);
    const output: Buffer[] = [];
    let failed = false;

    for (const chunk of [bytes.subarray(0, split), bytes.subarray(split)]) {
      try {
        const released = guard.push(chunk);
        output.push(...released);
      } catch {
        failed = true;
        break;
      }
    }
    if (!failed) {
      try {
        const released = guard.finish();
        output.push(...released);
      } catch { /* The previously released bytes remain evidence even if finish rejects. */ }
    }

    const assembledDelta = Buffer.concat(output).toString('utf8')
      .split(/\r?\n\r?\n/)
      .filter(Boolean)
      .map(event => {
        const data = event.split(/\r?\n/)
          .filter(line => line.startsWith('data:'))
          .map(line => line.slice('data:'.length).replace(/^ /, ''))
          .join('\n');
        const payload = JSON.parse(data) as { delta?: { text?: unknown } };
        return typeof payload.delta?.text === 'string' ? payload.delta.text : '';
      })
      .join('');

    expect(assembledDelta).not.toContain(secret);
  });
  it.each([
    ['two deltas', ['synthetic-prefix-', '雪-credential-0123456789']],
    ['three deltas', ['synthetic-', 'prefix-雪-', 'credential-0123456789']],
  ])('rejects a credential split across %s without releasing its held bytes', (_name, pieces) => {
    const secret = 'synthetic-prefix-雪-credential-0123456789';
    const frame = (text: string) => `event: content_block_delta\ndata: ${ JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }) }\n\n`;
    const guard = new CredentialStreamResponseGuard([secret], 'event-stream', 4096);
    const output: Buffer[] = [];
    let rejected = false;
    for (const text of pieces) {
      try { output.push(...guard.push(Buffer.from(frame(text), 'utf8'))); }
      catch { rejected = true; break; }
    }

    expect(rejected).toBe(true);
    expect(assembleClientDelta(output)).not.toContain(secret);
  });
  it('preserves client-visible text order across interleaved benign blocks', () => {
    const secret = 'Monday-potential-credential-0123456789';
    const frame = (index: number, text: string) => `event: content_block_delta\ndata: ${ JSON.stringify({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } }) }\n\n`;
    const guard = new CredentialStreamResponseGuard([secret], 'event-stream', 4096);
    const output = [
      frame(0, 'Mon'),
      `event: content_block_stop\ndata: ${ JSON.stringify({ type: 'content_block_stop', index: 0 }) }\n\n`,
      frame(1, 'day is sunny.'),
    ].flatMap(value => guard.push(Buffer.from(value, 'utf8')));
    output.push(...guard.finish());

    expect(assembleClientDelta(output)).toBe('Monday is sunny.');
  });
  it.each([
    ['content block boundary', `event: content_block_stop\ndata: ${ JSON.stringify({ type: 'content_block_stop', index: 0 }) }\n\n`],
    ['message boundary', `event: message_stop\ndata: ${ JSON.stringify({ type: 'message_stop' }) }\n\n`],
  ])('detects client-assembled text credentials across a %s', (_boundary, boundary) => {
    const secret = 'synthetic-prefix-credential-0123456789';
    const frame = (text: string, index?: number) => `event: content_block_delta\ndata: ${ JSON.stringify({ type: 'content_block_delta', ...(index === undefined ? {} : { index }), delta: { type: 'text_delta', text } }) }\n\n`;
    const guard = new CredentialStreamResponseGuard([secret], 'event-stream', 4096);
    const output = [...guard.push(Buffer.from(frame('synthetic-prefix-'), 'utf8'))];
    output.push(...guard.push(Buffer.from(boundary, 'utf8')));

    expect(() => guard.push(Buffer.from(frame('credential-0123456789', 4), 'utf8'))).toThrow();
    expect(assembleClientDelta(output)).not.toContain(secret);
  });
  it.each([
    ['partial_json', { type: 'input_json_delta', partial_json: 'synthetic-prefix-' }, { type: 'input_json_delta', partial_json: 'credential-0123456789' }],
    ['thinking', { type: 'thinking_delta', thinking: 'synthetic-prefix-' }, { type: 'thinking_delta', thinking: 'credential-0123456789' }],
  ] as const)('detects credentials split across client-assembled %s deltas', (kind, firstDelta, secondDelta) => {
    const secret = 'synthetic-prefix-credential-0123456789';
    const frame = (delta: object, index: number) => `event: content_block_delta\ndata: ${ JSON.stringify({ type: 'content_block_delta', index, delta }) }\n\n`;
    const guard = new CredentialStreamResponseGuard([secret], 'event-stream', 4096);
    const output = [...guard.push(Buffer.from(frame(firstDelta, 0), 'utf8'))];

    expect(() => guard.push(Buffer.from(frame(secondDelta, 1), 'utf8'))).toThrow();
    expect(assembleClientDelta(output, kind)).not.toContain(secret);
  });
  it('accepts a client-visible text delta with no index', () => {
    const guard = new CredentialStreamResponseGuard(['synthetic-credential-0123456789'], 'event-stream', 4096);
    const frame = `event: content_block_delta\ndata: ${ JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'index-free text' } }) }\n\n`;

    expect(assembleClientDelta(guard.push(Buffer.from(frame, 'utf8')))).toBe('index-free text');
  });
  it('classifies a decoded delta by payload type before the SSE event name', () => {
    const secret = 'synthetic-prefix-credential-0123456789';
    const frame = (text: string) => `event: message_stop\ndata: ${ JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text } }) }\n\n`;
    const guard = new CredentialStreamResponseGuard([secret], 'event-stream', 4096);
    const output = [...guard.push(Buffer.from(frame('synthetic-prefix-'), 'utf8'))];

    expect(() => guard.push(Buffer.from(frame('credential-0123456789'), 'utf8'))).toThrow();
    expect(assembleClientDelta(output)).not.toContain(secret);
  });
  it('flushes pending benign text before a provider error event', () => {
    const prefix = 'synthetic-prefix-';
    const guard = new CredentialStreamResponseGuard(['synthetic-prefix-credential-0123456789'], 'event-stream', 4096);
    const delta = `event: content_block_delta\ndata: ${ JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: prefix } }) }\n\n`;
    const providerError = `event: error\ndata: ${ JSON.stringify({ type: 'error', error: { message: 'synthetic provider failure' } }) }\n\n`;
    const output = [...guard.push(Buffer.from(delta, 'utf8')), ...guard.push(Buffer.from(providerError, 'utf8'))];
    const emitted = Buffer.concat(output).toString('utf8');

    expect(assembleClientDelta(output)).toBe(prefix);
    expect(emitted.indexOf('event: content_block_delta')).toBeLessThan(emitted.indexOf('event: error'));
  });
  it('fails closed when aggregate decoded-delta pending bytes exceed the budget', () => {
    const guard = new CredentialStreamResponseGuard(['synthetic-credential-0123456789'], 'event-stream', 4096, 256);
    const prefix = `event: content_block_delta\ndata: ${ JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'synthetic-' } }) }\n\n`;
    guard.push(Buffer.from(prefix, 'utf8'));
    let failure: unknown;
    for (let index = 0; index < 100 && !failure; index++) {
      try { guard.push(Buffer.from(': ping\n\n', 'utf8')); }
      catch (error) { failure = error; }
    }

    expect(failure).toMatchObject({ reason: 'response_uninspectable', checkName: 'decoded_delta_pending_bytes' });
  });
  it('preserves text without a credential candidate across decoded deltas', () => {
    const pieces = ['ordinary ', 'synthetic-prefix-', ' not-a-credential ', 'continues'];
    const frame = (text: string) => `event: content_block_delta\ndata: ${ JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }) }\n\n`;
    const guard = new CredentialStreamResponseGuard(['synthetic-credential-0123456789'], 'event-stream', 4096);
    const output = pieces.flatMap(text => guard.push(Buffer.from(frame(text), 'utf8')));
    output.push(...guard.finish());
    const emitted = Buffer.concat(output).toString('utf8');
    const deltas = emitted.split(/\r?\n\r?\n/).filter(Boolean).map(event => {
      const data = event.split(/\r?\n/).find(line => line.startsWith('data:'))?.slice(5).replace(/^ /, '');
      return data ? (JSON.parse(data) as { delta?: { text?: string } }).delta?.text ?? '' : '';
    }).join('');

    expect(deltas).toBe(pieces.join(''));
  });
  it.each(['content_block_stop', 'message_stop', 'stream end'])('flushes a legitimate held prefix at %s', stop => {
    const prefix = 'synthetic-prefix-';
    const guard = new CredentialStreamResponseGuard(['synthetic-prefix-credential-0123456789'], 'event-stream', 4096);
    const delta = `event: content_block_delta\ndata: ${ JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: prefix } }) }\n\n`;
    const output = [...guard.push(Buffer.from(delta, 'utf8'))];
    if (stop === 'content_block_stop') {
      output.push(...guard.push(Buffer.from(`event: content_block_stop\ndata: ${ JSON.stringify({ type: stop, index: 0 }) }\n\n`, 'utf8')));
    } else if (stop === 'message_stop') {
      output.push(...guard.push(Buffer.from(`event: message_stop\ndata: ${ JSON.stringify({ type: stop }) }\n\n`, 'utf8')));
    }
    output.push(...guard.finish());
    const emitted = Buffer.concat(output).toString('utf8');
    const deltas = emitted.split(/\r?\n\r?\n/).filter(Boolean).map(event => {
      const data = event.split(/\r?\n/).find(line => line.startsWith('data:'))?.slice(5).replace(/^ /, '');
      return data ? (JSON.parse(data) as { delta?: { text?: string } }).delta?.text ?? '' : '';
    }).join('');

    expect(deltas).toBe(prefix);
  });
  it('delivers a complete safe SSE frame promptly when a line-break-bearing credential is present', () => {
    // risk: availability — the cross-frame fallback must not withhold whole safe frames until the stream ends.
    for (const secret of ['synthetic-line-break\nsecret', `synthetic-long\n${ 'x'.repeat(60_000) }`]) {
      const guard = new CredentialStreamResponseGuard([secret], 'event-stream', 1 << 20);
      const frame = 'data: {"delta":"hello"}\n\n';

      const output = guard.push(Buffer.from(frame, 'utf8'));

      expect(Buffer.concat(output).toString('utf8')).toBe(frame);
    }
  });
});
