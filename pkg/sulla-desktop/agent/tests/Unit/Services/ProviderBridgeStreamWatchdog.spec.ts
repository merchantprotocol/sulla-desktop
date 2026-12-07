// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { request as httpRequest, ServerResponse, type IncomingMessage } from 'node:http';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ProviderCliBridgeService,
  type ProviderCliBridgeLease,
  type ProviderCliBridgeOptions,
} from '../../../../vault-broker/providerCliBridge';

const now = Math.floor(Date.now() / 1000);
const context = {
  v: 1, iss: 'sulla-desktop', aud: 'sulla-tools', sub: 'synthetic-user', agent_id: 'synthetic-agent', pod_id: 'synthetic-pod',
  thread_id: 'synthetic-thread', job_id: 'synthetic-job', device_id: 'synthetic-device',
  credential_scope: { integration_id: 'anthropic', account_id: 'synthetic-account' }, scopes: [], iat: now, exp: now + 300, jti: 'synthetic-jti',
} as any;

class DeferredVaultBroker {
  aborted = false;
  private resolveHeaders?: (response: Response) => void;
  private rejectHeaders?: (error: Error) => void;
  requestFor = (_context: unknown, request: unknown) => request;

  constructor(private readonly immediateResponse?: Response) {}

  executeProviderStream = (_request: unknown, signal: AbortSignal | undefined, _callId: string, onRequestSent?: () => void) => {
    onRequestSent?.();
    signal?.addEventListener('abort', () => { this.aborted = true; }, { once: true });
    if (this.immediateResponse) return Promise.resolve(this.immediateResponse);
    return new Promise<Response>((resolve, reject) => {
      this.resolveHeaders = resolve;
      this.rejectHeaders = reject;
      signal?.addEventListener('abort', () => {
        this.aborted = true;
        reject(new Error('synthetic Vault request aborted'));
      }, { once: true });
    });
  };

  sendHeaders(response: Response): void { this.resolveHeaders?.(response); }
  sendNoHeaders(): void { this.rejectHeaders?.(new Error('synthetic Vault request failed')); }
}

const leases: ProviderCliBridgeLease[] = [];
afterEach(async() => {
  await Promise.all(leases.splice(0).map(lease => lease.close()));
  vi.restoreAllMocks();
});

function post(url: string, token: string, body: string): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, {
      method: 'POST',
      agent: false,
      headers: {
        authorization: `Bearer ${ token }`,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      },
    }, response => {
      response.on('error', () => {});
      resolve(response);
    });
    request.once('error', reject);
    request.end(body);
  });
}

function openBridge(broker: DeferredVaultBroker, timeoutMs: number) {
  const service = new ProviderCliBridgeService(() => { throw new Error('test broker must be injected'); }, timeoutMs);
  return service.create({
    context,
    provider: 'claude-code',
    authMode: 'api-key',
    accountId: 'synthetic-account',
    broker: broker as unknown as ProviderCliBridgeOptions['broker'],
  }).then(lease => {
    leases.push(lease);
    return lease;
  });
}

function requestUrl(lease: ProviderCliBridgeLease): string {
  return `${ lease.config.baseUrl }/v1/messages`;
}

function token(lease: ProviderCliBridgeLease): string {
  return lease.config.environment.ANTHROPIC_API_KEY;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

function within<T>(promise: Promise<T>, milliseconds: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), milliseconds);
    promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}

async function readBody(response: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of response) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function streamedResponse(chunks: readonly string[], intervalMs: number): Response {
  let index = 0;
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      const sendNext = () => {
        if (index >= chunks.length) {
          controller.close();
          return;
        }
        controller.enqueue(new TextEncoder().encode(chunks[index++]));
        if (index < chunks.length) setTimeout(sendNext, intervalMs);
        else controller.close();
      };
      sendNext();
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

describe('provider bridge upstream read failure', () => {
  it('closes the CLI response prematurely when the Vault body errors after headers were sent', async() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let failBody: ((error: Error) => void) | undefined;
    const broker = new DeferredVaultBroker(new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('event: ping\ndata: {}\n\n'));
        failBody = error => controller.error(error);
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    // A watchdog far beyond the test bound proves the close comes from the read error, not the timer.
    const lease = await openBridge(broker, 60_000);
    const response = await within(
      post(requestUrl(lease), token(lease), '{"model":"claude-opus-4","stream":true}'), 1_000,
      'bridge did not send headers for a streaming Vault response',
    );
    const firstChunk = new Promise<string>(resolve => response.once('data', chunk => resolve(String(chunk))));
    expect(await within(firstChunk, 1_000, 'first Vault chunk did not reach the CLI')).toContain('event: ping');
    const closed = new Promise<void>(resolve => response.once('close', resolve));
    failBody?.(new Error('synthetic Vault body read failure'));
    await within(closed, 1_000, 'CLI response stayed open after the Vault body failed mid-stream');

    expect(response.statusCode).toBe(200);
    expect(response.complete).toBe(false);
  });
});

