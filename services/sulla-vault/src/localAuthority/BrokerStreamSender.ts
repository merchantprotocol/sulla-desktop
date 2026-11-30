// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ClientRequest } from 'node:http';

import type { BrokerExecuteRequest } from '../contracts.js';
import type { CallTimeline } from '../observability/CallTimeline.js';
import type { LocalAuthorityHost } from './LocalAuthorityHost.js';
import { MAX_CREDENTIAL_RESPONSE_FRAME_BYTES, MAX_GIT_STREAM_BYTES, MAX_STREAM_BYTES } from './LocalAuthorityLimits.js';
import type { BrokerStreamSink, PreparedBrokerRequest } from './LocalAuthorityTypes.js';
import { LocalVaultError } from './LocalVaultError.js';
import { BrokerCredentialFields } from './BrokerCredentialFields.js';
import { BrokerHttpBody } from './BrokerHttpBody.js';
import { CredentialStreamResponseGuard, type CredentialStreamFormat } from './CredentialStreamResponseGuard.js';

/** Streams prepared responses with size limits and credential echo protection across chunk boundaries. */
export class BrokerStreamSender {
  constructor(private readonly host: LocalAuthorityHost) {}

  async sendStream(
    prepared: PreparedBrokerRequest,
    input: BrokerExecuteRequest,
    sink: BrokerStreamSink,
    timeline?: CallTimeline,
  ): Promise<void> {
    if (prepared.secrets.length) {
      try { BrokerCredentialFields.responseCredentialVariants(prepared.secrets); }
      catch { throw new LocalVaultError('invalid_upstream_response', 502, 'Credential response inspection exceeds its safe bound'); }
      if (input.responseType === 'binary-stream') {
        throw new LocalVaultError('invalid_upstream_response', 502, 'Credential-bearing binary response cannot be inspected safely');
      }
    }
    const method = input.method.toUpperCase();
    const blockedRequestHeaders = new Set(['host', 'content-length', 'connection', 'transfer-encoding', 'cookie', 'x-sulla-git-request-id']);
    const headers = Object.fromEntries(Object.entries(prepared.headers).filter(([name]) =>
      !blockedRequestHeaders.has(name.toLowerCase()) && (prepared.secrets.length === 0 || name.toLowerCase() !== 'accept-encoding')));
    // Secret-bearing streams are inspected as bytes; do not let upstream compression hide a reflection.
    if (prepared.secrets.length > 0) headers['accept-encoding'] = 'identity';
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
      let outputStarted = false;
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
          if (outputStarted) {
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
          const hasCredentials = prepared.secrets.length > 0;
          if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400) {
            const location = response.headers.location;
            if (typeof location === 'string' && this.host.brokerRedirectPolicy.allowsGitHubLogRedirect({
              operation: input.operation, integrationId: input.ref.integrationId, requestUrl: prepared.target,
              status: response.statusCode, location,
            })) {
              if (hasCredentials && (BrokerCredentialFields.redact(location, prepared.secrets) !== location || BrokerCredentialFields.hasUnsupportedTextEncoding(location))) {
                response.resume();
                request.destroy(new LocalVaultError('invalid_upstream_response', 502, 'Credential-bearing redirect cannot be inspected safely'));
                return;
              }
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
          const contentEncoding = String(response.headers['content-encoding'] ?? 'identity').toLowerCase();
          if (hasCredentials && contentEncoding && contentEncoding !== 'identity') {
            response.resume();
            request.destroy(new LocalVaultError('invalid_upstream_response', 502, 'Compressed upstream stream cannot be inspected safely'));
            return;
          }
          const rawContentType = String(response.headers['content-type'] ?? '');
          const contentType = rawContentType.toLowerCase();
          const bodyless = BrokerHttpBody.streamResponseIsBodyless(method, response.statusCode ?? 0, response.headers['content-length']);
          let credentialFormat: CredentialStreamFormat | undefined;
          if (hasCredentials && !bodyless) {
            const charset = /(?:^|;)\s*charset\s*=\s*["']?([^;"']+)/i.exec(rawContentType)?.[1]?.trim().toLowerCase();
            if (binary || charset && !['utf-8', 'utf8'].includes(charset)) {
              response.resume();
              request.destroy(new LocalVaultError('invalid_upstream_response', 502, 'Credential-bearing response representation cannot be inspected safely'));
              return;
            }
            credentialFormat = this.credentialStreamFormat(contentType);
            if (!credentialFormat) {
              response.resume();
              request.destroy(new LocalVaultError('invalid_upstream_response', 502, 'Credential-bearing response representation is unsupported'));
              return;
            }
          }
          if (!binary && !bodyless && contentType && !contentType.startsWith('text/') && !contentType.includes('json') && !contentType.includes('event-stream') && !contentType.includes('ndjson')) {
            response.resume();
            request.destroy(new LocalVaultError('invalid_upstream_response', 502, 'Streaming adapter requires a textual upstream response'));
            return;
          }
          const blockedResponseHeaders = /^(set-cookie|cookie|authorization|proxy-authenticate|www-authenticate|x-api-key)$/i;
          const outputHeaders: Record<string, string> = {};
          for (const [name, value] of Object.entries(response.headers)) {
            if (blockedResponseHeaders.test(name) || typeof value !== 'string' || BrokerCredentialFields.redact(name, prepared.secrets) !== name) continue;
            const structural = name.toLowerCase() === 'content-encoding' || name.toLowerCase() === 'content-length';
            if (hasCredentials && structural) continue;
            if (hasCredentials && BrokerCredentialFields.hasUnsupportedTextEncoding(value)) continue;
            outputHeaders[name] = structural ? value : BrokerCredentialFields.redact(value, prepared.secrets);
          }
          started = true;
          timeline?.setStatus(response.statusCode ?? 502);
          const credentialGuard = credentialFormat
            ? new CredentialStreamResponseGuard(
              prepared.secrets, credentialFormat,
              credentialFormat === 'json' ? MAX_CREDENTIAL_RESPONSE_FRAME_BYTES : streamLimit,
              MAX_CREDENTIAL_RESPONSE_FRAME_BYTES,
            )
            : undefined;
          const bufferJsonUntilInspected = credentialFormat === 'json';
          if (!bufferJsonUntilInspected) {
            outputStarted = true;
            sink.start(response.statusCode ?? 502, outputHeaders);
          }
          let responseTerminating = false;
          const writeSafeChunk = (safeChunk: Buffer) => {
            if (safeChunk.byteLength && !sink.write(safeChunk)) {
              response.pause();
              sink.onceDrain(() => response.resume());
            }
          };
          response.on('data', (chunk: Buffer) => {
            if (responseTerminating) return;
            received += chunk.byteLength;
            if (received > streamLimit) {
              responseTerminating = true;
              request.destroy(new LocalVaultError('response_too_large', 502, 'Broker stream exceeded the size limit'));
              return;
            }
            try {
              for (const safeChunk of credentialGuard ? credentialGuard.push(chunk) : [chunk]) writeSafeChunk(safeChunk);
            } catch (error) {
              responseTerminating = true;
              request.destroy(error as Error);
            }
          });
          response.on('end', () => {
            if (responseTerminating) return;
            let safeChunks: Buffer[];
            try { safeChunks = credentialGuard?.finish() ?? []; }
            catch (error) { responseTerminating = true; request.destroy(error as Error); return; }
            try { this.host.requireGeneration(prepared.generation); }
            catch (error) { timeline?.fail(error); responseTerminating = true; request.destroy(error as Error); return; }
            this.host.inFlight.delete(request);
            responseTerminating = true;
            if (bufferJsonUntilInspected) {
              const safeBody = Buffer.concat(safeChunks);
              if (safeBody.byteLength > MAX_CREDENTIAL_RESPONSE_FRAME_BYTES) {
                request.destroy(new LocalVaultError('response_too_large', 502, 'Credential-bearing JSON response exceeded the inspection limit'));
                return;
              }
              outputHeaders['content-length'] = String(safeBody.byteLength);
              outputStarted = true;
              sink.start(response.statusCode ?? 502, outputHeaders);
              writeSafeChunk(safeBody);
            } else {
              for (const safeChunk of safeChunks) writeSafeChunk(safeChunk);
            }
            sink.end();
            resolve();
          });
          response.on('error', error => {
            if (responseTerminating) return;
            timeline?.fail(error);
            responseTerminating = true;
            request.destroy(error);
          });
        },
      });
    });
  }

  private credentialStreamFormat(contentType: string): CredentialStreamFormat | undefined {
    const mediaType = contentType.split(';', 1)[0].trim();
    if (/^application\/(?:[a-z0-9!#$&^_.+-]+\+)?json$/.test(mediaType)) return 'json';
    if (mediaType === 'text/event-stream') return 'event-stream';
    if (mediaType === 'application/x-ndjson' || mediaType === 'application/ndjson') return 'ndjson';
    if (mediaType === 'text/plain') return 'text';
    return undefined;
  }
}
