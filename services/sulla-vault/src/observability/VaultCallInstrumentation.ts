// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { performance } from 'node:perf_hooks';

import type express from 'express';

import { CallTimeline, VaultCallMetrics } from './CallTimeline.js';
import { ResponseWriteByteCounter } from './ResponseWriteByteCounter.js';

const CALL_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Captures Node request-event dispatch (not pre-dispatch queueing) and owns per-process counters. */
export class VaultCallInstrumentation {
  readonly metrics = new VaultCallMetrics();
  private readonly dispatches = new WeakMap<IncomingMessage, number>();
  private readonly timelines = new WeakMap<IncomingMessage, CallTimeline>();

  constructor(private readonly writeLog: (line: string) => void = line => console.info(line)) {}

  attach(server: Server): void {
    server.prependListener('request', request => this.recordNodeRequestDispatch(request));
  }

  recordNodeRequestDispatch(request: IncomingMessage): void {
    if (this.isBrokerCall(request)) this.dispatches.set(request, performance.now());
  }

  register(app: express.Express): void {
    app.use((request, response, next) => {
      if (!this.isBrokerCall(request)) { next(); return; }
      // An ingress id is always local until a broker route verifies the service identity.
      const callId = randomUUID();
      const stream = this.brokerPathFor(request) === '/v1/broker/execute-stream';
      const timeline = new CallTimeline(callId, stream, this.dispatches.get(request), this.metrics, this.writeLog);
      this.timelines.set(request, timeline);
      new ResponseWriteByteCounter(timeline).attach(response);
      response.once('finish', () => timeline.finish(response.statusCode));
      response.once('close', () => {
        if (response.writableFinished) return;
        if (response.headersSent) timeline.setSentStatus(response.statusCode);
        timeline.markClientAbort();
        timeline.finish(response.statusCode);
      });
      next();
    });
  }

  timelineFor(request: IncomingMessage): CallTimeline | undefined {
    return this.timelines.get(request);
  }

  /** Called after service authentication; only the provider bridge's dedicated minted-id header is trusted. */
  trustAuthenticatedCorrelation(request: IncomingMessage, response: ServerResponse): void {
    const timeline = this.timelines.get(request);
    if (!timeline) return;
    const rawCallId = request.headers['x-sulla-bridge-call-id'];
    if (typeof rawCallId === 'string' && CALL_ID_PATTERN.test(rawCallId)) {
      timeline.adoptAuthenticatedCallId(rawCallId);
    }
    response.setHeader('x-sulla-call-id', timeline.callId);
  }

  recordRequestBytes(request: IncomingMessage, bytes: number): void {
    this.timelines.get(request)?.setRequestBytes(bytes);
  }

  private pathFor(request: Pick<IncomingMessage, 'url'>): string {
    return request.url?.split('?', 1)[0] ?? '';
  }

  private brokerPathFor(request: Pick<IncomingMessage, 'url'>): string {
    // Express defaults to case-insensitive, non-strict route matching.
    return this.pathFor(request).toLowerCase().replace(/\/$/, '');
  }

  private isBrokerCall(request: Pick<IncomingMessage, 'method' | 'url'>): boolean {
    if (request.method !== 'POST') return false;
    const path = this.brokerPathFor(request);
    return path === '/v1/broker/execute' || path === '/v1/broker/execute-stream';
  }
}
