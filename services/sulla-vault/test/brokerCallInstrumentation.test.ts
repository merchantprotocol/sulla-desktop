// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createServer, request as httpRequest, type Server } from 'node:http';

import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { LocalVaultAuthority } from '../src/localAuthority.js';
import { LocalVaultError } from '../src/localAuthority/LocalVaultError.js';
import { CALL_TIMING_STAGES, type CallTimeline } from '../src/observability/CallTimeline.js';
import { VaultCallInstrumentation } from '../src/observability/VaultCallInstrumentation.js';
import { BrokerExecutionRoutes } from '../src/http/BrokerExecutionRoutes.js';
import { VaultErrorHandler } from '../src/http/VaultErrorHandler.js';
import { VaultRequestInput } from '../src/http/VaultRequestInput.js';

class BrokerRouteFixture {
  readonly logs: string[] = [];
  readonly calls = new VaultCallInstrumentation(line => this.logs.push(line));
  readonly server: Server;
  readonly execute: ReturnType<typeof vi.fn>;
  readonly executeStream: ReturnType<typeof vi.fn>;
  readonly requireBrokerIdentity: ReturnType<typeof vi.fn>;
  private origin?: string;

  constructor() {
    this.execute = vi.fn(async(_input: unknown, _serviceId: string, _token: string | undefined, timeline?: CallTimeline) => {
      for (const stage of CALL_TIMING_STAGES) timeline?.recordDuration(stage, 0.25);
      return { ok: true };
    });
    this.executeStream = vi.fn(async() => undefined);
    this.requireBrokerIdentity = vi.fn((serviceId: string, token: string | undefined) => {
      if (serviceId !== 'synthetic-broker' || token !== 'synthetic-broker-token') {
        throw new LocalVaultError('invalid_service_identity', 401, 'Broker service identity is invalid');
      }
    });
    const authority = {
      execute: this.execute,
      executeStream: this.executeStream,
      requireBrokerIdentity: this.requireBrokerIdentity,
    } as unknown as LocalVaultAuthority;
    const app = express();
    this.calls.register(app);
    app.use(express.json());
    new BrokerExecutionRoutes(authority, new VaultRequestInput({} as never), this.calls).register(app);
    new VaultErrorHandler(this.calls).register(app);
    this.server = createServer(app);
    this.calls.attach(this.server);
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        this.server.removeListener('error', reject);
        resolve();
      });
    });
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('Broker test server did not bind a port');
    this.origin = `http://127.0.0.1:${ address.port }`;
    return this.origin;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    if (this.server.listening) await new Promise<void>(resolve => this.server.close(() => resolve()));
  }

  async waitForTimingLine(count = 1): Promise<string[]> {
    const deadline = Date.now() + 1_000;
    while (Date.now() < deadline) {
      const lines = this.timingLines();
      if (lines.length >= count) return lines;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return this.timingLines();
  }

  timingLines(): string[] { return this.logs.filter(line => line.startsWith('[VaultCallTiming] ')); }

  async post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
    if (!this.origin) throw new Error('Broker fixture has not started');
    return fetch(`${ this.origin }${ path }`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-sulla-service-id': 'synthetic-broker',
        authorization: 'Bearer synthetic-broker-token',
        ...headers,
      },
      body: JSON.stringify(body),
    });
  }

  async abortStream(): Promise<string | undefined> {
    if (!this.origin) throw new Error('Broker fixture has not started');
    return new Promise((resolve, reject) => {
      const request = httpRequest(`${ this.origin }/v1/broker/execute-stream`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-sulla-service-id': 'synthetic-broker',
          authorization: 'Bearer synthetic-broker-token',
        },
      }, response => {
        response.once('data', () => {
          const callId = response.headers['x-sulla-call-id'];
          response.destroy();
          resolve(typeof callId === 'string' ? callId : undefined);
        });
      });
      request.once('error', error => {
        if ((error as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(error);
      });
      request.end(JSON.stringify({ operation: 'synthetic-stream' }));
    });
  }
}

function timingPayload(line: string): Record<string, unknown> {
  return JSON.parse(line.slice('[VaultCallTiming] '.length)) as Record<string, unknown>;
}

