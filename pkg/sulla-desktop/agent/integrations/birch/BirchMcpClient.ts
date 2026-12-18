// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ToolExecutionContext } from '../../tools/executionContext';
import {
  BirchAccountResolver,
  type BirchListAccountsResult,
} from './BirchAccountResolver';
import { BirchAuthTransport } from './BirchAuthTransport';
import {
  BirchAuthError,
  BirchError,
  BirchErrorSanitizer,
  BirchSessionExpiredError,
  BirchUpstreamError,
  BirchValidationError,
} from './BirchErrorSanitizer';
import { BirchRetryPolicy } from './BirchRetryPolicy';
import {
  BirchSessionStore,
  type BirchMcpTool,
  type BirchMcpToolAnnotations,
} from './BirchSessionStore';
import {
  BirchSseParser,
  type BirchJsonRpcResponse,
} from './BirchSseParser';

export interface BirchStatusResult {
  account_id: string;
  label: string;
  connected: true;
  healthy: true;
  session_active: boolean;
  tool_count: number;
}

export interface BirchListToolsOptions {
  query?: string;
  refresh?: boolean;
}

export interface BirchListToolsResult {
  account_id: string;
  label: string;
  tools: BirchMcpTool[];
  total_count: number;
  cached: boolean;
}

export interface BirchCallToolOptions {
  timeoutMs?: number;
  retryOnRateLimit?: boolean;
}

export interface BirchCallToolResult {
  account_id: string;
  label: string;
  tool: string;
  content: unknown[];
  structuredContent?: unknown;
  isError: false;
  raw: Record<string, unknown>;
}

export interface BirchMcpClientDependencies {
  accountResolver?: BirchAccountResolver;
  sessionStore?: BirchSessionStore;
  transport?: BirchAuthTransport;
  sseParser?: BirchSseParser;
  sanitizer?: BirchErrorSanitizer;
  retryPolicy?: BirchRetryPolicy;
  now?: () => number;
  timeoutMs?: number;
}

/**
 * High-level OOP Birch Streamable HTTP MCP client composing account resolution,
 * per-account session/cache isolation, Vault Broker Bearer auth transport,
 * SSE/JSON response parsing, single 404/410 session recovery, and secret sanitization.
 */
export class BirchMcpClient {
  static readonly PROTOCOL_VERSION = '2025-03-26';
  static readonly CLIENT_NAME = 'sulla-desktop';
  static readonly CLIENT_VERSION = '1.0.0';
  static readonly MIN_CALL_TIMEOUT_MS = 1_000;
  static readonly MAX_CALL_TIMEOUT_MS = 300_000;
  private static readonly MAX_TOOLS_PAGES = 20;

  private readonly sanitizer: BirchErrorSanitizer;
  private readonly sessionStore: BirchSessionStore;
  private readonly sseParser: BirchSseParser;
  private readonly accountResolver: BirchAccountResolver;
  private readonly transport: BirchAuthTransport;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private nextRequestId = 1;

  constructor(deps: BirchMcpClientDependencies = {}) {
    this.now = deps.now ?? (() => Date.now());
    this.sanitizer = deps.sanitizer ?? new BirchErrorSanitizer();
    this.sessionStore = deps.sessionStore ?? new BirchSessionStore({ now: this.now });
    this.sseParser = deps.sseParser ?? new BirchSseParser(this.sanitizer);
    this.accountResolver = deps.accountResolver ?? new BirchAccountResolver(undefined, this.sanitizer);
    this.transport = deps.transport ?? new BirchAuthTransport(
      undefined,
      undefined,
      this.sessionStore,
      this.sanitizer,
      {
        ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
        sseParser: this.sseParser,
        ...(deps.retryPolicy ? { retryPolicy: deps.retryPolicy } : {}),
        now:       this.now,
      },
    );
    this.timeoutMs = typeof deps.timeoutMs === 'number' && Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0
      ? Math.floor(deps.timeoutMs)
      : this.transport.getTimeoutMs();
  }

  async listAccounts(ctx?: ToolExecutionContext): Promise<BirchListAccountsResult> {
    return this.accountResolver.listAccounts(ctx);
  }

