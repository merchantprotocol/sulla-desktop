// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ClientRequest, IncomingMessage } from 'node:http';

import type { BrokerExecuteRequest } from '../contracts.js';
import type { CallTimeline } from '../observability/CallTimeline.js';
import type { LocalAuthorityHost } from './LocalAuthorityHost.js';
import { MAX_GIT_STREAM_BYTES, MAX_STREAM_BYTES } from './LocalAuthorityLimits.js';
import type { BrokerStreamSink, PreparedBrokerRequest } from './LocalAuthorityTypes.js';
import { LocalVaultError } from './LocalVaultError.js';
import { BrokerHttpBody } from './BrokerHttpBody.js';
import { BrokerResponseStreamRelay } from './BrokerResponseStreamRelay.js';

/** Sends prepared requests and relays each upstream response without inspecting or rewriting it. */
export class BrokerStreamSender {
  constructor(
    private readonly host: LocalAuthorityHost,
    private readonly responseRelay = new BrokerResponseStreamRelay(),
  ) {}

  async sendStream(
    prepared: PreparedBrokerRequest,
    input: BrokerExecuteRequest,
    sink: BrokerStreamSink,
    timeline?: CallTimeline,
    requestBody?: IncomingMessage,
    signal?: AbortSignal,
  ): Promise<void> {
    const method = input.method.toUpperCase();
    const blockedRequestHeaders = new Set(['host', 'content-length', 'connection', 'transfer-encoding', 'cookie', 'x-sulla-git-request-id']);
    const headers = Object.fromEntries(Object.entries(prepared.headers).filter(([name]) => !blockedRequestHeaders.has(name.toLowerCase())));
    const requestBodyLimit = input.operation === 'github.git' ? MAX_GIT_STREAM_BYTES : MAX_STREAM_BYTES;
    let payload: Buffer | undefined;
    if (requestBody && ['GET', 'HEAD'].includes(method)) {
      throw new LocalVaultError('invalid_request_body', 400, 'GET and HEAD broker calls cannot stream a body');
    }
    if (requestBody && prepared.body !== undefined) {
      throw new LocalVaultError('invalid_request_body', 400, 'A streamed broker body cannot be rewritten');
    }
    if (prepared.body !== undefined && method !== 'GET' && method !== 'HEAD') {
      payload = BrokerHttpBody.serializeBrokerBody(prepared.body);
      if (payload.byteLength > requestBodyLimit) throw new LocalVaultError('request_too_large', 413, 'Broker request body is too large');
      headers['content-length'] = String(payload.byteLength);
    }
    if (requestBody) {
      const contentLength = requestBody.headers['content-length'];
      if (typeof contentLength === 'string') headers['content-length'] = contentLength;
    }
    await new Promise<void>((resolve, reject) => {
      let started = false;
      let outputStarted = false;
      let aborted = false;
      let current: ClientRequest | undefined;
      const abortController = new AbortController();
      let settled = false;
      let abortClient: () => void = () => {};
      const settle = (error?: Error) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', abortClient);
        if (error) reject(error);
        else resolve();
      };
      abortClient = () => {
        if (aborted) return;
        aborted = true;
        if (!signal?.aborted) timeline?.markClientAbort();
        abortController.abort();
        current?.destroy(new LocalVaultError('upstream_failed', 499, 'Broker client disconnected'));
      };
      sink.onAbort(abortClient);
      signal?.addEventListener('abort', abortClient, { once: true });
      if (signal?.aborted) abortClient();
      if (aborted) { settle(); return; }
      try {
        this.host.parts.upstream.openUpstream(prepared.target, {
        operation: input.operation,
        method,
        headers,
        payload,
        payloadStream: requestBody,
        maxPayloadBytes: requestBodyLimit,
        onPayloadBytes: bytes => timeline?.setRequestBytes(bytes),
        generation: prepared.generation,
        failureMessage: 'Broker upstream stream failed',
        timeline,
        signal: abortController.signal,
      }, {
        canRetry: () => !aborted && !started && !requestBody,
        onRequest: request => {
          current = request;
          if (aborted) request.destroy(new LocalVaultError('upstream_failed', 499, 'Broker client disconnected'));
        },
        onError: (_request, safe) => {
          abortController.abort();
          if (aborted) { settle(); return; }
          timeline?.fail(safe);
          if (outputStarted) {
            sink.destroy(safe);
            settle();
          } else {
            settle(safe);
          }
        },
        onResponse: (request, response) => {
          if (prepared.generation !== this.host.generation) {
            response.destroy(new LocalVaultError('vault_locked', 423, 'Vault locked during request'));
            return;
          }
          const outputHeaders: Record<string, string | string[]> = {};
          for (const [name, value] of Object.entries(response.headers)) {
            if (typeof value === 'string' || Array.isArray(value)) outputHeaders[name] = value;
          }
          timeline?.setStatus(response.statusCode ?? 502);
          started = true;
          void this.responseRelay.pipe({
            response,
            sink,
            status: response.statusCode ?? 502,
            headers: outputHeaders,
            signal: abortController.signal,
            beforeFinish: () => this.host.requireGeneration(prepared.generation),
            onStarted: () => { outputStarted = true; },
          }).then(() => {
            this.host.inFlight.delete(request);
            settle();
          }).catch(error => {
            timeline?.fail(error);
            const failure = error instanceof Error ? error : new Error('Broker response stream failed');
            request.destroy(failure);
          });
        },
      });
      } catch (error) {
        settle(error instanceof Error ? error : new Error('Broker upstream stream failed'));
      }
    });
  }

}
