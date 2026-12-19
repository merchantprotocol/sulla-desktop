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
  UPSTREAM_FIRST_ATTEMPT_FAMILY_TIMEOUT_MS, UPSTREAM_MAX_ATTEMPTS,
  UPSTREAM_RETRY_ATTEMPT_FAMILY_TIMEOUT_MS, UPSTREAM_RETRY_DELAYS_MS,
  upstreamFailurePhase, upstreamFailureReason,
} from '../upstreamEgress.js';
import type { LocalAuthorityHost } from './LocalAuthorityHost.js';
import { MAX_REQUEST_BYTES } from './LocalAuthorityLimits.js';
import { LocalVaultError } from './LocalVaultError.js';
import { BrokerHttpBody } from './BrokerHttpBody.js';
import { BufferedBrokerResponseReader } from './BufferedBrokerResponseReader.js';
import { BufferedBrokerResponseDecoder } from './BufferedBrokerResponseDecoder.js';
import { UpstreamConnectDeadline } from './UpstreamConnectDeadline.js';
import { ValidatedUpstreamResolver } from './ValidatedUpstreamResolver.js';
import { UpstreamPinnedAddressResolver } from './UpstreamPinnedAddressResolver.js';
import { UpstreamTargetValidator } from './UpstreamTargetValidator.js';
import { NodeHttpsUpstreamRequestFactory, type UpstreamHttpRequestFactory } from './UpstreamHttpRequestFactory.js';
import type { CallTimeline } from '../observability/CallTimeline.js';

export type { UpstreamHttpRequestFactory } from './UpstreamHttpRequestFactory.js';

/**
 * Pinned, SSRF-checked HTTPS to broker upstreams: cached initial DNS validation, fresh DNS on
 * connect-phase retries over a fresh socket, and the buffered request/response path.
 * Moved verbatim from LocalVaultAuthority (E9); in-flight requests and generation live on the host.
 */
export class UpstreamHttpClient {
  private readonly pinnedAddressResolver: UpstreamPinnedAddressResolver;
  private readonly targetValidator: UpstreamTargetValidator;

  constructor(
    private readonly host: LocalAuthorityHost,
    upstreamResolver = new ValidatedUpstreamResolver(),
    /** Only explicit code compositions may add a private CA; production defaults to system trust. */
    private readonly trustAnchor?: string | Buffer,
    private readonly requestFactory: UpstreamHttpRequestFactory = new NodeHttpsUpstreamRequestFactory(),
    private readonly bufferedResponseDecoder = new BufferedBrokerResponseDecoder(),
    private readonly bufferedResponseReader = new BufferedBrokerResponseReader(),
    private readonly connectDeadline = new UpstreamConnectDeadline(),
  ) {
    this.pinnedAddressResolver = new UpstreamPinnedAddressResolver(upstreamResolver);
    this.targetValidator = new UpstreamTargetValidator(this.pinnedAddressResolver);
  }

  async validateTarget(
    raw: string,
    timeline?: CallTimeline,
    signal?: AbortSignal,
  ): Promise<URL & { pinnedAddress: string; pinnedFamily: 4 | 6; pinnedAddresses: PinnedAddress[] }> {
    return this.targetValidator.validate(raw, timeline, signal);
  }

  /** Resolve validated public pins, optionally bypassing the cache for connect retries. */
  protected async resolvePinnedAddresses(
    hostname: string, options: { fresh?: boolean } = {}, attempt = 1, timeline?: CallTimeline, signal?: AbortSignal,
  ): Promise<PinnedAddress[]> {
    return this.pinnedAddressResolver.resolvePinnedAddresses(hostname, options, attempt, timeline, signal);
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
      payload?:   Buffer;
      payloadStream?: Readable;
      maxPayloadBytes?: number;
      onPayloadBytes?: (bytes: number) => void;
      generation: number;
      failureMessage: string;
      timeline?: CallTimeline;
      signal?: AbortSignal;
      beforeAttempt?: () => void;
    },
    hooks: {
      onRequest(request: ClientRequest): void;
      onResponse(request: ClientRequest, response: IncomingMessage): void;
      onError(request: ClientRequest | undefined, error: LocalVaultError): void;
      canRetry?(): boolean;
    },
  ): void {
    const maxAttempts = UPSTREAM_MAX_ATTEMPTS;
    const start = (addresses: PinnedAddress[], attempt: number, previousRequest?: ClientRequest) => {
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
      try {
        options.beforeAttempt?.();
        this.host.requireGeneration(options.generation);
      } catch (error) {
        hooks.onError(previousRequest, error instanceof LocalVaultError
          ? error
          : new LocalVaultError('upstream_failed', 502, options.failureMessage, 'upstream_failed'));
        return;
      }
      // Family-autoselection fields are honoured by net.connect but missing from http's option types.
      const requestOptions: https.RequestOptions & { autoSelectFamily?: boolean; autoSelectFamilyAttemptTimeout?: number } = {
        protocol: 'https:',
        hostname: target.hostname,
        servername: target.hostname,
        port: target.port ? Number(target.port) : 443,
        path: `${ target.pathname }${ target.search }`,
        method: options.method,
        headers: options.headers,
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
        }, this.connectDeadline.milliseconds);
        connectTimer.unref?.();
        socket.once('secureConnect', () => { connected = true; recordConnectTime(); clearConnectTimer() });
        socket.once('close', clearConnectTimer);
      });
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
          start(retryAddresses, attempt + 1, request);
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
        const maxPayloadBytes = options.maxPayloadBytes ?? MAX_REQUEST_BYTES;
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
    generation: number,
    maxRequestBytes = MAX_REQUEST_BYTES,
    timeline?: CallTimeline,
    signal?: AbortSignal,
    allowPreTlsRetries = true,
    beforeAttempt?: () => void,
    maxResponseBytes?: number,
  ): Promise<BrokerExecuteResponse> {
    const method = methodInput.toUpperCase();
    if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      throw new LocalVaultError('method_denied', 403, 'HTTP method is not allowed');
    }
    const blockedRequestHeaders = new Set(['host', 'content-length', 'connection', 'transfer-encoding', 'cookie']);
    const headers = Object.fromEntries(Object.entries(headersInput).filter(([name]) => !blockedRequestHeaders.has(name.toLowerCase())));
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
        payload,
        generation,
        failureMessage: 'Broker upstream request failed',
        timeline,
        signal,
        beforeAttempt,
      }, {
        onRequest: () => undefined,
        onError: (_request, error) => reject(error),
        onResponse: (request, response) => {
          if (generation !== this.host.generation) {
            response.destroy(new LocalVaultError('vault_locked', 423, 'Vault locked during request'));
            return;
          }
          this.bufferedResponseReader.read(response, {
            maxResponseBytes,
            onError: error => {
              this.host.inFlight.delete(request);
              reject(signal?.aborted ? signal.reason : error);
              request.destroy(error);
            },
            onBody: bytes => {
              try {
                signal?.throwIfAborted();
                this.host.requireGeneration(generation);
                const result = this.bufferedResponseDecoder.process(bytes, response, responseType);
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
