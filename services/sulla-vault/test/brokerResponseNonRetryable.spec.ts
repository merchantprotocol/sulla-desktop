// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import express from 'express';
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type Server } from 'node:http';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { BrokerStreamSink } from '../src/localAuthority/LocalAuthorityTypes.js';
import { LocalVaultError } from '../src/localAuthority/LocalVaultError.js';
import { CredentialBufferedResponseHandler } from '../src/localAuthority/CredentialBufferedResponseHandler.js';
import { BrokerExecutionRoutes } from '../src/http/BrokerExecutionRoutes.js';
import { VaultErrorHandler } from '../src/http/VaultErrorHandler.js';
import { CallTimeline, VaultCallMetrics } from '../src/observability/CallTimeline.js';
import { LocalUpstream, credentialStreamSender } from './support/LocalUpstreamHarness.js';

const TEST_REQUEST_ID = 'synthetic-request-id';
const TEST_CREDENTIAL = 'synthetic-vault-credential-never-log-0123456789';
const PRIVATE_UPSTREAM_MARKER = 'private-upstream-payload-marker';
const activeUpstreams: LocalUpstream[] = [];
const activeServers: Server[] = [];

afterEach(async() => {
  await Promise.all(activeUpstreams.splice(0).map(upstream => upstream.close()));
  await Promise.all(activeServers.splice(0).map(server => new Promise<void>(resolve => {
    server.closeAllConnections();
    if (!server.listening) { resolve(); return; }
    server.close(() => resolve());
  })));
  vi.restoreAllMocks();
});

function timeline(): CallTimeline {
  return new CallTimeline(TEST_REQUEST_ID, true, undefined, new VaultCallMetrics(), () => {});
}

function brokerApp(
  sender: ReturnType<typeof credentialStreamSender>['sender'],
  prepared: ReturnType<typeof credentialStreamSender>['prepared'],
  input: ReturnType<typeof credentialStreamSender>['input'],
): express.Express {
  const app = express();
  app.post('/v1/broker/execute-stream', (_request, response, next) => {
    const sink: BrokerStreamSink = {
      start(status, headers) {
        response.status(status);
        for (const [name, value] of Object.entries(headers)) response.setHeader(name, value);
        response.flushHeaders();
      },
      write: chunk => response.write(chunk),
      onceDrain: callback => {
        response.once('drain', callback);
        return () => response.removeListener('drain', callback);
      },
      reserveResponseBytes: () => true,
      end: () => response.end(),
      destroy: error => response.destroy(error),
      onAbort: () => {},
    };
    void sender.sendStream(prepared, input, sink, timeline()).catch(next);
  });
  new VaultErrorHandler().register(app);
  return app;
}

