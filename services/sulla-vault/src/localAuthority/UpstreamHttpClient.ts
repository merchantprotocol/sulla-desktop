// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ClientRequest, IncomingMessage } from 'node:http';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import https from 'node:https';
import { performance } from 'node:perf_hooks';
import { setTimeout as retryDelay } from 'node:timers/promises';

import type { BrokerExecuteResponse } from '../contracts.js';
import { pinnedAddressesLookup, pinnedLookup, type PinnedAddress } from '../pinnedLookup.js';
import {
  describeUpstreamError, familySummary, formatUpstreamFailureLog, isReconnectableUpstreamError, retryAddressOrder,
  UPSTREAM_CONNECT_TIMEOUT_MS, UPSTREAM_FIRST_ATTEMPT_FAMILY_TIMEOUT_MS, UPSTREAM_MAX_ATTEMPTS,
  UPSTREAM_RETRY_ATTEMPT_FAMILY_TIMEOUT_MS, UPSTREAM_RETRY_DELAYS_MS,
  upstreamFailurePhase, upstreamFailureReason,
} from '../upstreamEgress.js';
import type { LocalAuthorityHost } from './LocalAuthorityHost.js';
import { MAX_RESPONSE_BYTES } from './LocalAuthorityLimits.js';
import { LocalVaultError } from './LocalVaultError.js';
import { BrokerCredentialFields } from './BrokerCredentialFields.js';
import { BrokerHttpBody } from './BrokerHttpBody.js';
import { BufferedBrokerResponseReader } from './BufferedBrokerResponseReader.js';
import { CredentialBufferedResponseHandler } from './CredentialBufferedResponseHandler.js';
import { ValidatedUpstreamResolver } from './ValidatedUpstreamResolver.js';
import type { CallTimeline } from '../observability/CallTimeline.js';

export interface UpstreamHttpRequestFactory {
  request(options: https.RequestOptions, callback: (response: IncomingMessage) => void): ClientRequest;
}

class NodeHttpsRequestFactory implements UpstreamHttpRequestFactory {
  request(options: https.RequestOptions, callback: (response: IncomingMessage) => void): ClientRequest {
    return https.request(options, callback);
  }
}

/**
 * Pinned, SSRF-checked HTTPS to broker upstreams: cached initial DNS validation, fresh DNS on
 * connect-phase retries over a fresh socket, and the buffered request/response path with redaction and size limits.
 * Moved verbatim from LocalVaultAuthority (E9); in-flight requests and generation live on the host.
 */
export class UpstreamHttpClient {
  constructor(
    private readonly host: LocalAuthorityHost,
    private readonly upstreamResolver = new ValidatedUpstreamResolver(),
    /** Only explicit code compositions may add a private CA; production defaults to system trust. */
    private readonly trustAnchor?: string | Buffer,
    private readonly requestFactory: UpstreamHttpRequestFactory = new NodeHttpsRequestFactory(),
    private readonly bufferedResponseHandler = new CredentialBufferedResponseHandler(),
    private readonly bufferedResponseReader = new BufferedBrokerResponseReader(),
  ) {}

