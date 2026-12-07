// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import http from 'node:http';
import { PROVIDER_BRIDGE_RETRY_AFTER_SECONDS, ProviderBridgeRequestError } from './ProviderBridgeErrors';
import { ProviderBridgeRevokedError, ProviderCliBridgeTools, ProviderCliBridgeResponsePolicy, ProviderCliBridgeFailurePolicy } from './providerCliBridge';
import { configuredVaultBrokerProvider } from './VaultBrokerServiceProvider';
import { vaultHealthMonitor, VaultHealthMonitor } from './vaultHealth';
import type { ProviderCliBridgeOptions, ProviderCliBridgeLease, ProviderCliBridgeIdentity, ProviderCliOpaqueConfig } from './providerCliBridge';
import { providerBridgeActivity } from './ProviderBridgeActivity';
import { ProviderModelAvailability } from './ProviderModelAvailability';
import { ProviderLimitSignal } from './ProviderLimitSignal';
import type { ProviderLimitError } from './ProviderLimitSignal';

const console = globalThis.console;
const RETRY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'retry-after':    String(PROVIDER_BRIDGE_RETRY_AFTER_SECONDS),
  'retry-after-ms': String(PROVIDER_BRIDGE_RETRY_AFTER_SECONDS * 1000),
  'x-should-retry': 'true',
});
const UNAVAILABLE_MESSAGE = 'Sulla provider bridge is temporarily unavailable';
const MAX_PROVIDER_ERROR_BODY_BYTES = 8 * 1024;
const MAX_PROVIDER_REASON_CHARS = 240;
const MAX_SSE_EVENT_CHARS = 64 * 1024;
const MAX_CACHED_VAULT_REJECTIONS = 32;
const VAULT_REJECTION_REPLAY_TTL_MS = 30_000;
const VAULT_TERMINAL_REJECTION_MESSAGE = 'The Vault blocked this provider response because it could not inspect it safely; it will not be retried.';

/** Detects text-bearing SSE events without retaining their payload in logs. */
class ProviderResponseTextDetector {
  private readonly decoder = new TextDecoder();
  private pending = '';
  private detected = false;

  hasVisibleText(chunk: Uint8Array): boolean {
    if (this.detected) return false;
    this.pending += this.decoder.decode(chunk, { stream: true });
    if (this.pending.length > MAX_SSE_EVENT_CHARS) this.pending = this.pending.slice(-MAX_SSE_EVENT_CHARS);
    const events = this.pending.split(/\r?\n\r?\n/);
    this.pending = events.pop() ?? '';
    this.detected = events.some(event => this.containsText(event));
    return this.detected;
  }

  private containsText(event: string): boolean {
    const lines = event.split(/\r?\n/);
    const eventName = lines.find(line => line.startsWith('event:'))?.slice(6).trim();
    const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n');
    if (!data || data === '[DONE]') return false;
    let parsed: unknown;
    try { parsed = JSON.parse(data) as unknown } catch { return false }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const payload = parsed as Record<string, any>;
    const type = typeof payload.type === 'string' ? payload.type : eventName;
    if (type === 'response.output_text.delta') return typeof payload.delta === 'string' && !!payload.delta.trim();
    if (type === 'content_block_delta') {
      return payload.delta?.type === 'text_delta' && typeof payload.delta.text === 'string' && !!payload.delta.text.trim();
    }
    const content = payload.choices?.[0]?.delta?.content;
    return typeof content === 'string' && !!content.trim();
  }
}

/**
 * Create one process-scoped HTTP adapter. The returned environment contains
 * only a random bridge capability; the provider credential stays in vault
 * authority custody and is injected into the final upstream request there.
 */
export class ProviderCliBridgeService {
  // Bounds streamed response headers and delivery gaps at this bridge. This is
  // not an upstream-provider idle clock: Vault can buffer an incomplete frame
  // while it inspects it, and downstream drain waits are excluded from the gap.
  constructor(
    private readonly requireBroker = () => configuredVaultBrokerProvider.requireConfiguredCredentialBroker(),
    private readonly streamResponseDeadlineMs = 130_000,
  ) {}

  private retryAfterSeconds(header: string | null): number | undefined {
    const value = header?.trim();
    if (!value) return undefined;
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(Math.ceil(seconds), 24 * 60 * 60);
    const date = Date.parse(value);
    if (!Number.isFinite(date)) return undefined;
    return Math.min(Math.max(Math.ceil((date - Date.now()) / 1000), 0), 24 * 60 * 60);
  }