  async getStatus(
    accountId: string | undefined,
    ctx: ToolExecutionContext,
    signal?: AbortSignal,
  ): Promise<BirchStatusResult> {
    const account = await this.accountResolver.resolveAccount(accountId, ctx);
    await this.ensureInitialized(account.account_id, ctx, signal);
    const teardownGen = this.sessionStore.getTeardownGeneration(account.account_id);
    const tools = await this.fetchToolsFromServer(account.account_id, ctx, signal);
    if (this.sessionStore.getTeardownGeneration(account.account_id) === teardownGen) {
      this.sessionStore.setCachedTools(account.account_id, tools);
    }

    return {
      account_id:     account.account_id,
      label:          account.label,
      connected:      true,
      healthy:        true,
      session_active: this.sessionStore.hasActiveSession(account.account_id),
      tool_count:     tools.length,
    };
  }

  async listTools(
    accountId: string | undefined,
    options: BirchListToolsOptions | undefined,
    ctx: ToolExecutionContext,
    signal?: AbortSignal,
  ): Promise<BirchListToolsResult> {
    const account = await this.accountResolver.resolveAccount(accountId, ctx);
    const refresh = Boolean(options?.refresh);
    const rawQuery = options?.query;

    let allTools: BirchMcpTool[];
    let cached = false;

    if (!refresh) {
      const cachedTools = this.sessionStore.getCachedTools(account.account_id);
      if (cachedTools !== null) {
        allTools = cachedTools;
        cached = true;
      } else {
        const teardownGen = this.sessionStore.getTeardownGeneration(account.account_id);
        allTools = await this.fetchToolsFromServer(account.account_id, ctx, signal);
        if (this.sessionStore.getTeardownGeneration(account.account_id) === teardownGen) {
          this.sessionStore.setCachedTools(account.account_id, allTools);
        }
      }
    } else {
      const teardownGen = this.sessionStore.getTeardownGeneration(account.account_id);
      allTools = await this.fetchToolsFromServer(account.account_id, ctx, signal);
      if (this.sessionStore.getTeardownGeneration(account.account_id) === teardownGen) {
        this.sessionStore.setCachedTools(account.account_id, allTools);
      }
    }

    const needle = typeof rawQuery === 'string' ? rawQuery.trim().toLowerCase() : '';
    const tools = needle
      ? allTools.filter(tool =>
        tool.name.toLowerCase().includes(needle) ||
        tool.description.toLowerCase().includes(needle),
      )
      : allTools;

    return {
      account_id:  account.account_id,
      label:       account.label,
      tools,
      total_count: allTools.length,
      cached,
    };
  }

  async callTool(
    accountId: string | undefined,
    tool: string,
    args: unknown,
    ctx: ToolExecutionContext,
    signal?: AbortSignal,
    options?: BirchCallToolOptions,
  ): Promise<BirchCallToolResult> {
    const normalizedTool = this.validateToolName(tool);
    const normalizedArgs = this.validateToolArguments(args);
    const callTimeoutMs = this.validateCallTimeoutMs(options?.timeoutMs);
    const retryOnRateLimit = this.validateRetryOnRateLimit(options?.retryOnRateLimit);
    const account = await this.accountResolver.resolveAccount(accountId, ctx);
    const retryable = this.resolveCallToolRetryable(account.account_id, normalizedTool, retryOnRateLimit);

    const rawResult = await this.sendJsonRpcRequest(
      account.account_id,
      'tools/call',
      {
        name:      normalizedTool,
        arguments: normalizedArgs,
      },
      ctx,
      signal,
      {
        ...(callTimeoutMs !== undefined ? { timeoutMs: callTimeoutMs } : {}),
        retryable,
      },
    );

    const resultRecord = this.asRecord(rawResult);
    const content = Array.isArray(resultRecord.content) ? resultRecord.content : [];
    const isError = resultRecord.isError === true;

    if (isError) {
      const rawErrorText = this.extractToolErrorText(content, resultRecord);
      const safeErrorText = this.sanitizer.sanitizeMessage(
        rawErrorText || `Birch MCP tool "${ normalizedTool }" returned an error.`,
      );
      throw new BirchUpstreamError('mcp_tool_error', safeErrorText, {
        details: {
          account_id: account.account_id,
          tool:       normalizedTool,
          isError:    true,
          content:    this.sanitizer.sanitizeValue(content),
        },
      });
    }

    const structuredContent = 'structuredContent' in resultRecord
      ? resultRecord.structuredContent
      : undefined;

    return {
      account_id: account.account_id,
      label:      account.label,
      tool:       normalizedTool,
      content,
      ...(structuredContent !== undefined ? { structuredContent } : {}),
      isError:    false,
      raw:        resultRecord,
    };
  }

  async teardownAccount(accountId: string): Promise<void> {
    this.sessionStore.teardownAccount(accountId);
  }

