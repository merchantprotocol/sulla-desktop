// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  configuredVaultBrokerProvider,
  VaultBrokerError,
  type BrokerExecuteRequest,
} from '../../../vault-broker';
import { getOAuthService } from '../../services/OAuthService';
import type { ToolExecutionContext } from '../../tools/executionContext';
import {
  BirchAuthError,
  BirchError,
  BirchErrorSanitizer,
  BirchUpstreamError,
  BirchValidationError,
} from './BirchErrorSanitizer';
import { BirchRetryPolicy } from './BirchRetryPolicy';
import { BirchSessionStore } from './BirchSessionStore';
import { BirchSseParser } from './BirchSseParser';

export interface BirchBrokerPort {
  requestFor(
    ctx: ToolExecutionContext,
    request: Omit<BrokerExecuteRequest, 'claims'>,
  ): BrokerExecuteRequest;
  executeStream(request: BrokerExecuteRequest, signal?: AbortSignal): Promise<Response>;
}

export interface BirchOAuthRefreshPort {
  ensureVaultTokenFresh(integrationId: string, accountId: string): Promise<void>;
  forceVaultRefresh(integrationId: string, accountId: string): Promise<boolean>;
}

export interface BirchAuthTransportOptions {
  timeoutMs?: number;
  sseParser?: BirchSseParser;
  retryPolicy?: BirchRetryPolicy;
  now?: () => number;
}

export interface BirchTransportRequest {
  accountId: string;
  ctx: ToolExecutionContext;
  method: 'GET' | 'POST' | 'DELETE';
  headers?: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal;
  /** Optional explicit URL; strictly validated to equal https://mcp.bir.ch/mcp. */
  url?: string;
  /** Optional per-request timeout in milliseconds overriding the transport default. */
  timeoutMs?: number;
  /** Opt-in flag enabling bounded 429/502/503/504 retries via BirchRetryPolicy. */
  retryable?: boolean;
}

/**
 * Vault-Broker-authenticated Streamable HTTP transport for Birch MCP (`https://mcp.bir.ch/mcp`).
 * Injects the Vault `access_token` as `Authorization: Bearer`, performs proactive token freshness
 * checks plus a single concurrency-serialized 401 refresh retry, normalizes stateless GET 404 -> 405,
 * enforces a shared per-request deadline across retries, performs bounded transient 429/502/503/504
 * retries ONLY when `retryable: true`, and never blindly retries mutating POST failures.
 */
export class BirchAuthTransport {
  static readonly INTEGRATION_ID = 'birch';
  static readonly OPERATION_NAME = 'birch.mcp';
  static readonly BIRCH_MCP_URL = 'https://mcp.bir.ch/mcp';
  static readonly BIRCH_MCP_HOST = 'mcp.bir.ch';
  static readonly DEFAULT_TIMEOUT_MS = 120_000;

  private readonly timeoutMs: number;
  private readonly sseParser: BirchSseParser;
  private readonly retryPolicy: BirchRetryPolicy;
  private readonly now: () => number;

  constructor(
    private readonly brokerPort?: BirchBrokerPort,
    private readonly oauthRefreshPort?: BirchOAuthRefreshPort,
    private readonly sessionStore: BirchSessionStore = new BirchSessionStore(),
    private readonly sanitizer: BirchErrorSanitizer = new BirchErrorSanitizer(),
    options: BirchAuthTransportOptions = {},
  ) {
    this.timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : BirchAuthTransport.DEFAULT_TIMEOUT_MS;
    this.sseParser = options.sseParser ?? new BirchSseParser(this.sanitizer);
    this.now = options.now ?? (() => Date.now());
    this.retryPolicy = options.retryPolicy ?? new BirchRetryPolicy({ now: this.now });
  }

  getTimeoutMs(): number {
    return this.timeoutMs;
  }

