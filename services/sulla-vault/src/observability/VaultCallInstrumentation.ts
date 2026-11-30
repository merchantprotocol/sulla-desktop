// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import { performance } from 'node:perf_hooks';

import type express from 'express';

import { LocalVaultError } from '../localAuthority/LocalVaultError.js';
import { CallTimeline, VaultCallMetrics } from './CallTimeline.js';

const CALL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Captures broker request arrival and owns the per-process call counters. */
export class VaultCallInstrumentation {
  readonly metrics = new VaultCallMetrics();
  private readonly arrivals = new WeakMap<IncomingMessage, number>();
  private readonly timelines = new WeakMap<IncomingMessage, CallTimeline>();

  constructor(private readonly writeLog: (line: string) => void = line => console.info(line)) {}

  attach(server: Server): void {
    server.prependListener('request', request => this.recordRequestArrival(request));
  }

  recordRequestArrival(request: IncomingMessage): void {
    if (this.isBrokerCall(request)) this.arrivals.set(request, performance.now());
  }

  register(app: express.Express): void {
    app.use((request, response, next) => {
      if (!this.isBrokerCall(request)) { next(); return; }
      const rawCallId = request.headers['x-sulla-call-id'];
      const validCallId = rawCallId === undefined || (typeof rawCallId === 'string' && CALL_ID_PATTERN.test(rawCallId));
      const callId = validCallId && typeof rawCallId === 'string' ? rawCallId : randomUUID();
      const stream = this.pathFor(request) !== '/v1/broker/execute';
      const timeline = new CallTimeline(callId, stream, this.arrivals.get(request), this.metrics, this.writeLog);
      this.timelines.set(request, timeline);
      response.setHeader('x-sulla-call-id', callId);
      response.once('finish', () => timeline.finish(response.statusCode));
      response.once('close', () => {
        if (response.writableFinished) return;
        timeline.markClientAbort();
        timeline.finish(response.statusCode);
      });
      if (!validCallId) {
        const error = new LocalVaultError('invalid_call_id', 400, 'Call id is invalid');
        timeline.fail(error);
        next(error);
        return;
      }
      next();
    });
  }

  timelineFor(request: IncomingMessage): CallTimeline | undefined {
    return this.timelines.get(request);
  }

  recordRequestBytes(request: IncomingMessage, bytes: number): void {
    this.timelines.get(request)?.setRequestBytes(bytes);
  }

  private pathFor(request: Pick<IncomingMessage, 'url'>): string {
    return request.url?.split('?', 1)[0] ?? '';
  }

  private isBrokerCall(request: Pick<IncomingMessage, 'method' | 'url'>): boolean {
    if (request.method !== 'POST') return false;
    const path = this.pathFor(request);
    return path === '/v1/broker/execute' || path === '/v1/broker/execute-stream' ||
      path === '/v1/provider-cli/anthropic/v1/messages' ||
      path === '/v1/provider-cli/openai/v1/responses' ||
      path === '/v1/provider-cli/openai/v1/chat/completions';
  }
}