  /**
   * The bounded provider error body's `error.code`, `error.type`, `error.message`
   * (or top-level `message`) and, for a Codex usage cap, when it resets.
   */
  private providerError(chunks: readonly Buffer[], byteCount: number): (ProviderLimitError & { message?: string }) | undefined {
    if (byteCount === 0) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.concat([...chunks], byteCount).toString('utf8')) as unknown;
    } catch {
      return undefined;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const body = parsed as Record<string, unknown>;
    const providerError = body.error && typeof body.error === 'object' && !Array.isArray(body.error)
      ? body.error as Record<string, unknown>
      : undefined;
    const message = providerError ? providerError.message : body.message;
    const code = providerError?.code;
    const type = providerError?.type;
    const resetsInSeconds = providerError
      ? ProviderLimitSignal.resetsInSeconds(providerError.resets_in_seconds ?? null, providerError.resets_at ?? null, Date.now())
      : undefined;
    return {
      ...(typeof code === 'string' && code.trim() ? { code: code.trim() } : {}),
      ...(typeof type === 'string' && type.trim() ? { type: type.trim() } : {}),
      ...(typeof message === 'string' && message.trim() ? { message } : {}),
      ...(resetsInSeconds !== undefined ? { resetsInSeconds } : {}),
    };
  }

  /**
   * Log-safe diagnostics for a Codex 429/503: only the provider's error code
   * token (e.g. `rate_limit_exceeded`, `usage_limit_reached`) and reset time,
   * never its message text.
   */
  private limitNote(
    limit: ReturnType<typeof ProviderLimitSignal.fromProviderError>,
    diagnosticCode: ReturnType<typeof ProviderLimitSignal.diagnosticCode>,
  ): string {
    if (!limit) return '';
    return `${ diagnosticCode ? ` openai_code=${ diagnosticCode }` : '' }` +
      `${ limit.usageLimit ? ' failure=usage_limit' : '' }` +
      `${ limit.resetsInSeconds !== undefined ? ` resets_in=${ limit.resetsInSeconds }s` : '' }`;
  }

  private safeOpenAIReason(reason: string): string | undefined {
    const safe = reason
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
      .replace(/\bsk-(?:proj-)?[A-Za-z0-9_-]{8,}\b/gi, '[redacted]')
      .replace(/\borg-[A-Za-z0-9]{8,}\b/g, '[redacted]')
      .replace(/\b(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token)(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[redacted]')
      .replace(/\b[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\b/g, '[redacted]')
      .replace(/\s+/g, ' ')
      .trim();
    if (!safe) return undefined;
    return safe.length > MAX_PROVIDER_REASON_CHARS
      ? `${ safe.slice(0, MAX_PROVIDER_REASON_CHARS - 1) }…`
      : safe;
  }

  private promptFingerprint(body: unknown, key: Buffer): string | undefined {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
    const normalized = { ...(body as Record<string, unknown>) };
    delete normalized.stream;
    const serialized = JSON.stringify(normalized, (_key, value: unknown) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
      const record = value as Record<string, unknown>;
      return Object.fromEntries(Object.keys(record).sort().map(key => [key, record[key]]));
    });
    return serialized === undefined ? undefined : crypto.createHmac('sha256', key).update(serialized).digest('hex');
  }

  private isTrustedVaultRejectionEvent(record: string, callId: string): boolean {
    const lines = record.split(/\r?\n/);
    const idLine = lines.find(line => line.startsWith('id:'));
    const eventLine = lines.find(line => line.startsWith('event:'));
    if (idLine?.slice(3).trimStart() !== callId || eventLine?.slice(6).trim() !== 'error') return false;
    const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n');
    if (!data) return false;
    let parsed: unknown;
    try { parsed = JSON.parse(data) as unknown } catch { return false }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const payload = parsed as Record<string, unknown>;
    const error = payload.error && typeof payload.error === 'object' && !Array.isArray(payload.error)
      ? payload.error as Record<string, unknown>
      : undefined;
    return payload.type === 'error' && payload.retryable === false &&
      error?.type === 'invalid_request_error' && error.message === VAULT_TERMINAL_REJECTION_MESSAGE;
  }

  async create(options: ProviderCliBridgeOptions): Promise<ProviderCliBridgeLease> {
  const definition = ProviderCliBridgeTools.assertIdentity(options);
  if (options.signal?.aborted) throw new ProviderBridgeRevokedError();
  const advertisedHost = options.advertisedHost ? ProviderCliBridgeTools.assertAdvertisedHost(options.advertisedHost) : undefined;
  const listenHost = options.listenHost ?? (advertisedHost ? '0.0.0.0' : '127.0.0.1');
  if (!advertisedHost && ['0.0.0.0', '::'].includes(listenHost)) {
    throw new Error('Provider CLI bridge requires an advertised service hostname for a non-loopback listener');
  }
  const identity: Readonly<ProviderCliBridgeIdentity> = Object.freeze({
    context:   options.context,
    provider:  options.provider,
    accountId: options.accountId,
    authMode:  options.authMode,
  });
  const runId = options.runId?.trim() || options.turnTiming?.runId || crypto.randomUUID();

  // Keep only opaque fingerprints for a brief, bounded window. Claude Code
  // 2.1.329 may replay a terminal streamed error once as stream:false.
  const rejectedPromptReplays = new Map<string, number>();
  const replayFingerprintKey = crypto.randomBytes(32);
  const pruneRejectedPromptReplays = (now: number) => {
    for (const [fingerprint, expiresAt] of rejectedPromptReplays) {
      if (expiresAt <= now) rejectedPromptReplays.delete(fingerprint);
    }
  };
  const consumeRejectedPromptReplay = (fingerprint: string): boolean => {
    const now = Date.now();
    pruneRejectedPromptReplays(now);
    const expiresAt = rejectedPromptReplays.get(fingerprint);
    if (expiresAt === undefined) return false;
    rejectedPromptReplays.delete(fingerprint);
    return expiresAt > now;
  };
  const rememberRejectedPrompt = (fingerprint: string) => {
    const now = Date.now();
    pruneRejectedPromptReplays(now);
    rejectedPromptReplays.delete(fingerprint);
    while (rejectedPromptReplays.size >= MAX_CACHED_VAULT_REJECTIONS) {
      const oldest = rejectedPromptReplays.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      rejectedPromptReplays.delete(oldest);
    }
    rejectedPromptReplays.set(fingerprint, now + VAULT_REJECTION_REPLAY_TTL_MS);
  };

  const broker = options.broker ?? this.requireBroker();
  const capability = crypto.randomBytes(32).toString('base64url');
  const opaqueConfigRef = crypto.randomUUID();
  const scopedPrefix = `/${ crypto.randomBytes(24).toString('base64url') }`;
  const lifetime = new AbortController();
  const revoke = () => lifetime.abort();
  options.signal?.addEventListener('abort', revoke, { once: true });
  if (options.signal?.aborted) revoke();

  let beforeUpstreamCache: { expiresAt: number; promise: Promise<void> } | undefined;
  const runBeforeUpstream = (): Promise<void> => {
    if (!options.beforeUpstream) return Promise.resolve();
    const now = Date.now();
    if (beforeUpstreamCache && beforeUpstreamCache.expiresAt > now) return beforeUpstreamCache.promise;
    const promise = options.beforeUpstream(identity);
    beforeUpstreamCache = { expiresAt: now + 5_000, promise };
    promise.catch(() => { if (beforeUpstreamCache?.promise === promise) beforeUpstreamCache = undefined; });
    return promise;
  };

  const server = http.createServer(async(request, response) => {
    const startedAt = performance.now();
    let requestTimingContext: ReturnType<NonNullable<ProviderCliBridgeOptions['getTimingContext']>>;
    try { requestTimingContext = options.getTimingContext?.() } catch { requestTimingContext = undefined }
    const requestRunId = requestTimingContext?.runId?.trim() || runId;
    const requestTurnTiming = options.getTimingContext ? requestTimingContext?.turnTiming : options.turnTiming;
    // The CLI may supply an arbitrary correlation header before capability auth.
    // Generate a fresh trusted id instead; it is forwarded only after this bridge authenticates it.
    const callId = crypto.randomUUID();
    requestTurnTiming?.beginProviderRequest(callId);
    const textDetector = new ProviderResponseTextDetector();
    let bodyBytes = 0;
    let requestBodyReadMs = 0;
    let beforeUpstreamMs = 0;
    let timeToVaultMs = 0;
    let vaultHeadersMs = 0;
    let vaultRequestSentAt: number | undefined;
    let vaultHeadersReceived = false;
    let firstChunkMs = 0;
    let status = 500;
    let retryAfterSeconds: number | undefined;
    let openAIReason: string | undefined;
    let timingPath: string | undefined;
    let failureNote = '';
    let streamHeadersTimedOut = false;
    let deliveryDeadlineExceeded = false;
    // Internal phase for failure classification and the fixed-code timing diagnostic.
    let stage = 'request';
    response.socket?.setNoDelay(true);
    const requestAbort = new AbortController();
    const abort = () => {
      requestAbort.abort();
      request.destroy();
    };
    lifetime.signal.addEventListener('abort', abort, { once: true });
    request.once('aborted', abort);
    request.once('close', () => {
      if (!request.complete) abort();
    });
    response.once('close', () => {
      if (!response.writableEnded) abort();
    });
    const deny = (code: number, type: string, extra: { message?: string; reason: string; headers?: Record<string, string> }, failureType = type) => {
      status = code;
      const safeType = ProviderCliBridgeFailurePolicy.safeToken(failureType);
      const safeReason = ProviderCliBridgeFailurePolicy.safeToken(extra.reason);
      failureNote += ` failure=${ safeType ?? 'provider_bridge_denied' }${ safeReason ? ` reason=${ safeReason }` : '' } stage=${ stage }`;
      ProviderCliBridgeResponsePolicy.sendError(response, code, type, extra);
    };
    // Revoking destroys every in-flight request, including this one; detach it
    // first so the CLI receives the denial and its reason, not a socket reset.
    const revokeAfterReply = () => {
      lifetime.signal.removeEventListener('abort', abort);
      revoke();
    };
    try {
      if (lifetime.signal.aborted || !ProviderCliBridgeTools.safeEqual(ProviderCliBridgeTools.requestCapability(request), capability)) {
        deny(401, 'invalid_bridge_capability', { reason: lifetime.signal.aborted ? 'lifecycle_revoked' : 'capability_mismatch' });
        return;
      }
      const incoming = new URL(request.url ?? '/', 'http://provider-bridge.invalid');
      if (request.method !== 'POST' || incoming.hash || !incoming.pathname.startsWith(scopedPrefix)) {
        deny(404, 'unsupported_provider_route', { reason: request.method !== 'POST' ? 'method_not_post' : 'scope_prefix_mismatch' });
        return;
      }
      const incomingPath = incoming.pathname.slice(scopedPrefix.length);
      const isDefinedRoute = Object.prototype.hasOwnProperty.call(definition.routes, incomingPath);
      const upstreamPath = isDefinedRoute ? definition.routes[incomingPath] : undefined;
      const upstreamSearch = definition.cli === 'claude-code' && incoming.search === '?beta=true'
        ? incoming.search
        : '';
      if (!upstreamPath || (incoming.search && !upstreamSearch)) {
        deny(404, 'unsupported_provider_route', { reason: upstreamPath ? 'query_not_allowed' : 'route_not_allowed' });
        return;
      }
      // This value is safe to log only after it has matched the fixed route table.
      timingPath = incomingPath;
      stage = 'request_body';
      const bodyStartedAt = performance.now();
      const bodyResult = await ProviderCliBridgeTools.readJsonBody(request, requestAbort.signal);
      requestBodyReadMs = performance.now() - bodyStartedAt;
      bodyBytes = bodyResult.bytes;

      const streamingRequest = bodyResult.body !== null && typeof bodyResult.body === 'object' &&
        (bodyResult.body as { stream?: unknown }).stream === true;
      const requestPromptFingerprint = definition.cli === 'claude-code'
        ? this.promptFingerprint(bodyResult.body, replayFingerprintKey)
        : undefined;
      if (definition.cli === 'claude-code' && !streamingRequest && requestPromptFingerprint &&
          consumeRejectedPromptReplay(requestPromptFingerprint)) {
        deny(502, 'invalid_request_error', { reason: 'response_uninspectable' });
        return;
      }

      const context = identity.context;
      const headers = ProviderCliBridgeTools.requestHeaders(request.headers);
      const workspaceId = options.workspaceId?.trim();
      if (definition.cli === 'claude-code' && definition.authMode === 'api-key' && workspaceId) {
        headers['anthropic-workspace-id'] = workspaceId;
      }
      if (definition.integration === 'codex') {
        headers.originator = 'codex_cli_rs';
        headers['session-id'] = context.thread_id!;
        headers['thread-id'] = context.thread_id!;
      }
      stage = 'credential_upkeep';
      const upkeepStartedAt = performance.now();
      try {
        await runBeforeUpstream();
      } catch (error) {
        // Upkeep is a best-effort early refresh; the stored credential is
        // usually still valid. Failing the request here surfaced as a
        // terminal "request denied" and killed healthy workers. A credential
        // that really expired gets the provider's own 401 instead.
        failureNote += ' upkeep=credential_upkeep_failed';
        console.warn(`[ProviderCliBridge] credential upkeep failed reason=credential_upkeep_failed error=${ ProviderCliBridgeFailurePolicy.safeToken((error as { name?: unknown })?.name) ?? 'Error' }; forwarding with the stored credential`);
      }
      beforeUpstreamMs = performance.now() - upkeepStartedAt;
      stage = 'upstream_headers';
      const vaultRequest = broker.requestFor(context, {
        operation:    'provider.cli',
        ref:          { integrationId: definition.integration, accountId: options.accountId },
        url:          `${ definition.origin }${ upstreamPath }${ upstreamSearch }`,
        method:       'POST',
        headers,
        body:         bodyResult.body,
        injections:   [...definition.injections],
        responseType: 'stream',
      });
      const providerStreamPromise = broker.executeProviderStream(vaultRequest, requestAbort.signal, callId, () => {
        const sentAt = performance.now();
        vaultRequestSentAt = sentAt;
        timeToVaultMs = sentAt - startedAt;
      });
      let upstream: Response;
      if (streamingRequest) {
        upstream = await new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => {
            streamHeadersTimedOut = true;
            requestAbort.abort();
            reject(new Error('Provider stream headers remained silent'));
          }, this.streamResponseDeadlineMs);
          timer.unref?.();
          providerStreamPromise.then(value => {
            clearTimeout(timer);
            resolve(value);
          }, error => {
            clearTimeout(timer);
            reject(error);
          });
        });
      } else {
        // Non-streaming JSON may intentionally have delayed headers while Vault inspects its whole body.
        upstream = await providerStreamPromise;
      }
      if (vaultRequestSentAt !== undefined) {
        vaultHeadersMs = performance.now() - vaultRequestSentAt;
        vaultHeadersReceived = true;
      }
      providerBridgeActivity.mark(identity.context.pod_id);
      status = upstream.status;
      const captureProviderDiagnostic = (definition.cli === 'codex' || definition.cli === 'claude-code') && (status === 429 || status === 503);
      const captureProviderReason = definition.cli === 'codex' && (status === 429 || status === 503);
      // A Codex 400/404 carries the provider's verdict on the request itself
      // (e.g. a model outside the ChatGPT account's catalog). The body still
      // reaches the CLI unchanged; the bridge only reads a bounded copy of it.
      const captureProviderRejection = definition.cli === 'codex' && (status === 400 || status === 404);
      if (captureProviderDiagnostic) {
        retryAfterSeconds = this.retryAfterSeconds(upstream.headers.get('retry-after'));
      }
      if (captureProviderReason) {
        providerBridgeActivity.publishRetryStatus(identity.context.pod_id, {
          status: status as 429 | 503,
          ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
        });
      }
      if (upstream.status === 423) vaultHealthMonitor.record('locked'); else vaultHealthMonitor.recordSuccess();
      if (upstream.status >= 400) {
        console.warn(`[ProviderCliBridge] upstream ${ definition.integration } ${ upstreamPath } returned ${ upstream.status }`);
      }
      const trackVaultRejectionReplay = definition.cli === 'claude-code' && streamingRequest &&
        requestPromptFingerprint !== undefined && upstream.status === 200 &&
        upstream.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() === 'text/event-stream';
      const sseDecoder = trackVaultRejectionReplay ? new TextDecoder() : undefined;
      let pendingSseRecord = '';
      let sawVaultRejection = false;
      response.writeHead(upstream.status, ProviderCliBridgeTools.responseHeaders(upstream.headers));
      response.flushHeaders();
      stage = 'upstream_stream';
      if (upstream.body) {
        // Forward each chunk the moment it arrives (no pipeline buffering). A
        // client that disconnects mid-stream must not leave us waiting on a
        // drain that never comes, so back-pressure also settles on close.
        const reader = upstream.body.getReader();
        const providerErrorChunks: Buffer[] = [];
        let providerErrorBytes = 0;
        let bodyDeliveryDeadlineTimer: ReturnType<typeof setTimeout> | undefined;
        const clearBodyDeliveryDeadline = () => {
          if (bodyDeliveryDeadlineTimer) clearTimeout(bodyDeliveryDeadlineTimer);
          bodyDeliveryDeadlineTimer = undefined;
        };
        const armBodyDeliveryDeadline = () => {
          clearBodyDeliveryDeadline();
          bodyDeliveryDeadlineTimer = setTimeout(() => {
            if (deliveryDeadlineExceeded) return;
            deliveryDeadlineExceeded = true;
            status = 503;
            failureNote += ' failure=provider_bridge_unavailable reason=delivery_deadline stage=upstream_stream';
            console.warn(`[ProviderCliBridge] callId=${ callId } delivery_gap_timeout=${ Math.ceil(this.streamResponseDeadlineMs / 1000) }s, no Vault body bytes`);
            requestAbort.abort();
            response.destroy();
            void reader.cancel().catch(() => {});
          }, this.streamResponseDeadlineMs);
          bodyDeliveryDeadlineTimer.unref?.();
        };
        try {
          armBodyDeliveryDeadline();
          for (;;) {
            const result = await reader.read();
            if (deliveryDeadlineExceeded) break;
            const { done, value } = result;
            if (done || response.destroyed) { clearBodyDeliveryDeadline(); break; }
            if (value.byteLength > 0) clearBodyDeliveryDeadline();
            else continue;
            if (sseDecoder && !sawVaultRejection) {
              pendingSseRecord += sseDecoder.decode(value, { stream: true });
              if (pendingSseRecord.length > MAX_SSE_EVENT_CHARS) pendingSseRecord = pendingSseRecord.slice(-MAX_SSE_EVENT_CHARS);
              const records = pendingSseRecord.split(/\r?\n\r?\n/);
              pendingSseRecord = records.pop() ?? '';
              sawVaultRejection = records.some(record => this.isTrustedVaultRejectionEvent(record, callId));
            }
            providerBridgeActivity.mark(identity.context.pod_id);
            // Model output (reasoning included) keeps the run's stall clock alive; error bodies do not.
            if (status < 400) providerBridgeActivity.markModelOutput(identity.context.pod_id);
            if ((captureProviderDiagnostic || captureProviderRejection) && providerErrorBytes < MAX_PROVIDER_ERROR_BODY_BYTES) {
              const availableBytes = MAX_PROVIDER_ERROR_BODY_BYTES - providerErrorBytes;
              const captured = Buffer.from(value.subarray(0, availableBytes));
              providerErrorChunks.push(captured);
              providerErrorBytes += captured.byteLength;
            }
            if (!firstChunkMs) firstChunkMs = performance.now() - startedAt;
            if (value.byteLength > 0) {
              requestTurnTiming?.markFirstByte(callId);
              if (textDetector.hasVisibleText(value)) requestTurnTiming?.markFirstText(callId);
            }
            if (!response.write(value)) {
              await new Promise<void>(resolve => {
                const settle = () => { response.off('drain', settle); response.off('close', settle); resolve() };
                response.once('drain', settle);
                response.once('close', settle);
              });
            }
            armBodyDeliveryDeadline();
          }
        } finally {
          clearBodyDeliveryDeadline();
          if (response.destroyed) await reader.cancel().catch(() => {});
        }
        if (deliveryDeadlineExceeded) return;
        const providerError = captureProviderDiagnostic || captureProviderRejection
          ? this.providerError(providerErrorChunks, providerErrorBytes)
          : undefined;
        if (captureProviderRejection) {
          const unavailable = providerError && ProviderModelAvailability.fromProviderError(providerError.code, providerError.message);
          if (unavailable) {
            failureNote += ` failure=${ ProviderModelAvailability.CATALOG_CODE }`;
            console.warn(`[ProviderCliBridge] upstream ${ definition.integration } refused the model: ${ ProviderModelAvailability.CATALOG_CODE }` +
              ` model=${ unavailable.model ?? 'unknown' } status=${ status } (the connected ChatGPT account cannot use this model)`);
          }
        }
        if (captureProviderDiagnostic) {
          const limit = ProviderLimitSignal.fromProviderError(providerError);
          const diagnosticCode = ProviderLimitSignal.diagnosticCode(providerError);
          // Publish one complete evidence value per provider response. For a
          // bodyless response this is status + bounded retry-after; when a
          // body exists, only allowlisted code/reset fields are added. Avoid
          // an early partial diagnostic update that could replace the richer
          // evidence before the CLI consumes the response.
          providerBridgeActivity.publishRetryDiagnosticEvidence(identity.context.pod_id, {
            status: status as 429 | 503,
            ...(diagnosticCode !== undefined ? { diagnosticCode } : {}),
            ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
            ...(limit?.resetsInSeconds !== undefined ? { resetAfterSeconds: limit.resetsInSeconds } : {}),
          }, requestRunId);
          if (captureProviderReason) {
            const limitNote = this.limitNote(limit, diagnosticCode);
            failureNote += limitNote;
            console.warn(`[ProviderCliBridge] upstream ${ definition.integration } ${ upstreamPath } returned ${ status }` +
              `${ limitNote || ' openai_code=unknown' }${ retryAfterSeconds !== undefined ? ` retry_after=${ retryAfterSeconds }s` : '' }` +
              `${ limit?.usageLimit ? ' (the connected ChatGPT account hit its plan usage limit)' : '' }`);
            openAIReason = providerError?.message ? this.safeOpenAIReason(providerError.message) : undefined;
            // Preserve Codex's existing user-facing retry enrichment; safe
            // diagnostic evidence above remains a separate run-scoped channel.
            if (openAIReason || diagnosticCode || limit?.resetsInSeconds !== undefined) providerBridgeActivity.publishRetryStatus(identity.context.pod_id, {
              status: status as 429 | 503,
              ...(openAIReason ? { reason: openAIReason } : {}),
              ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
              ...(diagnosticCode !== undefined ? { diagnosticCode } : {}),
              ...(limit?.resetsInSeconds !== undefined ? { resetAfterSeconds: limit.resetsInSeconds } : {}),
            });
          }
        }
      } else if (captureProviderDiagnostic) {
        // A bodyless 429/503 still has useful, run-correlated status evidence.
        providerBridgeActivity.publishRetryDiagnosticEvidence(identity.context.pod_id, {
          status: status as 429 | 503,
          ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
        }, requestRunId);
      }
      if (sawVaultRejection && requestPromptFingerprint) rememberRejectedPrompt(requestPromptFingerprint);
      response.end();
    } catch (error) {
      if (deliveryDeadlineExceeded) return;
      if (streamHeadersTimedOut) {
        console.warn(`[ProviderCliBridge] callId=${ callId } headers_silent=${ Math.ceil(this.streamResponseDeadlineMs / 1000) }s, no payload`);
        deny(503, 'provider_bridge_unavailable', {
          message: UNAVAILABLE_MESSAGE,
          reason: 'stream_silent',
          headers: { ...RETRY_HEADERS },
        });
        return;
      }
      if (requestAbort.signal.aborted) {
        // The CLI hung up or the job's lifecycle ended: a cancellation, not a bridge failure.
        const reason = lifetime.signal.aborted ? 'lifecycle_revoked' : 'client_disconnected';
        if (!response.headersSent && !response.destroyed) deny(403, 'provider_bridge_revoked', { reason }, 'provider_bridge_cancelled');
        else {
          status = 499;
          const safeReason = ProviderCliBridgeFailurePolicy.safeToken(reason);
          const safeStage = ProviderCliBridgeFailurePolicy.safeToken(stage);
          failureNote += ` failure=provider_bridge_cancelled${ safeReason ? ` reason=${ safeReason }` : '' } stage=${ safeStage ?? 'bridge' }`;
          // The streamed reply can never finish; end the connection so the CLI
          // sees the cut instead of waiting on an open socket. request.destroy()
          // alone leaves the socket up once the request body was fully read.
          response.destroy();
        }
        console.warn(`[ProviderCliBridge] request cancelled reason=${ reason } stage=${ stage }`);
        return;
      }
      if (error instanceof ProviderBridgeRequestError) {
        deny(error.status, 'invalid_provider_request', { reason: error.reason });
        return;
      }
      const failure = ProviderCliBridgeFailurePolicy.classifyProviderBridgeFailure(error, stage);
      const brokerStatus = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : undefined;
      const vaultKind = VaultHealthMonitor.failureKind(brokerStatus, failure.errorCode === 'vault_locked' ? 'vault_locked' : failure.reason);
      if (vaultKind) vaultHealthMonitor.record(vaultKind);
      const safeType = ProviderCliBridgeFailurePolicy.safeToken(failure.type);
      const safeCode = ProviderCliBridgeFailurePolicy.safeToken(failure.errorCode);
      const safeReason = ProviderCliBridgeFailurePolicy.safeToken(failure.reason);
      const safeStage = ProviderCliBridgeFailurePolicy.safeToken(stage);
      failureNote += ` failure=${ safeType ?? 'provider_bridge_failed' }${ safeCode ? `:${ safeCode }` : '' }${ safeReason ? ` reason=${ safeReason }` : '' } stage=${ safeStage ?? 'bridge' }`;
      console.error(`[ProviderCliBridge] request failed: ${ failure.errorName }${ failure.errorCode ? ` (${ failure.errorCode })` : '' }` +
        `${ failure.reason ? ` reason=${ failure.reason }` : '' } -> ${ failure.status } ${ failure.type }`);
      if (!response.headersSent) {
        status = failure.status;
        ProviderCliBridgeResponsePolicy.sendError(response, status, failure.type, failure.transient
          ? { message: UNAVAILABLE_MESSAGE, reason: failure.reason, headers: { ...RETRY_HEADERS } }
          : { reason: failure.reason });
      } else if (!response.writableEnded && !response.destroyed) {
        // A streamed reply failed after its headers: it can never finish. Cut it
        // so the CLI sees a premature close; destroying the fully read request
        // below does not reliably close the outgoing response's socket.
        response.destroy();
      }
      // Destroying the request also destroys its socket: let a written error reply flush first.
      if (response.writableEnded && !response.writableFinished) response.once('finish', abort);
      else abort();
    } finally {
      lifetime.signal.removeEventListener('abort', abort);
      if (vaultRequestSentAt !== undefined && !vaultHeadersReceived) vaultHeadersMs = performance.now() - vaultRequestSentAt;
      requestTurnTiming?.endProviderRequest(callId, status, bodyBytes);
      const ms = (value: number) => value.toFixed(1);
      options.logTiming?.(`[BridgeTiming] runId=${ requestRunId } callId=${ callId } provider=${ definition.cli }${ timingPath ? ` path=${ timingPath }` : '' } requestBodyReadMs=${ ms(requestBodyReadMs) } timeToVaultMs=${ ms(timeToVaultMs) } beforeUpstreamMs=${ ms(beforeUpstreamMs) } vaultHeadersMs=${ ms(vaultHeadersMs) } firstChunkMs=${ ms(firstChunkMs) } callerWallMs=${ ms(performance.now() - startedAt) } status=${ status } bodyBytes=${ bodyBytes }${ retryAfterSeconds !== undefined ? ` retry_after=${ retryAfterSeconds }s` : '' }${ failureNote }`);
    }
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, listenHost, resolve);
    });
  } catch (error) {
    server.close();
    throw error;
  }
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Provider CLI bridge did not bind a TCP port');
  }
  const visibleHost = advertisedHost ?? listenHost;
  const visibleOrigin = options.advertisedOrigin?.(address.port) ?? `http://${ visibleHost }:${ address.port }`;
  const endpointBase = `${ visibleOrigin }${ scopedPrefix }`;
  // Codex's Responses provider appends `/responses`; Anthropic's SDK appends
  // `/v1/messages` to its base URL.
  const baseUrl = definition.cli === 'codex' ? `${ endpointBase }/v1` : endpointBase;
  const environment: Readonly<Record<string, string>> = definition.cli === 'codex'
    ? { SULLA_PROVIDER_BRIDGE_TOKEN: capability }
    : definition.authMode === 'oauth'
      ? { CLAUDE_CODE_OAUTH_TOKEN: capability, ANTHROPIC_BASE_URL: baseUrl }
      : { ANTHROPIC_API_KEY: capability, ANTHROPIC_BASE_URL: baseUrl };
  const config: ProviderCliOpaqueConfig = Object.freeze({
    opaqueConfigRef,
    baseUrl,
    environment: Object.freeze(environment),
    ...(definition.cli === 'codex'
      ? {
        codexConfigOverrides: Object.freeze([
          'model_provider="sulla"',
          'model_providers.sulla.name="Sulla Vault Broker"',
          `model_providers.sulla.base_url=${ JSON.stringify(baseUrl) }`,
          'model_providers.sulla.env_key="SULLA_PROVIDER_BRIDGE_TOKEN"',
          'model_providers.sulla.wire_api="responses"',
          'model_providers.sulla.requires_openai_auth=false',
        ]),
      }
      : {}),
  });

  let closed = false;
  return {
    config,
    signal: lifetime.signal,
    runId,
    podId:  identity.context.pod_id,
    revoke,
    async close() {
      if (closed) return;
      closed = true;
      revoke();
      options.signal?.removeEventListener('abort', revoke);
      await new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
}