  async send(input: BirchTransportRequest): Promise<Response> {
    const accountId = input.accountId?.trim();
    if (!accountId) {
      throw new BirchValidationError('invalid_account_id', 'Birch account_id is required.');
    }

    const targetUrl = this.assertPinnedUrl(input.url ?? BirchAuthTransport.BIRCH_MCP_URL);
    this.assertCredentialScope(input.ctx, accountId);

    const effectiveTimeoutMs =
      typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
        ? Math.floor(input.timeoutMs)
        : this.timeoutMs;
    const deadlineAt = this.now() + effectiveTimeoutMs;

    if (input.signal?.aborted) {
      throw this.createCallerAbortError(input.signal, accountId, 'Birch MCP request was aborted.');
    }

    // 1. Proactive OAuth token freshness check before dispatch (within shared deadline).
    await this.ensureTokenFresh(accountId);

    if (input.signal?.aborted) {
      throw this.createCallerAbortError(input.signal, accountId, 'Birch MCP request was aborted.');
    }

    const method = input.method.toUpperCase() as BirchTransportRequest['method'];
    const headers = this.buildHeaders(method, input.headers, input.body !== undefined);

    // 2. Unified send-scoped loop bounding auth refreshes (max 1) and transient retries (policy-bounded).
    let hasRefreshedAuth = false;
    let transientRetryCount = 0;

    while (true) {
      if (input.signal?.aborted) {
        throw this.createCallerAbortError(input.signal, accountId, 'Birch MCP request was aborted.');
      }

      const remainingMs = deadlineAt - this.now();
      if (remainingMs <= 0) {
        throw new BirchUpstreamError(
          'request_timeout',
          `Birch MCP request timed out after ${ effectiveTimeoutMs }ms.`,
          { status: 504, details: { account_id: accountId } },
        );
      }

      const epochBeforeCall = this.sessionStore.getRefreshEpoch(accountId);
      const response = await this.dispatchOnce(
        accountId,
        input.ctx,
        targetUrl,
        method,
        headers,
        input.body,
        input.signal,
        remainingMs,
        effectiveTimeoutMs,
      );

      // 3. Reactive single 401 refresh retry (strictly max 1 per send()).
      if (response.status === 401) {
        await this.sseParser.cancelBody(response);

        if (hasRefreshedAuth) {
          throw new BirchAuthError(
            'reconnect_required',
            `Birch rejected credentials for account "${ accountId }" after token refresh. Reconnect Birch in Integrations -> Paid Ads -> Birch.`,
            {
              status:            401,
              reconnectRequired: true,
              details:           { account_id: accountId },
            },
          );
        }

        hasRefreshedAuth = true;
        const refreshed = await this.runSerializedRefresh(accountId, epochBeforeCall);
        if (!refreshed) {
          throw new BirchAuthError(
            'reconnect_required',
            `Birch authentication expired for account "${ accountId }" and token refresh failed. Reconnect Birch in Integrations -> Paid Ads -> Birch.`,
            {
              status:            401,
              reconnectRequired: true,
              details:           { account_id: accountId },
            },
          );
        }

        continue;
      }

      // 4. Normalize stateless GET 404 -> synthetic 405 Method Not Allowed (cancelling 404 body first).
      if (method === 'GET' && response.status === 404) {
        await this.sseParser.cancelBody(response);
        return new Response(null, {
          status:     405,
          statusText: 'Method Not Allowed',
        });
      }

      // 5. Return 2xx, 405, and POST 404/410 (for BirchMcpClient single expired-session recovery).
      if (
        (response.status >= 200 && response.status < 300) ||
        response.status === 405 ||
        (method === 'POST' && (response.status === 404 || response.status === 410))
      ) {
        return response;
      }

      // 6. Evaluate bounded transient retry BEFORE touching the response body so non-retried
      // errors preserve the full sanitized upstream response snippet.
      const decision = this.retryPolicy.decide({
        retryable:        input.retryable === true,
        status:           response.status,
        attempt:          transientRetryCount,
        retryAfterHeader: response.headers.get('retry-after'),
        remainingMs:      deadlineAt - this.now(),
      });

      if (decision.shouldRetry) {
        await this.sseParser.cancelBody(response);
        transientRetryCount += 1;
        try {
          await this.retryPolicy.wait(decision.delayMs, input.signal);
        } catch {
          if (input.signal?.aborted) {
            throw this.createCallerAbortError(
              input.signal,
              accountId,
              'Birch MCP request was aborted during retry backoff.',
            );
          }
          throw new BirchUpstreamError(
            'request_aborted',
            'Birch MCP request was aborted during retry backoff.',
            { status: 499, details: { account_id: accountId } },
          );
        }
        continue;
      }

      // 7. Surface sanitized upstream errors (never blindly retrying mutating POSTs on 429/5xx).
      throw await this.buildUpstreamHttpError(response, accountId);
    }
  }

  private assertPinnedUrl(rawUrl: string): string {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new BirchValidationError('invalid_endpoint', 'Birch MCP endpoint URL is invalid.');
    }