function expectAllStageKeys(payload: Record<string, unknown>): void {
  for (const stage of CALL_TIMING_STAGES) expect(payload).toHaveProperty(stage);
  expect(payload).toHaveProperty('totalMs');
}

describe('broker call instrumentation', () => {
  const fixtures: BrokerRouteFixture[] = [];
  afterEach(async() => {
    await Promise.all(fixtures.splice(0).map(fixture => fixture.close()));
  });

  it('adopts a valid correlation id only after service authentication and counts the buffered envelope', async() => {
    // risk: correlation and custody — only authenticated provenance may be echoed, and response bytes must include JSON envelopes.
    const fixture = new BrokerRouteFixture();
    fixtures.push(fixture);
    await fixture.start();
    const marker = 'SYNTHETIC_SECRET_MARKER_DO_NOT_LOG';
    const callId = '01e5a662-5b57-4c4e-8f32-bc40a9d73de7';
    const response = await fixture.post('/v1/broker/execute', { operation: 'synthetic', secret: marker }, { 'x-sulla-bridge-call-id': callId });
    const responseBody = await response.text();
    const lines = await fixture.waitForTimingLine();
    expect(response.headers.get('x-sulla-call-id')).toBe(callId);
    expect(lines).toHaveLength(1);
    const payload = timingPayload(lines[0]);
    expect(payload.callId).toBe(callId);
    expect(payload.endReason).toBe('ok');
    expect(payload.appResponseWriteBytes).toBe(Buffer.byteLength(responseBody));
    expectAllStageKeys(payload);
    expect(payload.totalMs).toBeGreaterThanOrEqual(payload.nodeRequestDispatchMs as number);
    expect(payload.preDispatchQueueMs).toBeNull();
    expect(fixture.logs.join('\n')).not.toContain(marker);
  });

  it('keeps the caller call id when upstream stream headers use the reserved name', async() => {
    // risk: traceability — an upstream header must not split the response correlation id from its timing record.
    const fixture = new BrokerRouteFixture();
    fixtures.push(fixture);
    fixture.executeStream.mockImplementationOnce(async(_input: unknown, _serviceId: string, _token: string | undefined, sink: {
      start(status: number, headers: Record<string, string | string[]>): void;
      write(chunk: Buffer): boolean;
      end(): void;
    }) => {
      sink.start(200, {
        'X-Sulla-Call-Id': 'upstream-collision',
        'X-Sulla-Bridge-Call-Id': 'upstream-bridge-collision',
        'content-type': 'text/plain',
      });
      sink.write(Buffer.from('synthetic response'));
      sink.end();
    });
    await fixture.start();
    const streamCallId = '01e5a662-5b57-4c4e-8f32-bc40a9d73de8';
    const response = await fixture.post('/v1/broker/execute-stream', { operation: 'synthetic-stream' }, { 'x-sulla-bridge-call-id': streamCallId });
    await response.arrayBuffer();
    const lines = await fixture.waitForTimingLine();
    expect(lines).toHaveLength(1);
    expect(response.headers.get('x-sulla-call-id')).toBe(streamCallId);
    expect(response.headers.get('x-sulla-bridge-call-id')).toBeNull();
    expect(timingPayload(lines[0]).callId).toBe(streamCallId);
    expect(timingPayload(lines[0]).appResponseWriteBytes).toBe(Buffer.byteLength('synthetic response'));
    expectAllStageKeys(timingPayload(lines[0]));
  });

  it('does not adopt a valid generic caller id on an authenticated broker request', async() => {
    // risk: correlation integrity — service auth alone does not prove a caller id was minted by the provider bridge.
    const fixture = new BrokerRouteFixture();
    fixtures.push(fixture);
    await fixture.start();
    const externalCallId = '01e5a662-5b57-4c4e-8f32-bc40a9d73df0';
    const response = await fixture.post('/v1/broker/execute', { operation: 'synthetic' }, { 'x-sulla-call-id': externalCallId });
    await response.text();
    const lines = await fixture.waitForTimingLine();

    const trustedId = response.headers.get('x-sulla-call-id');
    expect(trustedId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(trustedId).not.toBe(externalCallId);
    expect(timingPayload(lines[0]).callId).toBe(trustedId);
    expect(lines[0]).not.toContain(externalCallId);
  });

  it('writes one complete timing line for an upstream failure', async() => {
    // risk: availability — failed provider calls still need a joined stage record and end reason.
    const fixture = new BrokerRouteFixture();
    fixtures.push(fixture);
    fixture.execute.mockRejectedValueOnce(new LocalVaultError('upstream_failed', 502, 'synthetic upstream failure'));
    await fixture.start();
    const response = await fixture.post('/v1/broker/execute', { operation: 'synthetic' }, { 'x-sulla-call-id': 'failed-call' });
    const responseBody = await response.text();
    const lines = await fixture.waitForTimingLine();
    expect(response.status).toBe(502);
    expect(lines).toHaveLength(1);
    const payload = timingPayload(lines[0]);
    expect(payload.endReason).toBe('upstream_error');
    expect(payload.appResponseWriteBytes).toBe(Buffer.byteLength(responseBody));
    expectAllStageKeys(payload);
  });

  it('matches instrumentation to Express case-insensitive and optional-trailing-slash routes', async() => {
    // risk: latency diagnosis — accepted Express spellings must not silently lose their joined timing line.
    const fixture = new BrokerRouteFixture();
    fixtures.push(fixture);
    await fixture.start();
    const response = await fixture.post('/V1/BROKER/EXECUTE/?synthetic=1', { operation: 'synthetic' });
    await response.text();
    const lines = await fixture.waitForTimingLine();

    expect(response.status).toBe(200);
    expect(lines).toHaveLength(1);
    expect(timingPayload(lines[0]).nodeRequestDispatchMs).not.toBeNull();
    expectAllStageKeys(timingPayload(lines[0]));
  });

  it('generates trusted ids for absent, malformed, and repeated external ids; denies bad service tokens; and preserves abort status', async() => {
    // risk: correlation and custody — unauthenticated input cannot choose/log an id or expose its bearer token; abort status remains the status actually sent.
    const fixture = new BrokerRouteFixture();
    fixtures.push(fixture);
    fixture.executeStream.mockImplementationOnce(async(_input: unknown, _serviceId: string, _token: string | undefined, sink: {
      start(status: number, headers: Record<string, string | string[]>): void;
      write(chunk: Buffer): boolean;
      onAbort(callback: () => void): void;
    }, _timeline?: CallTimeline) => {
      const aborted = new Promise<void>(resolve => sink.onAbort(resolve));
      sink.start(200, { 'content-type': 'text/plain' });
      sink.write(Buffer.alloc(64 * 1024, 0x61));
      await aborted;
    });
    await fixture.start();
    const generatedCallId = await fixture.abortStream();
    const abortLines = await fixture.waitForTimingLine();
    expect(generatedCallId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(abortLines).toHaveLength(1);
    const aborted = timingPayload(abortLines[0]);
    expect(aborted.callId).toBe(generatedCallId);
    expect(aborted.endReason).toBe('client_abort');
    expect(aborted.status).toBe(200);
    expect(aborted.sentStatus).toBe(200);
    expect(aborted.appResponseWriteBytes).toBe(64 * 1024);
    expectAllStageKeys(aborted);

    const malformed = await fixture.post('/v1/broker/execute', { operation: 'synthetic' }, {
      'x-sulla-call-id': 'bad@id',
      'x-sulla-bridge-call-id': 'bad@id',
    });
    await malformed.text();
    const lines = await fixture.waitForTimingLine(2);
    expect(malformed.status).toBe(200);
    expect(malformed.headers.get('x-sulla-call-id')).toMatch(/^[0-9a-f-]{36}$/i);
    expect(fixture.execute).toHaveBeenCalledOnce();
    expect(lines).toHaveLength(2);
    expect(lines.every(line => !line.includes('bad@id'))).toBe(true);
    expectAllStageKeys(timingPayload(lines[1]));

    const externalCallId = '01e5a662-5b57-4c4e-8f32-bc40a9d73de9';
    const externalToken = 'SYNTHETIC_EXTERNAL_BEARER_TOKEN_DO_NOT_LOG';
    const denied = await fixture.post('/v1/broker/execute', { operation: 'synthetic' }, {
      'x-sulla-call-id': externalCallId,
      'x-sulla-bridge-call-id': externalCallId,
      authorization: `Bearer ${ externalToken }`,
    });
    const deniedBody = await denied.text();
    const deniedLines = await fixture.waitForTimingLine(3);
    expect(denied.status).toBe(401);
    expect(denied.headers.get('x-sulla-call-id')).toBeNull();
    expect(deniedBody).not.toContain(externalToken);
    expect(fixture.logs.join('\n')).not.toContain(externalToken);
    expect(deniedLines).toHaveLength(3);
    expect(deniedLines[2]).not.toContain(externalCallId);
    const deniedPayload = timingPayload(deniedLines[2]);
    expect(deniedPayload.callId).not.toBe(externalCallId);
    expect(deniedPayload.status).toBe(401);
    expect(deniedPayload.sentStatus).toBe(401);
    expect(deniedPayload.callerIdentityMs).not.toBeNull();
    expect(deniedPayload.appResponseWriteBytes).toBe(Buffer.byteLength(deniedBody));

    const repeatedExternalToken = 'SYNTHETIC_REPEATED_EXTERNAL_BEARER_TOKEN_DO_NOT_LOG';
    const repeatedDenied = await fixture.post('/v1/broker/execute', { operation: 'synthetic' }, {
      'x-sulla-call-id': externalCallId,
      'x-sulla-bridge-call-id': externalCallId,
      authorization: `Bearer ${ repeatedExternalToken }`,
    });
    const repeatedDeniedBody = await repeatedDenied.text();
    const repeatedDeniedLines = await fixture.waitForTimingLine(4);
    const firstDeniedCallId = deniedPayload.callId;
    const repeatedDeniedCallId = timingPayload(repeatedDeniedLines[3]).callId;
    expect(repeatedDenied.status).toBe(401);
    expect(repeatedDenied.headers.get('x-sulla-call-id')).toBeNull();
    expect(repeatedDeniedBody).not.toContain(repeatedExternalToken);
    expect(fixture.logs.join('\n')).not.toContain(repeatedExternalToken);
    expect(repeatedDeniedLines[3]).not.toContain(externalCallId);
    expect(repeatedDeniedCallId).not.toBe(externalCallId);
    expect(repeatedDeniedCallId).not.toBe(firstDeniedCallId);
    expect(repeatedDeniedLines).toHaveLength(4);
    expect(timingPayload(repeatedDeniedLines[3]).appResponseWriteBytes).toBe(Buffer.byteLength(repeatedDeniedBody));
  });

  it('keeps a sent stream status when a later upstream failure ends the body', async() => {
    // risk: observability — a post-header stream error must not rewrite the status already sent to the caller.
    const fixture = new BrokerRouteFixture();
    fixtures.push(fixture);
    fixture.executeStream.mockImplementationOnce(async(_input: unknown, _serviceId: string, _token: string | undefined, sink: {
      start(status: number, headers: Record<string, string | string[]>): void;
      write(chunk: Buffer): boolean;
      destroy(error: Error): void;
    }, timeline?: CallTimeline) => {
      sink.start(206, { 'content-type': 'text/plain' });
      sink.write(Buffer.from('partial'));
      timeline?.fail(new LocalVaultError('upstream_failed', 502, 'synthetic upstream ended'));
      sink.destroy(new LocalVaultError('upstream_failed', 502, 'synthetic upstream ended'));
    });
    await fixture.start();
    const response = await fixture.post('/v1/broker/execute-stream', { operation: 'synthetic-stream' });
    await response.arrayBuffer().catch(() => undefined);
    const lines = await fixture.waitForTimingLine();
    const payload = timingPayload(lines[0]);
    expect(payload.status).toBe(206);
    expect(payload.sentStatus).toBe(206);
    expect(payload.endReason).toBe('upstream_error');
    expect(payload.appResponseWriteBytes).toBe(Buffer.byteLength('partial'));
  });
});