  async validateTarget(
    raw: string,
    timeline?: CallTimeline,
    signal?: AbortSignal,
  ): Promise<URL & { pinnedAddress: string; pinnedFamily: 4 | 6; pinnedAddresses: PinnedAddress[] }> {
    let url: URL;
    try { url = new URL(raw); } catch { throw new LocalVaultError('invalid_destination', 400, 'Destination URL is invalid'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
      throw new LocalVaultError('invalid_destination', 403, 'Destination must be HTTPS without credentials or fragments');
    }
    const pinnedAddresses = await this.resolvePinnedAddresses(url.hostname, {}, 1, timeline, signal);
    return Object.assign(url, {
      pinnedAddress: pinnedAddresses[0].address,
      pinnedFamily: pinnedAddresses[0].family,
      pinnedAddresses,
    });
  }

  /** Resolve validated public pins, optionally bypassing the cache for connect retries. */
  protected async resolvePinnedAddresses(
    hostname: string, options: { fresh?: boolean } = {}, attempt = 1, timeline?: CallTimeline, signal?: AbortSignal,
  ): Promise<PinnedAddress[]> {
    signal?.throwIfAborted();
    try {
      const resolve = () => this.upstreamResolver.resolve(hostname, options);
      const pins = timeline ? await timeline.measureAsync('dnsMs', resolve) : await resolve();
      signal?.throwIfAborted();
      return pins;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof LocalVaultError) throw error;
      const detail = describeUpstreamError(error);
      const willRetry = detail.code === 'EAI_AGAIN' && attempt < UPSTREAM_MAX_ATTEMPTS;
      console.warn(formatUpstreamFailureLog({
        operation: 'dns.lookup', hostname, attempt, maxAttempts: UPSTREAM_MAX_ATTEMPTS, phase: 'dns', detail,
        families: 'none', reusedSocket: false, willRetry, callId: timeline?.callId,
      }));
      if (willRetry) {
        try { await retryDelay(UPSTREAM_RETRY_DELAYS_MS[attempt - 1], undefined, { signal }); }
        catch (error) { signal?.throwIfAborted(); throw error; }
        return this.resolvePinnedAddresses(hostname, options, attempt + 1, timeline, signal);
      }
      throw new LocalVaultError('upstream_failed', 502, 'Broker upstream DNS lookup failed', upstreamFailureReason('dns', detail.code));
    }
  }