  private async ensureInitialized(
    accountId: string,
    ctx: ToolExecutionContext,
    callerDeadlineSignal?: AbortSignal,
    requestedTimeoutMs?: number,
  ): Promise<{ sessionId: string | null; protocolVersion: string }> {
    const existing = this.sessionStore.getSession(accountId);
    if (existing.initializedAt !== null) {
      return {
        sessionId:       existing.sessionId,
        protocolVersion: existing.protocolVersion || BirchMcpClient.PROTOCOL_VERSION,
      };
    }

    if (callerDeadlineSignal?.aborted) {
      throw this.createAbortError(callerDeadlineSignal, accountId);
    }

    const handshakeTimeoutMs = Math.max(this.timeoutMs, requestedTimeoutMs ?? this.timeoutMs);
    const initPromise = this.sessionStore.getOrCreateInitPromise(accountId, async() => {
      const current = this.sessionStore.getSession(accountId);
      if (current.initializedAt !== null) {
        return current.sessionId;
      }
      return this.performInitializeHandshake(accountId, ctx, handshakeTimeoutMs);
    });

    await this.awaitWithAbortSignal(initPromise, callerDeadlineSignal, accountId);

    const updated = this.sessionStore.getSession(accountId);
    return {
      sessionId:       updated.sessionId,
      protocolVersion: updated.protocolVersion || BirchMcpClient.PROTOCOL_VERSION,
    };
  }

  private async performInitializeHandshake(
    accountId: string,
    ctx: ToolExecutionContext,
    handshakeTimeoutMs: number,
  ): Promise<string | null> {
    const teardownGenBeforeInit = this.sessionStore.getTeardownGeneration(accountId);
    const deadlineAt = this.now() + handshakeTimeoutMs;
    return this.withDeadline(undefined, async(deadlineSignal) => {
      const initRequestId = this.allocateRequestId();
      const initRemainingMs = deadlineAt - this.now();
      if (initRemainingMs <= 0) {
        throw new BirchUpstreamError(
          'request_timeout',
          `Birch MCP request timed out after ${ handshakeTimeoutMs }ms.`,
          { status: 504, details: { account_id: accountId } },
        );
      }

      const initResponse = await this.transport.send({
        accountId,
        ctx,
        method: 'POST',
        body:   {
          jsonrpc: '2.0',
          id:      initRequestId,
          method:  'initialize',
          params:  {
            protocolVersion: BirchMcpClient.PROTOCOL_VERSION,
            capabilities:    {},
            clientInfo:      {
              name:    BirchMcpClient.CLIENT_NAME,
              version: BirchMcpClient.CLIENT_VERSION,
            },
          },
        },
        signal:    deadlineSignal,
        timeoutMs: initRemainingMs,
        retryable: true,
      });

      if (initResponse.status === 404 || initResponse.status === 410) {
        const snippet = await this.sseParser.readSanitizedErrorBody(initResponse);
        throw new BirchUpstreamError(
          'mcp_initialize_failed',
          `Birch MCP initialize failed with HTTP ${ initResponse.status }${ snippet ? `: ${ snippet }` : '' }.`,
          { status: initResponse.status, details: { account_id: accountId } },
        );
      }

      const initSessionId = initResponse.headers.get('mcp-session-id')?.trim() || null;
      const headerProtocolVersion = initResponse.headers.get('mcp-protocol-version')?.trim() || null;

      const parsedInit = await this.sseParser.parseResponse(initResponse, {
        requestId:      initRequestId,
        signal:         deadlineSignal,
        expectResponse: true,
      });

      const initResult = this.unwrapJsonRpcResult(parsedInit, accountId, 'initialize', initResponse.status);
      const initResultRecord = this.asRecord(initResult);
      const bodyProtocolVersion = typeof initResultRecord.protocolVersion === 'string' && initResultRecord.protocolVersion.trim()
        ? initResultRecord.protocolVersion.trim()
        : null;
      const protocolVersion = headerProtocolVersion || bodyProtocolVersion || BirchMcpClient.PROTOCOL_VERSION;

      const notifHeaders: Record<string, string> = {
        'MCP-Protocol-Version': protocolVersion,
      };
      if (initSessionId) {
        notifHeaders['Mcp-Session-Id'] = initSessionId;
      }

      const notifRemainingMs = deadlineAt - this.now();
      if (notifRemainingMs <= 0) {
        throw new BirchUpstreamError(
          'request_timeout',
          `Birch MCP request timed out after ${ handshakeTimeoutMs }ms.`,
          { status: 504, details: { account_id: accountId } },
        );
      }

      const notifResponse = await this.transport.send({
        accountId,
        ctx,
        method:  'POST',
        headers: notifHeaders,
        body:    {
          jsonrpc: '2.0',
          method:  'notifications/initialized',
        },
        signal:    deadlineSignal,
        timeoutMs: notifRemainingMs,
        retryable: true,
      });

      if (notifResponse.status === 404 || notifResponse.status === 410) {
        await this.sseParser.cancelBody(notifResponse);
        throw new BirchSessionExpiredError(
          'session_expired',
          `Birch MCP session expired during initialization for account "${ accountId }".`,
          { status: notifResponse.status, details: { account_id: accountId } },
        );
      }

      await this.sseParser.parseResponse(notifResponse, {
        expectResponse: false,
        signal:         deadlineSignal,
      });

      if (this.sessionStore.getTeardownGeneration(accountId) !== teardownGenBeforeInit) {
        throw new BirchAuthError(
          'account_disconnected',
          `Birch account "${ accountId }" was disconnected during session initialization.`,
          { status: 401, reconnectRequired: true, details: { account_id: accountId } },
        );
      }

      this.sessionStore.setSession(accountId, initSessionId, protocolVersion);
      return initSessionId;
    }, handshakeTimeoutMs);
  }