describe('provider bridge stream silence watchdog', () => {
  it('destroys a client response after a silent Vault body and cancels that Vault stream', async() => {
    const warnings: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { warnings.push(args.map(String).join(' ')); });
    const broker = new DeferredVaultBroker(new Response(new ReadableStream<Uint8Array>({ start() {} }), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }));
    const lease = await openBridge(broker, 50);
    const response = await within(
      post(requestUrl(lease), token(lease), '{"model":"claude-opus-4","stream":true}'), 1_000,
      'silent Vault body did not destroy the client response promptly',
    );
    const closed = response.destroyed
      ? Promise.resolve()
      : new Promise<void>(resolve => response.once('close', resolve));
    await within(closed, 1_000, 'silent Vault response remained open beyond the watchdog bound');

    expect(response.destroyed).toBe(true);
    expect(response.complete).toBe(false);
    expect(broker.aborted).toBe(true);
    expect(warnings.filter(line => line.includes('delivery_gap_timeout=1s, no Vault body bytes'))).toHaveLength(1);
    expect(warnings.join('\n')).not.toContain('claude-opus-4');
  });

  it('returns a retryable error when a stream:true request receives no Vault headers', async() => {
    const broker = new DeferredVaultBroker();
    const lease = await openBridge(broker, 50);
    const response = await within(
      post(requestUrl(lease), token(lease), '{"model":"claude-opus-4","stream":true}'), 1_000,
      'stream:true request did not receive a retryable timeout response',
    );
    const body = await readBody(response);

    expect(response.statusCode).toBe(503);
    expect(response.headers['retry-after']).toBeDefined();
    expect(response.headers['x-should-retry']).toBe('true');
    expect(body).toContain('provider_bridge_unavailable');
    expect(broker.aborted).toBe(true);
  });

  it('does not apply the pre-header timeout to a stream:false JSON request', async() => {
    const broker = new DeferredVaultBroker();
    const lease = await openBridge(broker, 50);
    let responseReceived = false;
    const responsePromise = post(requestUrl(lease), token(lease), '{"model":"claude-opus-4","stream":false}')
      .then(response => { responseReceived = true; return response; });
    await delay(120);

    expect(responseReceived).toBe(false);
    expect(broker.aborted).toBe(false);
    broker.sendHeaders(new Response('synthetic non-stream response', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
    const response = await responsePromise;

    expect(response.statusCode).toBe(200);
    expect(await readBody(response)).toBe('synthetic non-stream response');
  });

  it('keeps a healthy stream open longer than the delivery deadline when chunks keep arriving', async() => {
    const timeoutMs = 300;
    const chunks = Array.from({ length: 6 }, (_value, index) => `data: chunk-${ index }\n\n`);
    const broker = new DeferredVaultBroker(streamedResponse(chunks, 90));
    const lease = await openBridge(broker, timeoutMs);
    const response = await within(
      post(requestUrl(lease), token(lease), '{"model":"claude-opus-4","stream":true}'), 1_000,
      'healthy stream did not send headers promptly',
    );
    const body = await within(readBody(response), 2_000, 'healthy long stream was cut off despite ongoing chunks');

    expect(body).toBe(chunks.join(''));
    expect(broker.aborted).toBe(false);
  });

  it('counts partial-frame bytes as Vault body delivery progress', async() => {
    const timeoutMs = 300;
    const chunks = [
      'event: content_block_delta\n',
      'data: {"delta":',
      '{"text":"still',
      ' progressing"}}',
      '\n\n',
    ];
    const broker = new DeferredVaultBroker(streamedResponse(chunks, 90));
    const lease = await openBridge(broker, timeoutMs);
    const response = await within(
      post(requestUrl(lease), token(lease), '{"model":"claude-opus-4","stream":true}'), 1_000,
      'partial-frame stream did not send headers promptly',
    );
    const body = await within(readBody(response), 2_000, 'partial-frame progress was mistaken for a silent stream');

    expect(body).toBe(chunks.join(''));
    expect(broker.aborted).toBe(false);
  });

  it('pauses the delivery deadline while waiting for a downstream drain', async() => {
    const timeoutMs = 100;
    const originalWrite = ServerResponse.prototype.write;
    let delayedDrain = false;
    vi.spyOn(ServerResponse.prototype, 'write').mockImplementation(function(this: ServerResponse, ...args: Parameters<typeof originalWrite>) {
      const wrote = Reflect.apply(originalWrite, this, args) as boolean;
      if (delayedDrain) return wrote;
      delayedDrain = true;
      setTimeout(() => this.emit('drain'), timeoutMs * 7);
      return false;
    });
    const broker = new DeferredVaultBroker(streamedResponse(['data: backpressured\n\n'], 0));
    const lease = await openBridge(broker, timeoutMs);
    const response = await within(
      post(requestUrl(lease), token(lease), '{"model":"claude-opus-4","stream":true}'), 1_000,
      'backpressured stream did not send headers promptly',
    );

    await delay(timeoutMs * 3);
    expect(delayedDrain).toBe(true);
    expect(response.destroyed).toBe(false);
    expect(broker.aborted).toBe(false);
    expect(await within(readBody(response), 1_000, 'stream did not resume after the downstream drain')).toBe('data: backpressured\n\n');
  });
});
