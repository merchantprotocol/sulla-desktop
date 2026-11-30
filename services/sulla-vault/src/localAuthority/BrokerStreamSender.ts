// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ClientRequest } from 'node:http';

import type { BrokerExecuteRequest } from '../contracts.js';
import type { CallTimeline } from '../observability/CallTimeline.js';
import type { LocalAuthorityHost } from './LocalAuthorityHost.js';
import { MAX_GIT_STREAM_BYTES, MAX_STREAM_BYTES } from './LocalAuthorityLimits.js';
import type { BrokerStreamSink, PreparedBrokerRequest } from './LocalAuthorityTypes.js';
import { LocalVaultError } from './LocalVaultError.js';
import { BrokerCredentialFields } from './BrokerCredentialFields.js';
import { BrokerHttpBody } from './BrokerHttpBody.js';

/** Streams a prepared broker response byte-for-byte, with the same redirect and size rules. */
export class BrokerStreamSender {
  constructor(private readonly host: LocalAuthorityHost) {}

  async sendStream(
    prepared: PreparedBrokerRequest,
    input: BrokerExecuteRequest,
    sink: BrokerStreamSink,
    timeline?: CallTimeline,
  ): Promise<void> {
    const method = input.method.toUpperCase();
    const blockedRequestHeaders = new Set(['host', 'content-length', 'connection', 'transfer-encoding', 'cookie', 'x-sulla-git-request-id']);
    const headers = Object.fromEntries(Object.entries(prepared.headers).filter(([name]) => !blockedRequestHeaders.has(name.toLowerCase())));
    const streamLimit = input.operation === 'github.git' ? MAX_GIT_STREAM_BYTES : MAX_STREAM_BYTES;
    let payload: Buffer | undefined;
    if (prepared.body !== undefined && method !== 'GET' && method !== 'HEAD') {
      payload = BrokerHttpBody.serializeBrokerBody(prepared.body);
      if (payload.byteLength > streamLimit) throw new LocalVaultError('request_too_large', 413, 'Broker request body is too large');
      headers['content-length'] = String(payload.byteLength);
    }
    const binary = input.responseType === 'binary-stream';
    let received = 0;

    await new Promise<void>((resolve, reject) => {
      let started = false;
      let aborted = false;
      let current: ClientRequest | undefined;
      sink.onAbort(() => {
        aborted = true;
        timeline?.markClientAbort();
        current?.destroy(new LocalVaultError('upstream_failed', 499, 'Broker client disconnected'));
      });
      this.host.parts.upstream.openUpstream(prepared.target, {
        operation: input.operation,
        method,
        headers,
        timeoutMs: 120_000,
        payload,
        generation: prepared.generation,
        failureMessage: 'Broker upstream stream failed',
        timeoutError: () => new LocalVaultError('upstream_timeout', 504, 'Broker stream timed out'),
        timeline,
      }, {
        canRetry: () => !aborted && !started,
        onRequest: request => {
          current = request;
          if (aborted) request.destroy(new LocalVaultError('upstream_failed', 499, 'Broker client disconnected'));
        },
        onError: (_request, safe) => {
          timeline?.fail(safe);
          if (started) {
            sink.destroy(safe);
            resolve();
          } else {
            reject(safe);
          }
        },
        onResponse: (request, response) => {
          if (prepared.generation !== this.host.generation) {
            response.destroy(new LocalVaultError('vault_locked', 423, 'Vault locked during request'));
            return;
          }
          if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400) {
            const location = response.headers.location;
            if (typeof location === 'string' && this.host.brokerRedirectPolicy.allowsGitHubLogRedirect({
              operation: input.operation, integrationId: input.ref.integrationId, requestUrl: prepared.target,
              status: response.statusCode, location,
            })) {
              response.resume();
              started = true;
              timeline?.setStatus(302);
              sink.start(302, { location });
              this.host.inFlight.delete(request);
              sink.end();
              resolve();
              return;
            }
            response.resume();
            request.destroy(new LocalVaultError('redirect_denied', 403, 'Broker redirects are disabled'));
            return;
          }
          const contentType = String(response.headers['content-type'] ?? '').toLowerCase();
          const bodyless = BrokerHttpBody.streamResponseIsBodyless(method, response.statusCode ?? 0, response.headers['content-length']);
          if (!binary && !bodyless && contentType && !contentType.startsWith('text/') && !contentType.includes('json') && !contentType.includes('event-stream') && !contentType.includes('ndjson')) {
            response.resume();
            request.destroy(new LocalVaultError('invalid_upstream_response', 502, 'Streaming adapter requires a textual upstream response'));
            return;
          }
          const blockedResponseHeaders = /^(set-cookie|cookie|authorization|proxy-authenticate|www-authenticate|x-api-key)$/i;
          const outputHeaders: Record<string, string> = {};
          for (const [name, value] of Object.entries(response.headers)) {
            if (blockedResponseHeaders.test(name) || typeof value !== 'string') continue;
            const structural = name.toLowerCase() === 'content-encoding' || name.toLowerCase() === 'content-length';
            outputHeaders[name] = structural ? value : BrokerCredentialFields.redact(value, prepared.secrets);
          }
          started = true;
          timeline?.setStatus(response.statusCode ?? 502);
          sink.start(response.statusCode ?? 502, outputHeaders);
          response.on('data', (chunk: Buffer) => {
            received += chunk.byteLength;
            if (received > streamLimit) {
              request.destroy(new LocalVaultError('response_too_large', 502, 'Broker stream exceeded the size limit'));
              return;
            }
            if (chunk.byteLength && !sink.write(chunk)) {
              response.pause();
              sink.onceDrain(() => response.resume());
            }
          });
          response.on('end', () => {
            try { this.host.requireGeneration(prepared.generation); }
            catch (error) { timeline?.fail(error); request.destroy(error as Error); return; }
            this.host.inFlight.delete(request);
            sink.end();
            resolve();
          });
          response.on('error', error => { timeline?.fail(error); request.destroy(error); });
        },
      });
    });
  }
}