  private async sendJsonRpcRequest(
    accountId: string,
    method: string,
    params: Record<string, unknown>,
    ctx: ToolExecutionContext,
    signal?: AbortSignal,
    options: { timeoutMs?: number; retryable?: boolean } = {},
  ): Promise<unknown> {
    const effectiveTimeoutMs = options.timeoutMs ?? this.timeoutMs;
    const deadlineAt = this.now() + effectiveTimeoutMs;

    return this.withDeadline(signal, async(deadlineSignal) => {
      let hasRetriedSession = false;

      while (true) {
        const session = await this.ensureInitialized(accountId, ctx, deadlineSignal, effectiveTimeoutMs);

        const remainingMs = deadlineAt - this.now();
        if (remainingMs <= 0) {
          throw new BirchUpstreamError(
            'request_timeout',
            `Birch MCP request timed out after ${ effectiveTimeoutMs }ms.`,
            { status: 504, details: { account_id: accountId } },
          );
        }

        const requestId = this.allocateRequestId();
        const headers: Record<string, string> = {
          'MCP-Protocol-Version': session.protocolVersion,
        };
        if (session.sessionId) {
          headers['Mcp-Session-Id'] = session.sessionId;
        }

        let response: Response;
        try {
          response = await this.transport.send({
            accountId,
            ctx,
            method:    'POST',
            headers,
            body:      {
              jsonrpc: '2.0',
              id:      requestId,
              method,
              params,
            },
            signal:    deadlineSignal,
            timeoutMs: Math.max(1, remainingMs),
            retryable: options.retryable === true,
          });
        } catch (error) {
          if (error instanceof BirchUpstreamError && error.code === 'request_timeout') {
            throw new BirchUpstreamError(
              'request_timeout',
              `Birch MCP request timed out after ${ effectiveTimeoutMs }ms.`,
              { status: 504, details: { account_id: accountId } },
            );
          }
          throw error;
        }

        if (response.status === 404 || response.status === 410) {
          await this.sseParser.cancelBody(response);
          if (hasRetriedSession) {
            throw new BirchSessionExpiredError(
              'session_expired',
              `Birch MCP session expired for account "${ accountId }" and re-initialization retry failed (HTTP ${ response.status }).`,
              { status: response.status, details: { account_id: accountId, method } },
            );
          }
          hasRetriedSession = true;
          this.sessionStore.invalidateSession(accountId, session.sessionId);
          continue;
        }

        const parsed = await this.sseParser.parseResponse(response, {
          requestId,
          signal:         deadlineSignal,
          expectResponse: true,
        });

        return this.unwrapJsonRpcResult(parsed, accountId, method, response.status);
      }
    }, effectiveTimeoutMs);
  }

