// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ClientRequest, IncomingMessage } from 'node:http';

import type { BrokerExecuteRequest } from '../contracts.js';
import type { CallTimeline } from '../observability/CallTimeline.js';
import type { LocalAuthorityHost } from './LocalAuthorityHost.js';
import {
  CREDENTIAL_JSON_INSPECTION_RESERVATION_MULTIPLIER, CREDENTIAL_JSON_INSPECTION_RESERVATION_STEP_BYTES,
  MAX_CREDENTIAL_RESPONSE_FRAME_BYTES, MAX_GIT_STREAM_BYTES, MAX_STREAM_BYTES,
} from './LocalAuthorityLimits.js';
import type { BrokerStreamSink, PreparedBrokerRequest } from './LocalAuthorityTypes.js';
import { LocalVaultError } from './LocalVaultError.js';
import { BrokerCredentialFields } from './BrokerCredentialFields.js';
import { BrokerHttpBody } from './BrokerHttpBody.js';
import { CredentialByteStreamGuard, type CredentialResponseChunkGuard } from './CredentialByteStreamGuard.js';
import { CredentialStreamResponseGuard, type CredentialStreamFormat } from './CredentialStreamResponseGuard.js';
import { BrokerResponseStreamScanner } from './BrokerResponseStreamScanner.js';

const NON_RETRYABLE_RESPONSE_MESSAGE = 'The Vault blocked this provider response because it could not inspect it safely; it will not be retried.';

/** Streams prepared responses with size limits and credential echo protection across chunk boundaries. */
export class BrokerStreamSender {
  constructor(
    private readonly host: LocalAuthorityHost,
    private readonly responseScanner = new BrokerResponseStreamScanner(),
  ) {}