  /**
   * Open one upstream HTTPS request with connect-phase self-healing.
   *
   * A failure before the TLS handshake completes on a fresh socket means no
   * request bytes reached the upstream, so it is safe to re-resolve DNS and
   * try twice more (other address family first). Reused keep-alive sockets and
   * failures after the handshake are never retried. Every failure is logged
   * with its errno/syscall/family and surfaces a non-secret reason code.
   */
  openUpstream(
    target: URL & { pinnedAddress: string; pinnedFamily: 4 | 6; pinnedAddresses?: PinnedAddress[] },
    options: {
      operation:  string;
      method:     string;
      headers:    Record<string, string>;
      timeoutMs:  number;
      payload?:   Buffer;
      payloadStream?: Readable;
      maxPayloadBytes?: number;
      onPayloadBytes?: (bytes: number) => void;
      generation: number;
      failureMessage: string;
      timeoutError: () => LocalVaultError;
      timeline?: CallTimeline;
      signal?: AbortSignal;
    },
    hooks: {
      onRequest(request: ClientRequest): void;
      onResponse(request: ClientRequest, response: IncomingMessage): void;
      onError(request: ClientRequest, error: LocalVaultError): void;
      canRetry?(): boolean;
    },
  ): void {
    const maxAttempts = UPSTREAM_MAX_ATTEMPTS;
    const start = (addresses: PinnedAddress[], attempt: number) => {
      let connected = false;
      let reusedSocket = false;
      let connectStartedAt: number | undefined;
      let connectMeasured = false;
      let socketAssignmentMeasured = false;
      let socketAssignmentStartedAt: number | undefined;
      let socketAssignedAt: number | undefined;
      let requestFinishedAt: number | undefined;
      const requestStartedAt = performance.now();
      let requestCreatedAt = performance.now();
      const recordSocketAssignment = (outcome: 'assigned' | 'failed_before_assignment') => {
        if (socketAssignmentMeasured) return;
        socketAssignmentMeasured = true;
        options.timeline?.recordUpstreamSocketAssignment(
          performance.now() - (socketAssignmentStartedAt ?? requestCreatedAt), outcome, attempt,
        );
      };
      let connectTimer: ReturnType<typeof setTimeout> | undefined;
      const clearConnectTimer = () => { if (connectTimer) clearTimeout(connectTimer); connectTimer = undefined };
      const recordConnectTime = () => {
        if (connectMeasured || connectStartedAt === undefined) return;
        connectMeasured = true;
        options.timeline?.recordDuration('connectTlsMs', performance.now() - connectStartedAt);
      };
      this.host.requireGeneration(options.generation);
      // Family-autoselection fields are honoured by net.connect but missing from http's option types.
      const requestOptions: https.RequestOptions & { autoSelectFamily?: boolean; autoSelectFamilyAttemptTimeout?: number } = {
        protocol: 'https:',
        hostname: target.hostname,
        servername: target.hostname,
        port: target.port ? Number(target.port) : 443,
        path: `${ target.pathname }${ target.search }`,
        method: options.method,
        headers: options.headers,
        timeout: options.timeoutMs,
        autoSelectFamily: true,
        autoSelectFamilyAttemptTimeout: attempt === 1 ? UPSTREAM_FIRST_ATTEMPT_FAMILY_TIMEOUT_MS : UPSTREAM_RETRY_ATTEMPT_FAMILY_TIMEOUT_MS,
        lookup: addresses.length ? pinnedAddressesLookup(addresses) : pinnedLookup(target.pinnedAddress, target.pinnedFamily),
        ...(this.trustAnchor ? { ca: this.trustAnchor } : {}),
      };
      requestCreatedAt = performance.now();
      socketAssignmentStartedAt = performance.now();
      const request = this.requestFactory.request(requestOptions, response => {
        const headersAt = performance.now();
        options.timeline?.recordDuration(
          'upstreamHeadersMs', headersAt - Math.max(requestFinishedAt ?? requestStartedAt, socketAssignedAt ?? requestStartedAt),
        );
        options.timeline?.setStatus(response.statusCode ?? 502);
        let firstByteAt: number | undefined;
        response.once('data', () => {
          firstByteAt = performance.now();
          options.timeline?.recordDuration('firstByteMs', firstByteAt - headersAt);
        });
        response.once('end', () => {
          if (firstByteAt !== undefined) options.timeline?.recordDuration('lastByteMs', performance.now() - firstByteAt);
        });
        hooks.onResponse(request, response);
      });
      this.host.inFlight.add(request);
      hooks.onRequest(request);
      request.once('finish', () => { requestFinishedAt = performance.now(); });
      request.on('socket', socket => {
        recordSocketAssignment('assigned');
        socketAssignedAt = performance.now();
        if (request.reusedSocket) {
          connected = true;
          reusedSocket = true;
          options.timeline?.recordDuration('connectTlsMs', 0);
          connectMeasured = true;
          return;
        }
        connectStartedAt = performance.now();
        connectTimer = setTimeout(() => {
          request.destroy(Object.assign(new Error('Upstream connect timed out'), { code: 'UPSTREAM_CONNECT_TIMEOUT', syscall: 'connect' }));
        }, UPSTREAM_CONNECT_TIMEOUT_MS);
        connectTimer.unref?.();
        socket.once('secureConnect', () => { connected = true; recordConnectTime(); clearConnectTimer() });
        socket.once('close', clearConnectTimer);
      });
      request.on('timeout', () => request.destroy(options.timeoutError()));
      request.on('error', error => {
        recordSocketAssignment('failed_before_assignment');
        recordConnectTime();
        clearConnectTimer();
        this.host.inFlight.delete(request);
        if (options.signal?.aborted) {
          const cancelled = error instanceof LocalVaultError && error.status === 499
            ? error
            : new LocalVaultError('upstream_failed', 499, 'Broker client disconnected');
          hooks.onError(request, cancelled);
          return;
        }
        if (error instanceof LocalVaultError) {
          hooks.onError(request, error);
          return;
        }
        const detail = describeUpstreamError(error);
        const phase = upstreamFailurePhase(detail.code, connected);
        const reason = upstreamFailureReason(phase, detail.code === 'UPSTREAM_CONNECT_TIMEOUT' ? 'timeout' : detail.code);
        const willRetry = attempt < maxAttempts && isReconnectableUpstreamError(error, connected) && (hooks.canRetry?.() ?? true);
        console.warn(formatUpstreamFailureLog({
          operation: options.operation, hostname: target.hostname, attempt, maxAttempts, phase, detail,
          families: familySummary(addresses), reusedSocket, willRetry, callId: options.timeline?.callId,
        }));
        const failure = new LocalVaultError('upstream_failed', 502, options.failureMessage, reason);
        if (!willRetry) {
          hooks.onError(request, failure);
          return;
        }
        // Initial validation may use the cache; after a connect failure, bypass it so a network change is observed immediately.
        const signal = options.signal;
        this.resolvePinnedAddresses(target.hostname, { fresh: true }, 1, options.timeline, signal).then(async fresh => {
          if (!(hooks.canRetry?.() ?? true)) throw failure;
          const retryAddresses = retryAddressOrder(fresh, detail.attempts.length ? detail.attempts : addresses.map(candidate => `v${ candidate.family }:${ detail.code }`));
          await retryDelay(UPSTREAM_RETRY_DELAYS_MS[attempt - 1], undefined, { signal });
          signal?.throwIfAborted();
          if (!(hooks.canRetry?.() ?? true)) throw failure;
          start(retryAddresses, attempt + 1);
        }).catch(error => {
          const chosen = signal?.aborted ? signal.reason : error;
          hooks.onError(request, chosen instanceof LocalVaultError ? chosen : failure);
        });
      });
      const onAbort = () => request.destroy(options.signal?.reason instanceof LocalVaultError
        ? options.signal.reason
        : new LocalVaultError('invalid_operation', 400, 'Broker request cancelled'));
      const removeAbortListener = () => options.signal?.removeEventListener('abort', onAbort);
      if (options.signal) {
        options.signal.addEventListener('abort', onAbort, { once: true });
        request.once('close', removeAbortListener);
        if (options.signal.aborted) {
          onAbort();
          return;
        }
      }
      if (options.payloadStream) {
        let forwarded = 0;
        const maxPayloadBytes = options.maxPayloadBytes ?? MAX_RESPONSE_BYTES;
        const bounded = new Transform({
          writableHighWaterMark: 16 * 1024,
          readableHighWaterMark: 16 * 1024,
          transform(chunk: Buffer, _encoding, callback) {
            forwarded += chunk.byteLength;
            options.onPayloadBytes?.(forwarded);
            if (forwarded > maxPayloadBytes) {
              callback(new LocalVaultError('request_too_large', 413, 'Broker request body is too large'));
              return;
            }
            callback(null, chunk);
          },
        });
        const transfer = options.signal
          ? pipeline(options.payloadStream, bounded, request, { signal: options.signal })
          : pipeline(options.payloadStream, bounded, request);
        void transfer.catch(error => {
          if (!request.destroyed) request.destroy(error instanceof Error ? error : new Error('Broker request stream failed'));
        });
      } else {
        if (options.payload) request.write(options.payload);
        request.end();
      }
    };
    start(target.pinnedAddresses?.length ? [...target.pinnedAddresses] : [], 1);
  }

