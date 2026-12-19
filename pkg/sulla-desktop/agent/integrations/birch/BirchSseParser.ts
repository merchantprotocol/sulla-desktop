// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// "Sulla" is a trademark. See TRADEMARK.md.

import { BirchErrorSanitizer, BirchUpstreamError } from './BirchErrorSanitizer';

export type BirchJsonRpcId = string | number;

export interface BirchJsonRpcErrorPayload {
  code: number;
  message: string;
  data?: unknown;
}

export interface BirchJsonRpcResponse {
  jsonrpc?: string;
  id?: BirchJsonRpcId | null;
  result?: unknown;
  error?: BirchJsonRpcErrorPayload;
}

export interface BirchSseParseOptions {
  requestId?: BirchJsonRpcId;
  signal?: AbortSignal;
  expectResponse?: boolean;
}

/**
 * Parses Birch Streamable HTTP responses (`application/json`, `text/event-stream`,
 * and empty HTTP 202/204 acknowledgements) with incremental UTF-8 decoding and
 * immediate stream cancellation as soon as the matching JSON-RPC frame arrives.
 */
export class BirchSseParser {
  private static readonly DEFAULT_MAX_ERROR_BYTES = 16_384;

  constructor(
    private readonly sanitizer: BirchErrorSanitizer = new BirchErrorSanitizer(),
  ) {}

  async parseResponse(
    response: Response,
    options: BirchSseParseOptions = {},
  ): Promise<BirchJsonRpcResponse | null> {
    const expectResponse = options.expectResponse ?? (options.requestId !== undefined);

    if (response.status === 202 || response.status === 204) {
      await this.cancelBody(response);
      if (expectResponse) {
        throw new BirchUpstreamError(
          'unexpected_empty_response',
          `Birch MCP returned HTTP ${ response.status } without a JSON-RPC response body.`,
          { status: response.status },
        );
      }
      return null;
    }

    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('text/event-stream')) {
      return this.parseEventStream(response, options.requestId, expectResponse, options.signal);
    }

    if (contentType.includes('application/json') || contentType.includes('+json')) {
      return this.parseJsonResponse(response, options.requestId, expectResponse, options.signal);
    }

    // Some MCP servers omit content-type on empty 200 acknowledgement for notifications.
    const text = await this.readTextWithAbort(response, options.signal);
    if (!text.trim()) {
      if (!expectResponse) return null;
      throw new BirchUpstreamError(
        'unexpected_empty_response',
        `Birch MCP returned an empty HTTP ${ response.status } response.`,
        { status: response.status },
      );
    }

    if (!expectResponse) return null;