  async sendStream(
    prepared: PreparedBrokerRequest,
    input: BrokerExecuteRequest,
    sink: BrokerStreamSink,
    timeline?: CallTimeline,
    requestBody?: IncomingMessage,
    signal?: AbortSignal,
  ): Promise<void> {
    if (prepared.secrets.length) {
      try { BrokerCredentialFields.responseCredentialVariants(prepared.secrets); }
      catch {
        const failure = new LocalVaultError(
          'invalid_upstream_response', 502, 'Credential response inspection exceeds its safe bound',
          'response_uninspectable', undefined, undefined, 'credential_variant_limit', true,
        );
        const providerHost = prepared.target.hostname.toLowerCase();
        const safeHost = /^[a-z0-9.-]{1,253}$/.test(providerHost) ? providerHost : 'unknown';
        const callId = typeof timeline?.callId === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(timeline.callId)
          ? timeline.callId : 'unknown';
        console.warn(`[VaultBroker] ${ JSON.stringify({
          callId,
          code: 'invalid_upstream_response',
          reason: 'response_uninspectable',
          stage: 'before_output',
          rejectionClass: 'response_uninspectable',
          checkName: 'credential_variant_limit',
          providerHost: safeHost,
          requestId: callId,
          bytesSeen: 0,
        }) }`);
        timeline?.fail(failure);
        throw failure;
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
    if (requestBody && ['GET', 'HEAD'].includes(method)) {
      throw new LocalVaultError('invalid_request_body', 400, 'GET and HEAD broker calls cannot stream a body');
    }
    if (requestBody && prepared.body !== undefined) {
      throw new LocalVaultError('invalid_request_body', 400, 'A streamed broker body cannot be rewritten');
    }
    if (prepared.body !== undefined && method !== 'GET' && method !== 'HEAD') {
      payload = BrokerHttpBody.serializeBrokerBody(prepared.body);
      if (payload.byteLength > streamLimit) throw new LocalVaultError('request_too_large', 413, 'Broker request body is too large');
      headers['content-length'] = String(payload.byteLength);
    }
    if (requestBody) {
      const contentLength = requestBody.headers['content-length'];
      if (typeof contentLength === 'string') headers['content-length'] = contentLength;
    }
    const binary = input.responseType === 'binary-stream';

    await new Promise<void>((resolve, reject) => {
      let started = false;
      let outputStarted = false;
      let aborted = false;
      let bytesSeen = 0;
      let responseFormat: CredentialStreamFormat | undefined;
      let outputBytesWritten = 0;
      let outputTail = '';
      let outputRecordBoundary = false;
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
      const safeFailure = (error: unknown): Error => error instanceof LocalVaultError
        ? error
        : new LocalVaultError('upstream_failed', 502, 'Broker upstream stream failed', 'upstream_stream_failed');
      const fail = (error: unknown, request?: ClientRequest, response?: IncomingMessage) => {
        if (settled) return;
        const failure = safeFailure(error);
        const detail = failure as Error & { code?: unknown; reason?: unknown; checkName?: unknown };
        const safeToken = (value: unknown): string | undefined =>
          typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(value) ? value : undefined;
        const stage = outputStarted ? 'mid_stream' : 'before_output';
        const isResponseRejection = failure instanceof LocalVaultError && failure.guardRejection;
        const providerHost = prepared.target.hostname.toLowerCase();
        console.warn(`[VaultBroker] ${ JSON.stringify({
          callId: timeline?.callId ?? 'unknown',
          code: safeToken(detail.code) ?? 'upstream_failed',
          ...(isResponseRejection && LocalVaultError.safeGuardReason(detail.reason) ? { reason: detail.reason } : {}),
          stage,
          ...(isResponseRejection ? {
            rejectionClass: LocalVaultError.safeGuardReason(detail.reason) ? detail.reason : 'invalid_upstream_response',
            checkName: safeToken(detail.checkName) ?? 'unknown',
            providerHost: /^[a-z0-9.-]{1,253}$/.test(providerHost) ? providerHost : 'unknown',
            requestId: safeToken(timeline?.callId) ?? 'unknown',
            bytesSeen,
          } : {}),
        }) }`);
        timeline?.fail(failure);
        abortController.abort(failure);
        if (outputStarted) {
          const terminalError = isResponseRejection ? this.nonRetryableResponseEvent(responseFormat, timeline?.callId) : undefined;
          if (terminalError) {
            try {
              const separator = this.recordSeparator(responseFormat);
              if (outputBytesWritten > 0 && separator && !outputRecordBoundary) sink.write(Buffer.from(separator, 'utf8'));
              sink.write(terminalError);
              sink.end();
            }
            catch { sink.destroy(failure); }
          } else sink.destroy(failure);
          // A readable terminal response is still a denial for the audit caller.
          settle(failure);
        } else {
          settle(failure);
        }
        if (response && !response.destroyed) response.destroy(failure);
        const upstreamRequest = request ?? current;
        if (upstreamRequest) this.host.inFlight.delete(upstreamRequest);
        if (upstreamRequest && !upstreamRequest.destroyed) upstreamRequest.destroy(failure);
      };
      abortClient = () => {
        if (aborted) return;
        aborted = true;
        if (!signal?.aborted) timeline?.markClientAbort();
        abortController.abort();
        if (current) this.host.inFlight.delete(current);
        current?.destroy(new LocalVaultError('upstream_failed', 499, 'Broker client disconnected'));
        settle();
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
        timeoutMs: 120_000,
        payload,
        payloadStream: requestBody,
        maxPayloadBytes: streamLimit,
        onPayloadBytes: bytes => timeline?.setRequestBytes(bytes),
        generation: prepared.generation,
        failureMessage: 'Broker upstream stream failed',
        timeoutError: () => new LocalVaultError('upstream_timeout', 504, 'Broker stream timed out'),
        timeline,
        signal: abortController.signal,
      }, {
        canRetry: () => !aborted && !started && !requestBody,
        onRequest: request => {
          current = request;
          if (aborted) request.destroy(new LocalVaultError('upstream_failed', 499, 'Broker client disconnected'));
        },
        onError: (_request, safe) => {
          if (aborted || settled) { settle(); return; }
          fail(safe, _request);
        },
        onResponse: (request, response) => {
          // A response has arrived, so retrying this request could duplicate a provider operation.
          started = true;
          if (prepared.generation !== this.host.generation) {
            fail(new LocalVaultError('vault_locked', 423, 'Vault locked during request'), request, response);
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
                fail(new LocalVaultError('invalid_upstream_response', 502, 'Credential-bearing redirect cannot be inspected safely', 'response_uninspectable', undefined, undefined, 'redirect_inspection', true), request, response);
                return;
              }
              response.resume();
              started = true;
              timeline?.setStatus(302);
              sink.start(302, { location });
              this.host.inFlight.delete(request);
              sink.end();
              settle();
              return;
            }
            fail(new LocalVaultError('redirect_denied', 403, 'Broker redirects are disabled'), request, response);
            return;
          }
          const contentEncoding = String(response.headers['content-encoding'] ?? 'identity').toLowerCase();
          if (hasCredentials && contentEncoding && contentEncoding !== 'identity') {
            fail(new LocalVaultError('invalid_upstream_response', 502, 'Compressed upstream stream cannot be inspected safely', 'upstream_compressed', undefined, undefined, 'compressed_response', true), request, response);
            return;
          }
          const rawContentType = String(response.headers['content-type'] ?? '');
          const contentType = rawContentType.toLowerCase();
          const bodyless = BrokerHttpBody.streamResponseIsBodyless(method, response.statusCode ?? 0, response.headers['content-length']);
          let credentialFormat: CredentialStreamFormat | undefined;
          let byteGuard: CredentialByteStreamGuard | undefined;
          if (hasCredentials && !bodyless && binary) {
            // Opaque git packs are inspected as raw bytes; nothing is decoded or rewritten.
            byteGuard = new CredentialByteStreamGuard(prepared.secrets, streamLimit);
          } else if (hasCredentials && !bodyless) {
            const mediaType = this.diagnosticMediaType(contentType, prepared.secrets);
            const charset = /(?:^|;)\s*charset\s*=\s*["']?([^;"']+)/i.exec(rawContentType)?.[1]?.trim().toLowerCase();
            if (charset && !['utf-8', 'utf8'].includes(charset)) {
              fail(new LocalVaultError('invalid_upstream_response', 502, `Credential-bearing response representation cannot be inspected safely (media type: ${ mediaType }, non-UTF-8 charset)`, 'upstream_charset_unsupported', undefined, undefined, 'unsupported_charset', true), request, response);
              return;
            }
            credentialFormat = this.credentialStreamFormat(contentType, prepared, headers);
            responseFormat = credentialFormat;
            if (!credentialFormat) {
              fail(new LocalVaultError('invalid_upstream_response', 502, `Credential-bearing response representation is unsupported (media type: ${ mediaType })`, 'upstream_media_type_unsupported', undefined, undefined, 'unsupported_media_type', true), request, response);
              return;
            }
          }
          if (!binary && !bodyless && contentType && !contentType.startsWith('text/') && !contentType.includes('json') && !contentType.includes('event-stream') && !contentType.includes('ndjson')) {
            fail(new LocalVaultError('invalid_upstream_response', 502, 'Streaming adapter requires a textual upstream response', 'upstream_media_type_unsupported', undefined, undefined, 'response_media_type'), request, response);
            return;
          }
          const blockedResponseHeaders = /^(set-cookie|cookie|authorization|proxy-authenticate|www-authenticate|x-api-key|connection|keep-alive|proxy-connection|te|trailer|transfer-encoding|upgrade|x-sulla-vault-error|x-sulla-vault-error-reason|x-sulla-call-id|x-sulla-bridge-call-id|x-sulla-git-request-id|x-should-retry)$/i;
          const outputHeaders: Record<string, string> = {};
          for (const [name, value] of Object.entries(response.headers)) {
            if (blockedResponseHeaders.test(name) || typeof value !== 'string' || BrokerCredentialFields.redact(name, prepared.secrets) !== name) continue;
            const structural = name.toLowerCase() === 'content-encoding' || name.toLowerCase() === 'content-length';
            if (hasCredentials && structural) continue;
            if (hasCredentials && BrokerCredentialFields.hasUnsupportedTextEncoding(value)) continue;
            outputHeaders[name] = structural ? value : BrokerCredentialFields.redact(value, prepared.secrets);
          }
          timeline?.setStatus(response.statusCode ?? 502);
          const credentialGuard: CredentialResponseChunkGuard | undefined = byteGuard ?? (credentialFormat
            ? new CredentialStreamResponseGuard(
              prepared.secrets, credentialFormat,
              credentialFormat === 'json' ? MAX_CREDENTIAL_RESPONSE_FRAME_BYTES : streamLimit,
              MAX_CREDENTIAL_RESPONSE_FRAME_BYTES,
            )
            : undefined);
          const bufferJsonUntilInspected = credentialFormat === 'json';
          const bufferUnframedTextUntilInspected = credentialFormat === 'text';
          const bufferUntilInspected = bufferJsonUntilInspected || bufferUnframedTextUntilInspected;
          const declaredBufferedBytes = bufferUntilInspected
            ? this.contentLengthBytes(response.headers['content-length'])
            : undefined;
          let reservedInspectionBytes = 0;
          if (bufferUnframedTextUntilInspected && declaredBufferedBytes !== undefined && declaredBufferedBytes > MAX_CREDENTIAL_RESPONSE_FRAME_BYTES) {
            fail(this.unframedTextInspectionLimitError(), request, response);
            return;
          }
          if (bufferJsonUntilInspected && declaredBufferedBytes !== undefined) {
            // Reserve the known, bounded body working set before the first byte can enter the inspector.
            reservedInspectionBytes = this.credentialJsonInspectionReservationBytes(declaredBufferedBytes);
            if (!sink.reserveResponseBytes(reservedInspectionBytes)) {
              // Whole-body JSON has not sent downstream headers yet, so reject cleanly and ask the caller to retry.
              fail(this.jsonInspectionBusyError(), request, response);
              return;
            }
          } else if (bufferUnframedTextUntilInspected && declaredBufferedBytes !== undefined) {
            reservedInspectionBytes = declaredBufferedBytes;
            if (!sink.reserveResponseBytes(reservedInspectionBytes)) {
              fail(this.jsonInspectionBusyError(), request, response);
              return;
            }
          }
          const trackedSink: BrokerStreamSink = {
            start: (status, responseHeaders) => sink.start(status, responseHeaders),
            write: chunk => {
              const accepted = sink.write(chunk);
              outputBytesWritten += chunk.byteLength;
              outputTail = `${ outputTail }${ chunk.toString('latin1') }`.slice(-4);
              outputRecordBoundary = responseFormat === 'event-stream'
                ? /(?:\r?\n\r?\n)$/.test(outputTail)
                : responseFormat === 'ndjson' && /(?:\r?\n)$/.test(outputTail);
              return accepted;
            },
            onceDrain: callback => sink.onceDrain(callback),
            reserveResponseBytes: bytes => sink.reserveResponseBytes(bytes),
            end: () => sink.end(),
            destroy: error => sink.destroy(error),
            onAbort: callback => sink.onAbort(callback),
          };
          void this.responseScanner.pipe({
            response,
            sink: trackedSink,
            status: response.statusCode ?? 502,
            headers: outputHeaders,
            guard: credentialGuard,
            recordFormat: credentialFormat === 'event-stream' || credentialFormat === 'ndjson' ? credentialFormat : undefined,
            signal: abortController.signal,
            maxBytes: streamLimit,
            maxBufferedBytes: MAX_CREDENTIAL_RESPONSE_FRAME_BYTES,
            inspectionLimitError: bufferUnframedTextUntilInspected ? () => this.unframedTextInspectionLimitError() : undefined,
            bufferUntilComplete: bufferUntilInspected,
            guardBuffersUntilComplete: bufferJsonUntilInspected,
            onBufferedBytes: bufferUntilInspected ? bytesBuffered => {
              const reservationBytes = bufferJsonUntilInspected
                ? this.credentialJsonInspectionReservationBytes(bytesBuffered, declaredBufferedBytes === undefined)
                : bytesBuffered;
              if (reservationBytes <= reservedInspectionBytes) return;
              if (!sink.reserveResponseBytes(reservationBytes)) throw this.jsonInspectionBusyError();
              reservedInspectionBytes = reservationBytes;
            } : undefined,
            beforeFinish: () => this.host.requireGeneration(prepared.generation),
            onBytesSeen: bytes => { bytesSeen = bytes; },
            onStarted: () => { outputStarted = true; },
          }).then(() => {
            this.host.inFlight.delete(request);
            settle();
          }).catch(error => {
            fail(error, request, response);
          });
        },
      });
      } catch (error) {
        settle(error instanceof Error ? error : new Error('Broker upstream stream failed'));
      }
    });
  }

  /**
   * Picks the inspection format for a credential-bearing textual response. Clearly binary media
   * types stay unsupported. An untyped body (chatgpt.com answers Codex /responses streams and error
   * replies without a content-type) is classified only from request-side signals the upstream cannot
   * forge: an SSE request is framed as an event stream, so its JSON data frames are decoded and
   * scrubbed instead of tripping the raw-text escape check; anything else is scanned as raw text.
   */
  private credentialStreamFormat(
    contentType: string,
    prepared: PreparedBrokerRequest,
    requestHeaders: Record<string, string>,
  ): CredentialStreamFormat | undefined {
    const mediaType = contentType.split(';', 1)[0].trim();
    if (/^application\/(?:[a-z0-9!#$&^_.+-]+\+)?json$/.test(mediaType)) return 'json';
    if (mediaType === 'text/event-stream') return 'event-stream';
    if (mediaType === 'application/x-ndjson' || mediaType === 'application/ndjson') return 'ndjson';
    if (!mediaType) return this.requestExpectsEventStream(prepared, requestHeaders) ? 'event-stream' : 'text';
    if (mediaType.startsWith('text/')) return 'text';
    return undefined;
  }

  private requestExpectsEventStream(prepared: PreparedBrokerRequest, requestHeaders: Record<string, string>): boolean {
    const accept = Object.entries(requestHeaders).find(([name]) => name.toLowerCase() === 'accept')?.[1];
    if (typeof accept === 'string' && /(?:^|,)\s*text\/event-stream\b/i.test(accept)) return true;
    return /\/responses\/?$/.test(prepared.target.pathname);
  }

  private contentLengthBytes(value: string | number | undefined): number | undefined {
    if (value === undefined) return undefined;
    const raw = String(value).trim();
    if (!/^\d+$/.test(raw)) return undefined;
    const bytes = Number(raw);
    return Number.isSafeInteger(bytes) ? bytes : undefined;
  }

  private unframedTextInspectionLimitError(): LocalVaultError {
    return new LocalVaultError(
      'invalid_upstream_response', 502, 'Credential-bearing unframed text exceeds its safe inspection bound',
      'response_uninspectable', undefined, undefined, 'unframed_text_inspection_limit', true,
    );
  }

  private credentialJsonInspectionReservationBytes(bytes: number, roundUpToStep = false): number {
    const boundedBytes = Math.min(Math.max(0, Math.floor(bytes)), MAX_CREDENTIAL_RESPONSE_FRAME_BYTES);
    const inspectionBytes = roundUpToStep && boundedBytes > 0
      ? Math.min(
        Math.ceil(boundedBytes / CREDENTIAL_JSON_INSPECTION_RESERVATION_STEP_BYTES) * CREDENTIAL_JSON_INSPECTION_RESERVATION_STEP_BYTES,
        MAX_CREDENTIAL_RESPONSE_FRAME_BYTES,
      )
      : boundedBytes;
    return inspectionBytes * CREDENTIAL_JSON_INSPECTION_RESERVATION_MULTIPLIER;
  }

  private jsonInspectionBusyError(): LocalVaultError {
    return new LocalVaultError('VAULT_BUSY', 503, 'Vault is busy inspecting a credential-bearing JSON response', 'memory_budget');
  }

  private nonRetryableResponseEvent(format: CredentialStreamFormat | undefined, callId?: string): Buffer | undefined {
    if (format !== 'event-stream' && format !== 'ndjson') return undefined;
    const data = JSON.stringify({
      type: 'error',
      error: { type: 'invalid_request_error', message: NON_RETRYABLE_RESPONSE_MESSAGE },
      retryable: false,
    });
    const trustedId = typeof callId === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(callId) ? callId : 'unknown';
    return Buffer.from(format === 'event-stream' ? `id: ${ trustedId }\nevent: error\ndata: ${ data }\n\n` : `${ data }\n`, 'utf8');
  }

  private recordSeparator(format: CredentialStreamFormat | undefined): string | undefined {
    if (format === 'event-stream') return '\n\n';
    if (format === 'ndjson') return '\n';
    return undefined;
  }

  /** The bare media type for error messages; never echoes parameters or anything credential-shaped. */
  private diagnosticMediaType(contentType: string, secrets: readonly string[]): string {
    const mediaType = contentType.split(';', 1)[0].trim();
    if (!mediaType) return '(none)';
    const wellFormed = mediaType.length <= 100 && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mediaType);
    if (!wellFormed || BrokerCredentialFields.redact(mediaType, [...secrets]) !== mediaType) return '(unrecognized)';
    return mediaType;
  }
}
