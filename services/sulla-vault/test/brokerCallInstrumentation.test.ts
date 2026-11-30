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
  private origin?: string;

  constructor() {
    this.execute = vi.fn(async(_input: unknown, _serviceId: string, _token: string | undefined, timeline?: CallTimeline) => {
      for (const stage of CALL_TIMING_STAGES) timeline?.recordDuration(stage, 0.25);
      return { ok: true };
    });
    this.executeStream = vi.fn(async() => undefined);
    const authority = {
      execute: this.execute,
      executeStream: this.executeStream,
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

  it('echoes a valid caller id and writes one complete timing line on success', async() => {
    // risk: traceability — provider calls must join to the caller and expose every stage once.
    const fixture = new BrokerRouteFixture();
    fixtures.push(fixture);
    await fixture.start();
    const marker = 'SYNTHETIC_SECRET_MARKER_DO_NOT_LOG';
    const response = await fixture.post('/v1/broker/execute', { operation: 'synthetic', secret: marker }, {
      'x-sulla-call-id': 'call-abc_0123', authorization: `Bearer ${ marker }`,
    });
    await response.arrayBuffer();
    const lines = await fixture.waitForTimingLine();
    expect(response.headers.get('x-sulla-call-id')).toBe('call-abc_0123');
    expect(lines).toHaveLength(1);
    const payload = timingPayload(lines[0]);
    expect(payload.callId).toBe('call-abc_0123');
    expect(payload.endReason).toBe('ok');
    expectAllStageKeys(payload);
    expect(payload.totalMs).toBeGreaterThanOrEqual(payload.acceptedMs as number);
    expect(fixture.logs.join('\n')).not.toContain(marker);
  });

  it('keeps the caller call id when upstream stream headers use the reserved name', async() => {
    // risk: traceability — an upstream header must not split the response correlation id from its timing record.
    const fixture = new BrokerRouteFixture();
    fixtures.push(fixture);
    fixture.executeStream.mockImplementationOnce(async(_input: unknown, _serviceId: string, _token: string | undefined, sink: {
      start(status: number, headers: Record<string, string>): void;
      write(chunk: Buffer): boolean;
      end(): void;
    }) => {
      sink.start(200, { 'X-Sulla-Call-Id': 'upstream-collision', 'content-type': 'text/plain' });
      sink.write(Buffer.from('synthetic response'));
      sink.end();
    });
    await fixture.start();
    const response = await fixture.post('/v1/broker/execute-stream', { operation: 'synthetic-stream' }, {
      'x-sulla-call-id': 'caller-stream-id',
    });
    await response.arrayBuffer();
    const lines = await fixture.waitForTimingLine();
    expect(lines).toHaveLength(1);
    expect(response.headers.get('x-sulla-call-id')).toBe('caller-stream-id');
    expect(timingPayload(lines[0]).callId).toBe('caller-stream-id');
    expectAllStageKeys(timingPayload(lines[0]));
  });

  it('writes one complete timing line for an upstream failure', async() => {
    // risk: availability — failed provider calls still need a joined stage record and end reason.
    const fixture = new BrokerRouteFixture();
    fixtures.push(fixture);
    fixture.execute.mockRejectedValueOnce(new LocalVaultError('upstream_failed', 502, 'synthetic upstream failure'));
    await fixture.start();
    const response = await fixture.post('/v1/broker/execute', { operation: 'synthetic' }, { 'x-sulla-call-id': 'failed-call' });
    await response.arrayBuffer();
    const lines = await fixture.waitForTimingLine();
    expect(response.status).toBe(502);
    expect(lines).toHaveLength(1);
    const payload = timingPayload(lines[0]);
    expect(payload.endReason).toBe('upstream_error');
    expectAllStageKeys(payload);
  });

  it('generates ids for absent headers, rejects malformed ids, and logs a client abort once', async() => {
    // risk: traceability — absent ids remain joinable, malformed ids never become log input, and aborts close once.
    const fixture = new BrokerRouteFixture();
    fixtures.push(fixture);
    fixture.executeStream.mockImplementationOnce(async(_input: unknown, _serviceId: string, _token: string | undefined, sink: {
      start(status: number, headers: Record<string, string>): void;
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
    expect(aborted.bytesOut).toBe(64 * 1024);
    expectAllStageKeys(aborted);

    const malformed = await fixture.post('/v1/broker/execute', { operation: 'synthetic' }, { 'x-sulla-call-id': 'bad@id' });
    await malformed.arrayBuffer();
    const lines = await fixture.waitForTimingLine(2);
    expect(malformed.status).toBe(400);
    expect(malformed.headers.get('x-sulla-call-id')).toMatch(/^[0-9a-f-]{36}$/i);
    expect(fixture.execute).not.toHaveBeenCalled();
    expect(lines).toHaveLength(2);
    expect(lines.every(line => !line.includes('bad@id'))).toBe(true);
    expectAllStageKeys(timingPayload(lines[1]));

    const oversized = await fixture.post('/v1/broker/execute', { operation: 'synthetic' }, { 'x-sulla-call-id': 'a'.repeat(129) });
    await oversized.arrayBuffer();
    expect(oversized.status).toBe(400);
    expect(oversized.headers.get('x-sulla-call-id')).toMatch(/^[0-9a-f-]{36}$/i);
    expect((await fixture.waitForTimingLine(3))).toHaveLength(3);
  });
});