    if (
      parsed.protocol !== 'https:' ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.hostname !== BirchAuthTransport.BIRCH_MCP_HOST ||
      parsed.port !== '' ||
      parsed.pathname !== '/mcp' ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      throw new BirchValidationError(
        'invalid_endpoint',
        `Birch MCP requests are strictly pinned to ${ BirchAuthTransport.BIRCH_MCP_URL }.`,
      );
    }

    return BirchAuthTransport.BIRCH_MCP_URL;
  }

  private assertCredentialScope(ctx: ToolExecutionContext, accountId: string): void {
    if (!ctx) {
      throw new BirchAuthError(
        'missing_execution_context',
        'Birch MCP transport requires a verified ToolExecutionContext.',
        { status: 401 },
      );
    }

    if (ctx.credential_scope) {
      if (
        ctx.credential_scope.integration_id !== BirchAuthTransport.INTEGRATION_ID ||
        ctx.credential_scope.account_id !== accountId
      ) {
        throw new BirchAuthError(
          'credential_scope_mismatch',
          'Execution context credential scope does not match the requested Birch account.',
          { status: 403 },
        );
      }
    }
  }

  private buildHeaders(
    method: BirchTransportRequest['method'],
    extraHeaders: Record<string, string> | undefined,
    hasBody: boolean,
  ): Record<string, string> {
    const headers: Record<string, string> = {};

    if (extraHeaders) {
      for (const [key, value] of Object.entries(extraHeaders)) {
        const lower = key.toLowerCase();
        // Never allow caller-supplied auth headers; Vault Broker injects Authorization exclusively.
        if (lower === 'authorization' || lower === 'proxy-authorization' || lower === 'cookie') {
          continue;
        }
        // Normalize accept / content-type below so there are never duplicate cased copies.
        if (lower === 'accept' || lower === 'content-type') {
          continue;
        }
        headers[key] = value;
      }
    }

    headers['accept'] = 'application/json, text/event-stream';
    if (method === 'POST' || hasBody) {
      headers['content-type'] = 'application/json';
    }

    return headers;
  }

  private async ensureTokenFresh(accountId: string): Promise<void> {
    try {
      await this.getOAuthRefresh().ensureVaultTokenFresh(BirchAuthTransport.INTEGRATION_ID, accountId);
    } catch (error) {
      if (error instanceof BirchError) throw this.sanitizer.sanitizeError(error);
      const raw = error instanceof Error ? error.message : String(error);
      const safeReason = this.sanitizer.sanitizeMessage(raw);
      throw new BirchAuthError(
        'reconnect_required',
        `Birch OAuth token refresh failed for account "${ accountId }": ${ safeReason }. Reconnect Birch in Integrations -> Paid Ads -> Birch.`,
        {
          status:            401,
          reconnectRequired: true,
          details:           { account_id: accountId },
        },
      );
    }
  }

  private async runSerializedRefresh(accountId: string, seenEpoch: number): Promise<boolean> {
    try {
      return await this.sessionStore.runSerializedRefresh(
        accountId,
        seenEpoch,
        () => this.getOAuthRefresh().forceVaultRefresh(BirchAuthTransport.INTEGRATION_ID, accountId),
      );
    } catch {
      return false;
    }
  }

  private async dispatchOnce(
    accountId: string,
    ctx: ToolExecutionContext,
    url: string,
    method: BirchTransportRequest['method'],
    headers: Record<string, string>,
    body: unknown,
    callerSignal: AbortSignal | undefined,
    remainingMs: number,
    effectiveTimeoutMs: number,
  ): Promise<Response> {
    if (callerSignal?.aborted) {
      throw this.createCallerAbortError(callerSignal, accountId, 'Birch MCP request was aborted before dispatch.');
    }

    const controller = new AbortController();
    let timedOut = false;

    const onCallerAbort = () => {
      controller.abort((callerSignal as AbortSignal & { reason?: unknown }).reason);
    };
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new BirchUpstreamError(
        'request_timeout',
        `Birch MCP request timed out after ${ effectiveTimeoutMs }ms.`,
        { status: 504, details: { account_id: accountId } },
      ));
    }, remainingMs);
    if (typeof (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref === 'function') {
      (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref!();
    }

    try {
      const broker = this.getBroker();
      const brokerRequest = broker.requestFor(ctx, {
        operation:    BirchAuthTransport.OPERATION_NAME,
        ref:          { integrationId: BirchAuthTransport.INTEGRATION_ID, accountId },
        url,
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        injections:   [{ field: 'access_token', target: 'header', name: 'authorization', scheme: 'Bearer' }],
        responseType: 'stream',
      });
      return await broker.executeStream(brokerRequest, controller.signal);
    } catch (error) {
      throw this.mapDispatchError(error, accountId, timedOut, effectiveTimeoutMs, callerSignal);
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    }
  }

  private mapDispatchError(
    error: unknown,
    accountId: string,
    timedOut: boolean,
    effectiveTimeoutMs: number,
    callerSignal?: AbortSignal,
  ): BirchError {
    if (error instanceof BirchError) {
      return this.sanitizer.sanitizeError(error);
    }

    if (timedOut) {
      return new BirchUpstreamError(
        'request_timeout',
        `Birch MCP request timed out after ${ effectiveTimeoutMs }ms.`,
        { status: 504, details: { account_id: accountId } },
      );
    }

    if (callerSignal?.aborted) {
      return this.createCallerAbortError(callerSignal, accountId, 'Birch MCP request was aborted.');
    }

    if (error instanceof VaultBrokerError) {
      const safeMessage = this.sanitizer.sanitizeMessage(error.message || 'Vault Broker request failed.');
      const retryAfter = this.sanitizer.sanitizeRetryAfter(error.retryAfter);
      const needsReconnect = error.code === 'credential_missing' || error.code === 'credential_field_missing';

      if (
        needsReconnect ||
        error.code === 'vault_locked' ||
        error.code === 'account_not_found' ||
        error.code === 'invalid_caller_identity' ||
        error.code === 'approval_required' ||
        error.status === 401 ||
        error.status === 403 ||
        error.status === 423 ||
        error.status === 428
      ) {
        return new BirchAuthError(error.code || 'vault_auth_error', safeMessage, {
          status:            error.status,
          retryAfter,
          reconnectRequired: needsReconnect,
          details:           { account_id: accountId, ...(error.reason ? { reason: error.reason } : {}) },
        });
      }

      return new BirchUpstreamError(error.code || 'vault_broker_error', safeMessage, {
        status:     error.status,
        retryAfter,
        details:    { account_id: accountId, ...(error.reason ? { reason: error.reason } : {}) },
      });
    }

    const rawMessage = error instanceof Error ? error.message : String(error);
    const safeMessage = this.sanitizer.sanitizeMessage(rawMessage) || 'Network error contacting Birch MCP.';
    return new BirchUpstreamError('network_error', safeMessage, {
      status:  502,
      details: { account_id: accountId },
    });
  }

  private async buildUpstreamHttpError(response: Response, accountId: string): Promise<BirchError> {
    const status = response.status;
    const retryAfter = this.sanitizer.sanitizeRetryAfter(response.headers.get('retry-after'));
    const bodySnippet = await this.sseParser.readSanitizedErrorBody(response);
    const suffix = bodySnippet ? `: ${ bodySnippet }` : '';

    if (status === 403) {
      return new BirchAuthError(
        'forbidden',
        `Birch denied access for account "${ accountId }" (HTTP 403)${ suffix }`,
        { status, retryAfter, reconnectRequired: false, details: { account_id: accountId } },
      );
    }

    if (status === 429) {
      const retryNote = retryAfter ? ` Retry after ${ retryAfter }.` : '';
      return new BirchUpstreamError(
        'rate_limited',
        `Birch MCP rate limit exceeded (HTTP 429).${ retryNote }${ suffix }`,
        { status, retryAfter, details: { account_id: accountId } },
      );
    }

    if (status >= 500) {
      return new BirchUpstreamError(
        'upstream_server_error',
        `Birch MCP server error (HTTP ${ status })${ suffix }`,
        { status, retryAfter, details: { account_id: accountId } },
      );
    }

    return new BirchUpstreamError(
      'upstream_http_error',
      `Birch MCP request failed with HTTP ${ status }${ suffix }`,
      { status, retryAfter, details: { account_id: accountId } },
    );
  }

  private createCallerAbortError(
    callerSignal: AbortSignal,
    accountId: string,
    fallbackMessage: string,
  ): BirchError {
    const reason = (callerSignal as AbortSignal & { reason?: unknown }).reason;
    if (reason instanceof BirchError) {
      return this.sanitizer.sanitizeError(reason);
    }
    return new BirchUpstreamError('request_aborted', fallbackMessage, {
      status:  499,
      details: { account_id: accountId },
    });
  }

  private getBroker(): BirchBrokerPort {
    return this.brokerPort ?? configuredVaultBrokerProvider.requireConfiguredCredentialBroker();
  }

  private getOAuthRefresh(): BirchOAuthRefreshPort {
    return this.oauthRefreshPort ?? getOAuthService();
  }
}