  async send(
    url: URL & { pinnedAddress: string; pinnedFamily: 4 | 6; pinnedAddresses?: PinnedAddress[] },
    methodInput: string,
    headersInput: Record<string, string>,
    bodyInput: unknown,
    responseType: 'json' | 'text' | 'base64',
    secrets: string[],
    generation: number,
    redactResponseBody = true,
    maxRequestBytes = MAX_RESPONSE_BYTES,
    maxResponseBytes = MAX_RESPONSE_BYTES,
    operation = 'broker.request',
    integrationId?: string,
    timeline?: CallTimeline,
    signal?: AbortSignal,
    allowPreTlsRetries = true,
  ): Promise<BrokerExecuteResponse> {
    if (redactResponseBody && secrets.length) {
      try { BrokerCredentialFields.responseCredentialVariants(secrets); }
      catch { throw new LocalVaultError('invalid_upstream_response', 502, 'Credential response inspection exceeds its safe bound'); }
      if (responseType === 'base64') {
        throw new LocalVaultError('invalid_upstream_response', 502, 'Credential-bearing binary response cannot be inspected safely');
      }
    }
    const method = methodInput.toUpperCase();
    if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      throw new LocalVaultError('method_denied', 403, 'HTTP method is not allowed');
    }
    const blockedRequestHeaders = new Set(['host', 'content-length', 'connection', 'transfer-encoding', 'cookie']);
    const headers = Object.fromEntries(Object.entries(headersInput).filter(([name]) => !blockedRequestHeaders.has(name.toLowerCase())));
    headers['accept-encoding'] = 'identity';
    let payload: Buffer | undefined;
    if (bodyInput !== undefined && method !== 'GET' && method !== 'HEAD') {
      payload = BrokerHttpBody.serializeBrokerBody(bodyInput);
      if (payload.byteLength > maxRequestBytes) throw new LocalVaultError('request_too_large', 413, 'Broker request body is too large');
      headers['content-length'] = String(payload.byteLength);
      if (!BrokerHttpBody.headerValue(headers, 'content-type')) {
        headers['content-type'] = Buffer.isBuffer(bodyInput)
          ? 'application/octet-stream'
          : bodyInput instanceof URLSearchParams ? 'application/x-www-form-urlencoded'
            : typeof bodyInput === 'string' ? 'text/plain; charset=utf-8' : 'application/json';
      }
    }