  private async fetchToolsFromServer(
    accountId: string,
    ctx: ToolExecutionContext,
    signal?: AbortSignal,
  ): Promise<BirchMcpTool[]> {
    const collected: BirchMcpTool[] = [];
    let cursor: string | undefined;
    const seenCursors = new Set<string>();

    for (let page = 0; page < BirchMcpClient.MAX_TOOLS_PAGES; page += 1) {
      const params = cursor ? { cursor } : {};
      const result = await this.sendJsonRpcRequest(
        accountId,
        'tools/list',
        params,
        ctx,
        signal,
        { retryable: true },
      );
      const record = this.asRecord(result);
      const rawTools = Array.isArray(record.tools) ? record.tools : [];

      for (const entry of rawTools) {
        const normalized = this.normalizeToolDefinition(entry);
        if (normalized) collected.push(normalized);
      }

      const nextCursor = typeof record.nextCursor === 'string' && record.nextCursor.trim()
        ? record.nextCursor.trim()
        : undefined;

      if (!nextCursor || seenCursors.has(nextCursor)) {
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    return collected;
  }

  private unwrapJsonRpcResult(
    response: BirchJsonRpcResponse | null,
    accountId: string,
    method: string,
    status: number,
  ): unknown {
    if (!response) {
      throw new BirchUpstreamError(
        'unexpected_empty_response',
        `Birch MCP returned an empty response for "${ method }".`,
        { status, details: { account_id: accountId, method } },
      );
    }

    if (response.error) {
      const code = typeof response.error.code === 'number' ? response.error.code : -32000;
      const rawMessage = typeof response.error.message === 'string' && response.error.message.trim()
        ? response.error.message
        : `JSON-RPC error ${ code }`;
      const safeMessage = this.sanitizer.sanitizeMessage(rawMessage);
      const safeData = response.error.data !== undefined
        ? this.sanitizer.sanitizeValue(response.error.data)
        : undefined;

      throw new BirchUpstreamError(
        'mcp_jsonrpc_error',
        `Birch MCP "${ method }" failed (code ${ code }): ${ safeMessage }`,
        {
          details: {
            account_id:   accountId,
            method,
            jsonrpc_code: code,
            ...(safeData !== undefined ? { data: safeData } : {}),
          },
        },
      );
    }

    return response.result;
  }

  private normalizeToolDefinition(raw: unknown): BirchMcpTool | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    if (typeof record.name !== 'string' || !record.name.trim()) return null;

    const schema = record.inputSchema && typeof record.inputSchema === 'object' && !Array.isArray(record.inputSchema)
      ? { ...(record.inputSchema as Record<string, unknown>) }
      : { type: 'object', properties: {} };

    const annotations = this.normalizeToolAnnotations(record.annotations);

    return {
      name:        record.name,
      description: typeof record.description === 'string' ? record.description : '',
      inputSchema: schema,
      ...(annotations ? { annotations } : {}),
    };
  }

  private normalizeToolAnnotations(raw: unknown): BirchMcpToolAnnotations | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return undefined;
    }
    const record = raw as Record<string, unknown>;
    const normalized: BirchMcpToolAnnotations = {};
    if (typeof record.readOnlyHint === 'boolean') normalized.readOnlyHint = record.readOnlyHint;
    if (typeof record.idempotentHint === 'boolean') normalized.idempotentHint = record.idempotentHint;
    if (typeof record.destructiveHint === 'boolean') normalized.destructiveHint = record.destructiveHint;
    if (typeof record.openWorldHint === 'boolean') normalized.openWorldHint = record.openWorldHint;
    return Object.keys(normalized).length > 0 ? normalized : undefined;
  }

  private validateCallTimeoutMs(timeoutMs: unknown): number | undefined {
    if (timeoutMs === undefined) return undefined;
    if (
      typeof timeoutMs !== 'number' ||
      !Number.isInteger(timeoutMs) ||
      timeoutMs < BirchMcpClient.MIN_CALL_TIMEOUT_MS ||
      timeoutMs > BirchMcpClient.MAX_CALL_TIMEOUT_MS
    ) {
      throw new BirchValidationError(
        'invalid_timeout',
        'Birch timeout_ms must be an integer between 1000 and 300000 milliseconds.',
      );
    }
    return timeoutMs;
  }

  private validateRetryOnRateLimit(retryOnRateLimit: unknown): boolean | undefined {
    if (retryOnRateLimit === undefined) return undefined;
    if (typeof retryOnRateLimit !== 'boolean') {
      throw new BirchValidationError(
        'invalid_retry_flag',
        'Birch retry_on_rate_limit must be a boolean.',
      );
    }
    return retryOnRateLimit;
  }

  private resolveCallToolRetryable(
    accountId: string,
    toolName: string,
    retryOnRateLimit: boolean | undefined,
  ): boolean {
    if (retryOnRateLimit === true) return true;
    if (retryOnRateLimit === false) return false;
    const cachedTool = this.sessionStore.getCachedTool(accountId, toolName);
    const annotations = cachedTool?.annotations;
    return (
      annotations?.readOnlyHint === true ||
      (annotations?.idempotentHint === true && annotations?.destructiveHint !== true)
    );
  }

  private validateToolName(tool: string): string {
    if (typeof tool !== 'string' || tool.trim() === '') {
      throw new BirchValidationError(
        'invalid_tool_name',
        'Birch tool name must be a non-empty string.',
      );
    }
    return tool.trim();
  }

  private validateToolArguments(args: unknown): Record<string, unknown> {
    if (args === undefined) return {};
    if (typeof args !== 'object' || args === null || Array.isArray(args)) {
      throw new BirchValidationError(
        'invalid_arguments',
        'Birch tool arguments must be a plain JSON object.',
      );
    }
    const proto = Object.getPrototypeOf(args);
    if (proto !== Object.prototype && proto !== null) {
      throw new BirchValidationError(
        'invalid_arguments',
        'Birch tool arguments must be a plain JSON object.',
      );
    }
    return args as Record<string, unknown>;
  }

  private extractToolErrorText(content: unknown[], rawResult: Record<string, unknown>): string {
    const parts: string[] = [];
    for (const item of content) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const record = item as Record<string, unknown>;
        if (typeof record.text === 'string' && record.text.trim()) {
          parts.push(record.text.trim());
        } else if (typeof record.message === 'string' && record.message.trim()) {
          parts.push(record.message.trim());
        }
      } else if (typeof item === 'string' && item.trim()) {
        parts.push(item.trim());
      }
    }

    if (parts.length > 0) {
      return parts.join(' ');
    }

    if (typeof rawResult.message === 'string' && rawResult.message.trim()) {
      return rawResult.message.trim();
    }

    if (typeof rawResult.error === 'string' && rawResult.error.trim()) {
      return rawResult.error.trim();
    }

    return '';
  }

  private asRecord(value: unknown): Record<string, unknown> {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
    return {};
  }

  private allocateRequestId(): number {
    const id = this.nextRequestId;
    this.nextRequestId += 1;
    return id;
  }

  private async awaitWithAbortSignal<T>(
    promise: Promise<T>,
    signal: AbortSignal | undefined,
    accountId: string,
  ): Promise<T> {
    if (!signal) {
      return promise;
    }

    if (signal.aborted) {
      promise.catch(() => undefined);
      throw this.createAbortError(signal, accountId);
    }

    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        promise.catch(() => undefined);
        reject(this.createAbortError(signal, accountId));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });

    try {
      return await Promise.race([promise, abortPromise]);
    } finally {
      if (onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  }

  private createAbortError(signal: AbortSignal, accountId: string): BirchError {
    const reason = (signal as AbortSignal & { reason?: unknown }).reason;
    if (reason instanceof BirchError) {
      return this.sanitizer.sanitizeError(reason);
    }
    return new BirchUpstreamError('request_aborted', 'Birch MCP request was aborted.', {
      status:  499,
      details: { account_id: accountId },
    });
  }

  private async withDeadline<T>(
    callerSignal: AbortSignal | undefined,
    task: (deadlineSignal: AbortSignal) => Promise<T>,
    timeoutMs = this.timeoutMs,
  ): Promise<T> {
    if (callerSignal?.aborted) {
      const reason = (callerSignal as AbortSignal & { reason?: unknown }).reason;
      if (reason instanceof BirchError) {
        throw this.sanitizer.sanitizeError(reason);
      }
      throw new BirchUpstreamError('request_aborted', 'Birch MCP request was aborted.', { status: 499 });
    }

    const effectiveTimeoutMs = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.floor(timeoutMs)
      : this.timeoutMs;

    const controller = new AbortController();
    const onCallerAbort = () => {
      controller.abort((callerSignal as AbortSignal & { reason?: unknown }).reason);
    };
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

    const timer = setTimeout(() => {
      controller.abort(new BirchUpstreamError(
        'request_timeout',
        `Birch MCP request timed out after ${ effectiveTimeoutMs }ms.`,
        { status: 504 },
      ));
    }, effectiveTimeoutMs);
    if (typeof (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref === 'function') {
      (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref!();
    }

    try {
      return await task(controller.signal);
    } catch (error) {
      throw this.sanitizer.sanitizeError(error);
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    }
  }
}