    // Fallback: attempt JSON parsing if upstream returned JSON without a content-type header.
    const parsed = this.parseJsonPayload(text, response.status);
    const matched = this.extractMatchingMessage(parsed, options.requestId);
    if (!matched) {
      throw new BirchUpstreamError(
        'invalid_json_rpc',
        `Birch MCP returned an unexpected response without matching JSON-RPC id (content-type: ${ contentType || 'none' }).`,
        { status: response.status },
      );
    }
    return matched;
  }

  /** Safely reads a bounded, secret-scrubbed snippet from an error response and closes the stream. */
  async readSanitizedErrorBody(
    response: Response,
    maxBytes = BirchSseParser.DEFAULT_MAX_ERROR_BYTES,
  ): Promise<string> {
    if (!response.body) {
      try {
        const text = await response.text();
        return this.sanitizer.sanitizeUpstreamBody(text);
      } catch {
        return '';
      }
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let collected = '';
    let bytesRead = 0;
    try {
      while (bytesRead < maxBytes) {
        const { done, value } = await reader.read();
        if (done) {
          collected += decoder.decode();
          break;
        }
        if (value && value.byteLength > 0) {
          const remaining = maxBytes - bytesRead;
          const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
          bytesRead += slice.byteLength;
          collected += decoder.decode(slice, { stream: true });
        }
      }
      if (bytesRead >= maxBytes) {
        collected += decoder.decode();
      }
    } catch {
      // Best-effort snippet extraction; never mask the original HTTP failure.
    } finally {
      await this.closeReader(reader);
    }
    return this.sanitizer.sanitizeUpstreamBody(collected);
  }

  /** Cancels any unread response body so underlying sockets and streams never leak. */
  async cancelBody(response: Response): Promise<void> {
    if (!response.body) return;
    try {
      if (response.body.locked) return;
      await response.body.cancel();
    } catch {
      // Ignore errors when the stream is already closed or errored.
    }
  }

  private async parseJsonResponse(
    response: Response,
    requestId: BirchJsonRpcId | undefined,
    expectResponse: boolean,
    signal?: AbortSignal,
  ): Promise<BirchJsonRpcResponse | null> {
    if (!expectResponse) {
      await this.cancelBody(response);
      return null;
    }

    const raw = await this.readTextWithAbort(response, signal);
    if (!raw.trim()) {
      throw new BirchUpstreamError(
        'unexpected_empty_response',
        `Birch MCP returned an empty JSON body (HTTP ${ response.status }).`,
        { status: response.status },
      );
    }

    const parsed = this.parseJsonPayload(raw, response.status);
    const matched = this.extractMatchingMessage(parsed, requestId);
    if (!matched) {
      throw new BirchUpstreamError(
        'invalid_json_rpc',
        'Birch MCP JSON response did not contain a matching JSON-RPC response.',
        { status: response.status },
      );
    }
    return matched;
  }

  private async parseEventStream(
    response: Response,
    requestId: BirchJsonRpcId | undefined,
    expectResponse: boolean,
    signal?: AbortSignal,
  ): Promise<BirchJsonRpcResponse | null> {
    if (!expectResponse) {
      await this.cancelBody(response);
      return null;
    }

    if (!response.body) {
      throw new BirchUpstreamError(
        'invalid_sse_response',
        'Birch MCP returned text/event-stream without a readable body.',
        { status: response.status },
      );
    }

    if (signal?.aborted) {
      await this.cancelBody(response);
      throw this.createAbortError(signal);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let lineBuffer = '';
    let pendingCarriageReturn = false;
    let dataLines: string[] = [];

    const onAbort = () => {
      void reader.cancel().catch(() => undefined);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      while (true) {
        if (signal?.aborted) {
          throw this.createAbortError(signal);
        }

        const { done, value } = await reader.read();
        if (signal?.aborted) {
          throw this.createAbortError(signal);
        }

        const decoded = done
          ? decoder.decode()
          : decoder.decode(value ?? new Uint8Array(0), { stream: true });

        if (decoded.length > 0) {
          const normalized = this.normalizeChunkLineEndings(decoded, pendingCarriageReturn);
          pendingCarriageReturn = normalized.trailingCarriageReturn;
          lineBuffer += normalized.text;

          let newlineIndex = lineBuffer.indexOf('\n');
          while (newlineIndex !== -1) {
            const line = lineBuffer.slice(0, newlineIndex);
            lineBuffer = lineBuffer.slice(newlineIndex + 1);

            const matched = this.processSseLine(line, dataLines, requestId, response.status);
            if (matched) return matched;

            newlineIndex = lineBuffer.indexOf('\n');
          }
        }

        if (done) {
          if (pendingCarriageReturn) {
            // A trailing CR at EOF acts as a line terminator.
            pendingCarriageReturn = false;
            const matchedFromCr = this.processSseLine(lineBuffer, dataLines, requestId, response.status);
            lineBuffer = '';
            if (matchedFromCr) return matchedFromCr;
          } else if (lineBuffer.length > 0) {
            const matchedFromTail = this.processSseLine(lineBuffer, dataLines, requestId, response.status);
            lineBuffer = '';
            if (matchedFromTail) return matchedFromTail;
          }

          const matchedFromFlush = this.flushSseEvent(dataLines, requestId, response.status);
          if (matchedFromFlush) return matchedFromFlush;
          break;
        }
      }

      throw new BirchUpstreamError(
        'invalid_sse_response',
        'Birch MCP SSE stream ended before a matching JSON-RPC response was received.',
        { status: response.status },
      );
    } catch (error) {
      if (signal?.aborted) {
        throw this.createAbortError(signal);
      }
      throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      await this.closeReader(reader);
    }
  }

  private normalizeChunkLineEndings(
    chunk: string,
    previousEndedWithCr: boolean,
  ): { text: string; trailingCarriageReturn: boolean } {
    let text = chunk;
    if (previousEndedWithCr) {
      if (text.startsWith('\n')) {
        text = text.slice(1);
      }
      text = `\n${ text }`;
    }
    const trailingCarriageReturn = text.endsWith('\r');
    if (trailingCarriageReturn) {
      text = text.slice(0, -1);
    }
    text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    return { text, trailingCarriageReturn };
  }

  private processSseLine(
    line: string,
    dataLines: string[],
    requestId: BirchJsonRpcId | undefined,
    status: number,
  ): BirchJsonRpcResponse | null {
    // Blank line dispatches the accumulated SSE event.
    if (line === '') {
      return this.flushSseEvent(dataLines, requestId, status);
    }

    // Comment keep-alive line starting with ':'.
    if (line.startsWith(':')) {
      return null;
    }

    const colonIndex = line.indexOf(':');
    const field = colonIndex === -1 ? line : line.slice(0, colonIndex);
    let value = colonIndex === -1 ? '' : line.slice(colonIndex + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }

    if (field === 'data') {
      dataLines.push(value);
    }
    return null;
  }

  private flushSseEvent(
    dataLines: string[],
    requestId: BirchJsonRpcId | undefined,
    status: number,
  ): BirchJsonRpcResponse | null {
    if (dataLines.length === 0) return null;
    const payload = dataLines.join('\n');
    dataLines.length = 0;

    if (!payload.trim()) return null;

    const parsed = this.parseJsonPayload(payload, status);
    return this.extractMatchingMessage(parsed, requestId);
  }

  private parseJsonPayload(raw: string, status: number): unknown {
    try {
      return JSON.parse(raw);
    } catch {
      const snippet = this.sanitizer.sanitizeUpstreamBody(raw, 200);
      throw new BirchUpstreamError(
        'invalid_json_rpc',
        `Birch MCP returned malformed JSON-RPC payload${ snippet ? `: ${ snippet }` : '' }.`,
        { status },
      );
    }
  }

  private extractMatchingMessage(
    payload: unknown,
    requestId: BirchJsonRpcId | undefined,
  ): BirchJsonRpcResponse | null {
    if (Array.isArray(payload)) {
      for (const item of payload) {
        const matched = this.extractMatchingMessage(item, requestId);
        if (matched) return matched;
      }
      return null;
    }

    if (!payload || typeof payload !== 'object') return null;
    const record = payload as Record<string, unknown>;

    // Server notifications have a `method` and no `id`; ignore them while awaiting response.
    if (typeof record.method === 'string' && !('result' in record) && !('error' in record)) {
      return null;
    }

    const candidate = record as BirchJsonRpcResponse;
    if (requestId === undefined) {
      return ('result' in record || 'error' in record) ? candidate : null;
    }

    if (candidate.id === requestId) {
      return candidate;
    }

    // JSON-RPC 2.0 allows id: null when the server returns a parse/request-level error.
    if (candidate.id === null && 'error' in record && record.error && typeof record.error === 'object') {
      return candidate;
    }

    return null;
  }

  private async readTextWithAbort(response: Response, signal?: AbortSignal): Promise<string> {
    if (!response.body) {
      if (signal?.aborted) throw this.createAbortError(signal);
      return response.text();
    }

    if (signal?.aborted) {
      await this.cancelBody(response);
      throw this.createAbortError(signal);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let result = '';

    const onAbort = () => {
      void reader.cancel().catch(() => undefined);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      while (true) {
        if (signal?.aborted) throw this.createAbortError(signal);
        const { done, value } = await reader.read();
        if (signal?.aborted) throw this.createAbortError(signal);
        if (done) {
          result += decoder.decode();
          break;
        }
        if (value) {
          result += decoder.decode(value, { stream: true });
        }
      }
      return result;
    } catch (error) {
      if (signal?.aborted) throw this.createAbortError(signal);
      throw error;
    } finally {
      signal?.removeEventListener('abort', onAbort);
      await this.closeReader(reader);
    }
  }

  private async closeReader(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
    try {
      await reader.cancel();
    } catch {
      // Ignore cancellation errors on already-closed streams.
    }
    try {
      reader.releaseLock();
    } catch {
      // Ignore if lock was already released.
    }
  }

  private createAbortError(signal: AbortSignal): BirchUpstreamError {
    const reason = (signal as AbortSignal & { reason?: unknown }).reason;
    if (reason instanceof BirchUpstreamError) return reason;
    const rawReason = reason instanceof Error
      ? reason.message
      : typeof reason === 'string'
        ? reason
        : '';
    if (rawReason.toLowerCase().includes('timeout') || rawReason.toLowerCase().includes('timed out')) {
      return new BirchUpstreamError(
        'request_timeout',
        this.sanitizer.sanitizeMessage(rawReason) || 'Birch MCP response stream timed out.',
        { status: 504 },
      );
    }
    return new BirchUpstreamError('request_aborted', 'Birch MCP response stream was aborted.', { status: 499 });
  }
}