    return new Promise<BrokerExecuteResponse>((resolve, reject) => {
      this.openUpstream(url, {
        operation: 'broker.request',
        method,
        headers,
        timeoutMs: 30_000,
        payload,
        generation,
        failureMessage: 'Broker upstream request failed',
        timeoutError: () => new LocalVaultError('upstream_timeout', 504, 'Broker request timed out'),
        timeline,
        signal,
      }, {
        onRequest: () => undefined,
        onError: (_request, error) => reject(error),
        onResponse: (request, response) => {
          if (generation !== this.host.generation) {
            response.destroy(new LocalVaultError('vault_locked', 423, 'Vault locked during request'));
            return;
          }
          if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400) {
            const location = response.headers.location;
            if (typeof location === 'string' && this.host.brokerRedirectPolicy.allowsGitHubLogRedirect({
              operation, integrationId, requestUrl: url,
              status: response.statusCode, location,
            })) {
              response.resume();
              if (redactResponseBody && secrets.length > 0 &&
                  (BrokerCredentialFields.redact(location, secrets) !== location || BrokerCredentialFields.hasUnsupportedTextEncoding(location))) {
                this.host.inFlight.delete(request);
                reject(new LocalVaultError('invalid_upstream_response', 502, 'Credential-bearing redirect cannot be inspected safely'));
                return;
              }
              this.host.inFlight.delete(request);
              resolve({ status: 302, headers: { location }, body: '' });
              return;
            }
            response.resume();
            reject(new LocalVaultError('redirect_denied', 403, 'Broker redirects are disabled'));
            return;
          }
          const contentEncoding = String(response.headers['content-encoding'] ?? 'identity').toLowerCase();
          if (contentEncoding && contentEncoding !== 'identity') {
            response.resume();
            request.destroy(new LocalVaultError('invalid_upstream_response', 502, 'Compressed broker responses are not accepted'));
            return;
          }
          const githubJsonLimit = redactResponseBody && secrets.length > 0
            ? this.bufferedResponseHandler.githubJsonLimit(operation, responseType, response)
            : undefined;
          this.bufferedResponseReader.read(response, method, githubJsonLimit ?? maxResponseBytes, githubJsonLimit !== undefined, {
            onError: (error, incomplete) => {
              if (incomplete) {
                this.host.inFlight.delete(request);
                reject(signal?.aborted ? signal.reason : error);
              }
              request.destroy(error);
            },
            onBody: bytes => {
              try {
                signal?.throwIfAborted();
                this.host.requireGeneration(generation);
                const result = this.bufferedResponseHandler.process(
                  bytes, response, responseType, secrets, redactResponseBody,
                  githubJsonLimit ?? maxResponseBytes, githubJsonLimit !== undefined,
                );
                this.host.inFlight.delete(request);
                resolve({ status: response.statusCode ?? 502, ...result });
              } catch (error) {
                this.host.inFlight.delete(request);
                reject(error);
              }
            },
          });
        },
        canRetry: () => allowPreTlsRetries && !signal?.aborted,
      });
    });
  }
}