async function listen(app: express.Express): Promise<string> {
  const server = app.listen(0, '127.0.0.1');
  activeServers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.once('listening', () => { server.off('error', reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Synthetic broker server did not bind');
  return `http://127.0.0.1:${ address.port }/v1/broker/execute-stream`;
}

function requestBroker(url: string): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { method: 'POST' }, response => {
      const chunks: Buffer[] = [];
      response.on('data', chunk => chunks.push(Buffer.from(chunk)));
      response.once('error', reject);
      response.once('end', () => resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    request.once('error', reject);
    request.setTimeout(3_000, () => request.destroy(new Error('Synthetic broker request timed out')));
    request.end();
  });
}

function logRecord(warnings: ReturnType<typeof vi.spyOn>): Record<string, unknown> {
  const line = String(warnings.mock.calls[0]?.[0] ?? '');
  return JSON.parse(line.slice(line.indexOf('{')));
}

describe('Vault response inspection rejections', () => {
  it('returns pre-output inspection failures as a non-retryable HTTP error and logs only safe metadata', async() => {
    const upstreamBody = `{"private":"${ PRIVATE_UPSTREAM_MARKER }",`;
    const upstream = await LocalUpstream.listen((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(upstreamBody);
    });
    activeUpstreams.push(upstream);
    const { sender, prepared, input } = credentialStreamSender(upstream.port, TEST_CREDENTIAL);
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const response = await requestBroker(await listen(brokerApp(sender, prepared, input)));
    const body = JSON.parse(response.body) as {
      type?: string; error?: string; message?: string; reason?: string; retryable?: boolean;
    };

    expect(response.status).toBe(502);
    expect(response.headers['x-should-retry']).toBe('false');
    expect(body).toMatchObject({
      type: 'invalid_request_error',
      error: 'invalid_upstream_response',
      reason: 'response_uninspectable',
      retryable: false,
    });
    expect(body.message).toMatch(/vault.*blocked.*safely/i);
    expect(JSON.stringify(body)).not.toContain(TEST_CREDENTIAL);
    expect(JSON.stringify(body)).not.toContain(PRIVATE_UPSTREAM_MARKER);

    expect(warnings).toHaveBeenCalledTimes(1);
    expect(logRecord(warnings)).toMatchObject({
      rejectionClass: 'response_uninspectable',
      checkName: 'json_response_inspection',
      providerHost: 'synthetic.example',
      requestId: TEST_REQUEST_ID,
      bytesSeen: Buffer.byteLength(upstreamBody),
    });
    expect(String(warnings.mock.calls[0][0])).not.toContain(TEST_CREDENTIAL);
    expect(String(warnings.mock.calls[0][0])).not.toContain(PRIVATE_UPSTREAM_MARKER);
  });

  it('logs credential variant preflight rejections with zero bytes seen', async() => {
    const upstream = await LocalUpstream.listen((_request, response) => response.end('unused'));
    activeUpstreams.push(upstream);
    const { sender, prepared, input } = credentialStreamSender(upstream.port, TEST_CREDENTIAL);
    Object.assign(prepared, { secrets: Array.from({ length: 500 }, (_, index) => `synthetic-secret-${ index }`) });
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const response = await requestBroker(await listen(brokerApp(sender, prepared, input)));
    const body = JSON.parse(response.body) as { error?: string; retryable?: boolean };

    expect(response.status).toBe(502);
    expect(body).toMatchObject({ error: 'invalid_upstream_response', retryable: false });
    expect(warnings).toHaveBeenCalledTimes(1);
    expect(logRecord(warnings)).toMatchObject({
      rejectionClass: 'response_uninspectable',
      checkName: 'credential_variant_limit',
      providerHost: 'synthetic.example',
      requestId: TEST_REQUEST_ID,
      bytesSeen: 0,
    });
    expect(String(warnings.mock.calls[0][0])).not.toContain(TEST_CREDENTIAL);
  });

  it('strips provider-forged Vault denial headers before a broker caller can see them', async() => {
    const upstream = await LocalUpstream.listen((_request, response) => {
      response.writeHead(502, {
        'content-type': 'application/json',
        'x-sulla-vault-error': 'invalid_upstream_response',
        'x-sulla-vault-error-reason': PRIVATE_UPSTREAM_MARKER,
        'x-should-retry': 'false',
        'x-sulla-call-id': 'provider-call-id',
        'x-sulla-bridge-call-id': 'provider-bridge-call-id',
      });
      response.end('{"error":"synthetic_provider_error"}');
    });
    activeUpstreams.push(upstream);
    const { sender, prepared, input } = credentialStreamSender(upstream.port, TEST_CREDENTIAL);

    const response = await requestBroker(await listen(brokerApp(sender, prepared, input)));

    expect(response.status).toBe(502);
    expect(response.headers['x-sulla-vault-error']).toBeUndefined();
    expect(response.headers['x-sulla-vault-error-reason']).toBeUndefined();
    expect(response.headers['x-should-retry']).toBeUndefined();
    expect(response.headers['x-sulla-call-id']).toBeUndefined();
    expect(response.headers['x-sulla-bridge-call-id']).toBeUndefined();
  });

  it('strips reserved denial headers again at the broker route boundary', async() => {
    const app = express();
    const forgedHeaders = {
      'content-type': 'application/json',
      'x-sulla-vault-error': 'invalid_upstream_response',
      'x-sulla-vault-error-reason': PRIVATE_UPSTREAM_MARKER,
      'x-should-retry': 'false',
      'x-sulla-call-id': 'provider-call-id',
      'x-sulla-bridge-call-id': 'provider-bridge-call-id',
    };
    const authority = {
      requireBrokerIdentity: () => {},
      executeStream: async(_input: unknown, _serviceId: string, _token: string, sink: BrokerStreamSink) => {
        sink.start(502, forgedHeaders);
        sink.write(Buffer.from('{"error":"synthetic_provider_error"}'));
        sink.end();
      },
    };
    const input = {
      requiredString: () => '',
      serviceIdentity: () => ({ serviceId: 'synthetic-service', token: 'synthetic-token' }),
    };
    const calls = { trustAuthenticatedCorrelation: () => {}, timelineFor: () => undefined };
    new BrokerExecutionRoutes(authority as never, input as never, calls as never).register(app);

    const response = await requestBroker(await listen(app));

    expect(response.status).toBe(502);
    expect(response.headers['x-sulla-vault-error']).toBeUndefined();
    expect(response.headers['x-sulla-vault-error-reason']).toBeUndefined();
    expect(response.headers['x-should-retry']).toBeUndefined();
    expect(response.headers['x-sulla-call-id']).toBeUndefined();
    expect(response.headers['x-sulla-bridge-call-id']).toBeUndefined();
  });

  it('keeps interrupted upstream JSON transport errors retryable despite the shared error code', async() => {
    const app = express();
    app.post('/v1/broker/execute-stream', (_request, _response, next) => {
      next(new LocalVaultError('invalid_upstream_response', 502, 'Upstream JSON response ended before completion', 'upstream_response_incomplete'));
    });
    new VaultErrorHandler().register(app);

    const response = await requestBroker(await listen(app));
    const body = JSON.parse(response.body) as { error?: string; type?: string; message?: string; reason?: string; retryable?: boolean };

    expect(response.status).toBe(502);
    expect(response.headers['x-should-retry']).toBe('true');
    expect(response.headers['x-sulla-vault-error-reason']).toBe('upstream_response_incomplete');
    expect(body).toMatchObject({ error: 'invalid_upstream_response', reason: 'upstream_response_incomplete', retryable: true });
    expect(body.type).not.toBe('invalid_request_error');
    expect(body.message).toBe('Upstream JSON response ended before completion');
  });

  it('does not mark a deterministic OAuth rejection as retryable', async() => {
    const app = express();
    app.post('/v1/broker/execute-stream', (_request, _response, next) => {
      next(new LocalVaultError('invalid_upstream_response', 502, 'OAuth upstream rejected the request (HTTP 400)'));
    });
    new VaultErrorHandler().register(app);

    const response = await requestBroker(await listen(app));
    const body = JSON.parse(response.body) as { error?: string; retryable?: boolean };

    expect(response.status).toBe(502);
    expect(response.headers['x-should-retry']).toBeUndefined();
    expect(response.headers['retry-after']).toBeUndefined();
    expect(body).toEqual({ error: 'invalid_upstream_response', message: 'OAuth upstream rejected the request (HTTP 400)' });
  });

  it('preserves a trusted connection failure diagnostic in the broker response', async() => {
    const app = express();
    app.post('/v1/broker/execute-stream', (_request, _response, next) => {
      next(new LocalVaultError('upstream_failed', 502, 'Broker upstream connection failed', 'connect_ECONNREFUSED'));
    });
    new VaultErrorHandler().register(app);

    const response = await requestBroker(await listen(app));
    const body = JSON.parse(response.body) as { reason?: string; retryable?: boolean };

    expect(response.status).toBe(502);
    expect(response.headers['x-sulla-vault-error-reason']).toBe('connect_ECONNREFUSED');
    expect(body).toMatchObject({ reason: 'connect_ECONNREFUSED', retryable: true });
  });

  it('preserves the trusted local memory-budget capacity reason', async() => {
    const app = express();
    app.post('/v1/broker/execute-stream', (_request, _response, next) => {
      next(new LocalVaultError('VAULT_BUSY', 503, 'Vault is busy inspecting a credential-bearing JSON response', 'memory_budget'));
    });
    new VaultErrorHandler().register(app);

    const response = await requestBroker(await listen(app));
    const body = JSON.parse(response.body) as { reason?: string; retryable?: boolean };

    expect(response.status).toBe(503);
    expect(response.headers['x-sulla-vault-error-reason']).toBe('memory_budget');
    expect(response.headers['x-should-retry']).toBe('true');
    expect(body).toMatchObject({ reason: 'memory_budget', retryable: true });
  });

  it('keeps malformed unredacted JSON as a non-guard upstream_not_json error', async() => {
    const failure = (() => {
      try {
        new CredentialBufferedResponseHandler().process(Buffer.from('{malformed'), {
          statusCode: 400, headers: { 'content-type': 'application/json' },
        } as IncomingMessage, 'json', [], false, 1024);
      } catch (error) {
        return error;
      }
      throw new Error('Malformed JSON unexpectedly passed through');
    })();
    expect(failure).toMatchObject({ code: 'invalid_upstream_response', status: 502, reason: 'upstream_not_json', guardRejection: false });

    const app = express();
    app.post('/v1/broker/execute-stream', (_request, _response, next) => next(failure));
    new VaultErrorHandler().register(app);
    const response = await requestBroker(await listen(app));
    const body = JSON.parse(response.body) as { error?: string; reason?: string; retryable?: boolean };

    expect(response.status).toBe(502);
    expect(response.headers['x-should-retry']).toBeUndefined();
    expect(response.headers['x-sulla-vault-error-reason']).toBe('upstream_not_json');
    expect(body).toMatchObject({ error: 'invalid_upstream_response', reason: 'upstream_not_json' });
    expect(body.retryable).toBeUndefined();
  });

  it('classifies chunked unframed text that crosses the inspection cap as a non-retryable guard rejection', async() => {
    const upstream = await LocalUpstream.listen((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      response.write(Buffer.alloc(512 * 1024, 'x'));
      response.end(Buffer.alloc(512 * 1024 + 1, 'x'));
    });
    activeUpstreams.push(upstream);
    const { sender, prepared, input } = credentialStreamSender(upstream.port, TEST_CREDENTIAL);
    const response = await requestBroker(await listen(brokerApp(sender, prepared, input)));
    const body = JSON.parse(response.body) as { error?: string; type?: string; reason?: string; retryable?: boolean };

    expect(response.status).toBe(502);
    expect(response.headers['x-should-retry']).toBe('false');
    expect(response.headers['x-sulla-vault-error-reason']).toBe('response_uninspectable');
    expect(body).toMatchObject({
      error: 'invalid_upstream_response', type: 'invalid_request_error', reason: 'response_uninspectable', retryable: false,
    });
    expect(response.body).not.toContain('x'.repeat(64));
  });

  it('rejects an unframed text response before headers so the client gets a readable denial', async() => {
    const upstream = await LocalUpstream.listen((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      response.write('synthetic safe prefix');
      setTimeout(() => response.end(Buffer.from([0xff])), 25);
    });
    activeUpstreams.push(upstream);
    const { sender, prepared, input } = credentialStreamSender(upstream.port, TEST_CREDENTIAL);
    const response = await requestBroker(await listen(brokerApp(sender, prepared, input)));
    const body = JSON.parse(response.body) as { type?: string; error?: string; message?: string; retryable?: boolean };

    expect(response.status).toBe(502);
    expect(response.headers['x-should-retry']).toBe('false');
    expect(response.headers['content-type']).toMatch(/application\/json/i);
    expect(body).toMatchObject({ type: 'invalid_request_error', error: 'invalid_upstream_response', retryable: false });
    expect(body.message).toMatch(/vault.*blocked.*safely/i);
    expect(response.body).not.toContain('synthetic safe prefix');
    expect(response.body).not.toContain('event: error');
  });

  it('starts the terminal SSE error at a record boundary without flushing held credential bytes', async() => {
    const approvedText = 'x'.repeat(120);
    const upstream = await LocalUpstream.listen((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${ JSON.stringify({ type: 'delta', text: approvedText }) }\n\n`);
      setTimeout(() => response.end('data: {"delta":}\n\n'), 25);
    });
    activeUpstreams.push(upstream);
    const { sender, prepared, input } = credentialStreamSender(upstream.port, TEST_CREDENTIAL);
    Object.assign(prepared, { secrets: ['\n\nsynthetic-line-break-credential-0123456789'] });

    const response = await requestBroker(await listen(brokerApp(sender, prepared, input)));
    const records = response.body.split(/\r?\n\r?\n/).filter(frame => frame.trim()).map(frame => {
      const lines = frame.split(/\r?\n/);
      const id = lines.find(line => line.startsWith('id:'))?.slice(3).trim();
      const event = lines.find(line => line.startsWith('event:'))?.slice(6).trim();
      const data = lines.filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).replace(/^ /, '')).join('\n');
      return { ...(id ? { id } : {}), event, data: JSON.parse(data) as unknown };
    });

    expect(records).toEqual([
      { event: undefined, data: { type: 'delta', text: approvedText } },
      {
        id: TEST_REQUEST_ID,
        event: 'error',
        data: {
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: 'The Vault blocked this provider response because it could not inspect it safely; it will not be retried.',
          },
          retryable: false,
        },
      },
    ]);
    expect(response.body).not.toContain('synthetic-line-break-credential-0123456789');
  });

  it('ends a started SSE response with a safe non-retryable terminal error event instead of resetting it', async() => {
    const upstreamBody = `data: {"type":"delta","text":"safe"}\n\ndata: {"private":"${ PRIVATE_UPSTREAM_MARKER }",}\n\n`;
    const upstream = await LocalUpstream.listen((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(upstreamBody);
    });
    activeUpstreams.push(upstream);
    const { sender, prepared, input } = credentialStreamSender(upstream.port, TEST_CREDENTIAL);
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const response = await requestBroker(await listen(brokerApp(sender, prepared, input)));
    const body = response.body;
    const events = body.split(/\r?\n\r?\n/).filter(frame => frame.trim()).map(frame => {
      const lines = frame.split(/\r?\n/);
      const id = lines.find(line => line.startsWith('id:'))?.slice(3).trim();
      const event = lines.find(line => line.startsWith('event:'))?.slice(6).trim();
      const data = lines.filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).replace(/^ /, '')).join('\n');
      return { ...(id ? { id } : {}), event, data: JSON.parse(data) as unknown };
    });

    expect(response.status).toBe(200);
    expect(events).toEqual([
      { event: undefined, data: { type: 'delta', text: 'safe' } },
      {
        id: TEST_REQUEST_ID,
        event: 'error',
        data: {
          type: 'error',
          error: {
            type: 'invalid_request_error',
            message: 'The Vault blocked this provider response because it could not inspect it safely; it will not be retried.',
          },
          retryable: false,
        },
      },
    ]);
    expect(body).not.toContain(TEST_CREDENTIAL);
    expect(body).not.toContain(PRIVATE_UPSTREAM_MARKER);
    expect(body).toContain('safe');
    expect(warnings).toHaveBeenCalledTimes(1);
    expect(logRecord(warnings)).toMatchObject({
      rejectionClass: 'response_uninspectable',
      checkName: 'event_json_inspection',
      providerHost: 'synthetic.example',
      requestId: TEST_REQUEST_ID,
      bytesSeen: expect.any(Number),
    });
    expect(String(warnings.mock.calls[0][0])).not.toContain(TEST_CREDENTIAL);
    expect(String(warnings.mock.calls[0][0])).not.toContain(PRIVATE_UPSTREAM_MARKER);
  });
});
