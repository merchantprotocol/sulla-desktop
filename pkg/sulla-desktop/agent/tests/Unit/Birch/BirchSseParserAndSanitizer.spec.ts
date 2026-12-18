// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import {
  BirchAuthError,
  BirchErrorSanitizer,
  BirchUpstreamError,
} from '../../../integrations/birch/BirchErrorSanitizer';
import { BirchSseParser } from '../../../integrations/birch/BirchSseParser';

const SYNTHETIC_ACCESS_TOKEN = 'birch_tok_SYNTHETIC_ACCESS_987654';
const SYNTHETIC_REFRESH_TOKEN = 'birch_ref_SYNTHETIC_REFRESH_123456';
const SYNTHETIC_JWT = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJzeW50aGV0aWMtdXNlciJ9.synthetic_sig_value';

function createChunkedResponse(
  chunks: Array<string | Uint8Array>,
  init: { status?: number; headers?: Record<string, string>; onCancel?: () => void } = {},
): Response {
  const encoder = new TextEncoder();
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      const next = chunks[index];
      index += 1;
      controller.enqueue(typeof next === 'string' ? encoder.encode(next) : next);
    },
    cancel() {
      init.onCancel?.();
    },
  });

  return new Response(stream, {
    status:  init.status ?? 200,
    headers: init.headers ?? {},
  });
}

describe('Birch Streamable HTTP Parser and Secret Sanitizer', () => {
  // Story: Birch MCP calls parse standard JSON responses and JSON-RPC batches matching the caller's request id
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md / ACCEPTANCE-birch-integration.md (AC-5)
  // Catches: failure to extract the matching JSON-RPC result from application/json responses or batches containing server notifications
  it('parses application/json single responses and JSON-RPC batches while ignoring unrelated notifications', async() => {
    const parser = new BirchSseParser();

    const singleResponse = new Response(
      JSON.stringify({ jsonrpc: '2.0', id: 7, result: { tools: [{ name: 'list_campaigns' }] } }),
      { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } },
    );
    const parsedSingle = await parser.parseResponse(singleResponse, { requestId: 7 });
    expect(parsedSingle).toEqual({
      jsonrpc: '2.0',
      id:      7,
      result:  { tools: [{ name: 'list_campaigns' }] },
    });

    const batchResponse = new Response(
      JSON.stringify([
        { jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 50 } },
        { jsonrpc: '2.0', id: 99, result: { other: true } },
        { jsonrpc: '2.0', id: 8, result: { content: [{ type: 'text', text: 'ok' }] } },
      ]),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
    const parsedBatch = await parser.parseResponse(batchResponse, { requestId: 8 });
    expect(parsedBatch?.id).toBe(8);
    expect(parsedBatch?.result).toEqual({ content: [{ type: 'text', text: 'ok' }] });
  });

  // Story: Birch MCP calls handle text/event-stream SSE responses with keep-alives, multi-line data, split UTF-8/CRLF, and prompt stream cancellation
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md / ACCEPTANCE-birch-integration.md (AC-5, AC-9)
  // Catches: broken SSE frame assembly across chunk boundaries, hanging streams after matching frame arrives, or corrupted UTF-8 emoji payloads
  it('parses chunked text/event-stream SSE with comments, notifications, multi-line data, split CRLF/UTF-8, and cancels unread tail', async() => {
    const parser = new BirchSseParser();
    const encoder = new TextEncoder();
    const emojiBytes = encoder.encode('🚀');
    let streamCancelled = false;

    const response = createChunkedResponse(
      [
        ': keep-alive comment\r',
        '\n',
        'event: message\r\n',
        'data: {"jsonrpc":"2.0","method":"notifications/message","params":{"level":"info"}}\r\n\r\n',
        'event: message\n',
        'data: {"jsonrpc":"2.0",\n',
        encoder.encode('data: "id":42,"result":{"label":"Launch '),
        emojiBytes.subarray(0, 2),
        emojiBytes.subarray(2),
        encoder.encode('"}}\n\n'),
        // Trailing unread chunk that should never keep the socket open once id 42 arrives.
        'data: {"jsonrpc":"2.0","method":"notifications/tail"}\n\n',
      ],
      {
        status:   200,
        headers:  { 'content-type': 'text/event-stream' },
        onCancel: () => {
          streamCancelled = true;
        },
      },
    );

    const parsed = await parser.parseResponse(response, { requestId: 42 });
    expect(parsed).toEqual({
      jsonrpc: '2.0',
      id:      42,
      result:  { label: 'Launch 🚀' },
    });
    expect(streamCancelled).toBe(true);
  });

  // Story: Empty 202/204 acknowledgements succeed for notifications but fail clearly when a JSON-RPC response is expected
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md / ACCEPTANCE-birch-integration.md (AC-5, AC-9)
  // Catches: notifications/initialized crashing on HTTP 202/204 or tools/call silently returning null on an empty response
  it('handles HTTP 202/204 notifications cleanly and rejects unexpected empty or incomplete SSE/JSON responses', async() => {
    const parser = new BirchSseParser();

    const ack202 = new Response(null, { status: 202 });
    await expect(parser.parseResponse(ack202, { expectResponse: false })).resolves.toBeNull();

    const unexpected204 = new Response(null, { status: 204 });
    await expect(parser.parseResponse(unexpected204, { requestId: 1 })).rejects.toMatchObject({
      code:   'unexpected_empty_response',
      status: 204,
    });

    const incompleteSse = createChunkedResponse(
      [': keep-alive\n\n', 'data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n'],
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );
    await expect(parser.parseResponse(incompleteSse, { requestId: 5 })).rejects.toMatchObject({
      code: 'invalid_sse_response',
    });

    // Malformed JSON error snippets must scrub any accidentally echoed Bearer tokens.
    const malformed = new Response(
      `not-json Authorization: Bearer ${ SYNTHETIC_ACCESS_TOKEN }`,
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
    let caught: unknown;
    try {
      await parser.parseResponse(malformed, { requestId: 6 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(BirchUpstreamError);
    expect((caught as BirchUpstreamError).code).toBe('invalid_json_rpc');
    expect((caught as BirchUpstreamError).message).not.toContain(SYNTHETIC_ACCESS_TOKEN);
    expect((caught as BirchUpstreamError).message).toContain('[REDACTED]');
  });

  // Story: Aborted or timed-out Birch SSE reads terminate cleanly with structured BirchUpstreamError codes
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md / ACCEPTANCE-birch-integration.md (AC-9)
  // Catches: SSE parser leaking raw AbortError or failing to distinguish timeouts from caller cancellations
  it('maps pre-aborted timeout and cancellation signals on SSE streams to structured BirchUpstreamError', async() => {
    const parser = new BirchSseParser();

    const timeoutController = new AbortController();
    timeoutController.abort(new BirchUpstreamError('request_timeout', 'Birch MCP timed out', { status: 504 }));
    const sseForTimeout = createChunkedResponse([': wait\n'], {
      status:  200,
      headers: { 'content-type': 'text/event-stream' },
    });
    await expect(
      parser.parseResponse(sseForTimeout, { requestId: 1, signal: timeoutController.signal }),
    ).rejects.toMatchObject({ code: 'request_timeout', status: 504 });

    const cancelController = new AbortController();
    cancelController.abort('user cancelled');
    const sseForCancel = createChunkedResponse([': wait\n'], {
      status:  200,
      headers: { 'content-type': 'text/event-stream' },
    });
    await expect(
      parser.parseResponse(sseForCancel, { requestId: 2, signal: cancelController.signal }),
    ).rejects.toMatchObject({ code: 'request_aborted', status: 499 });
  });

  // Story: Birch errors, upstream response snippets, structured details, and log payloads never expose OAuth tokens or Authorization headers
  // Asked: 2026-12-17 · Source: BIRCH-INTEGRATION-BRIEF.md / ACCEPTANCE-birch-integration.md (AC-8)
  // Catches: access_token, refresh_token, JWTs, or Authorization headers leaking into tool errors, logs, or transcripts
  it('scrubs Bearer tokens, OAuth fields, JWTs, and sensitive nested keys across messages, bodies, details, and safe log objects', () => {
    const sanitizer = new BirchErrorSanitizer();

    const rawErrorText = [
      `Authorization: Bearer ${ SYNTHETIC_ACCESS_TOKEN }`,
      `{"access_token":"${ SYNTHETIC_ACCESS_TOKEN }","refresh_token":"${ SYNTHETIC_REFRESH_TOKEN }"}`,
      `?access_token=${ SYNTHETIC_ACCESS_TOKEN }&refresh_token=${ SYNTHETIC_REFRESH_TOKEN }`,
      `jwt=${ SYNTHETIC_JWT }`,
    ].join(' | ');

    const scrubbed = sanitizer.scrubText(rawErrorText);
    expect(scrubbed).not.toContain(SYNTHETIC_ACCESS_TOKEN);
    expect(scrubbed).not.toContain(SYNTHETIC_REFRESH_TOKEN);
    expect(scrubbed).not.toContain(SYNTHETIC_JWT);
    expect(scrubbed).toContain('[REDACTED]');
    expect(scrubbed).toContain('[REDACTED_JWT]');

    // Circular structures and nested sensitive keys are scrubbed safely without throwing.
    const nested: Record<string, unknown> = {
      Authorization: `Bearer ${ SYNTHETIC_ACCESS_TOKEN }`,
      refresh_token: SYNTHETIC_REFRESH_TOKEN,
      safeField:     'campaign-123',
      nestedError:   new Error(`upstream echoed Bearer ${ SYNTHETIC_ACCESS_TOKEN }`),
    };
    nested.self = nested;

    const authErr = new BirchAuthError(
      'reconnect_required',
      `Failed with Authorization: Bearer ${ SYNTHETIC_ACCESS_TOKEN }`,
      {
        status:            401,
        reconnectRequired: true,
        retryAfter:        `Bearer ${ SYNTHETIC_ACCESS_TOKEN }`,
        details:           nested,
      },
    );

    const logObj = sanitizer.toSafeLogObject(authErr);
    const serialized = JSON.stringify(logObj);
    expect(serialized).not.toContain(SYNTHETIC_ACCESS_TOKEN);
    expect(serialized).not.toContain(SYNTHETIC_REFRESH_TOKEN);
    expect(logObj.name).toBe('BirchAuthError');
    expect(logObj.reconnectRequired).toBe(true);
    expect(logObj.retryAfter).toBeUndefined();
    expect((logObj.details as Record<string, unknown>).Authorization).toBe('[REDACTED]');
    expect((logObj.details as Record<string, unknown>).refresh_token).toBe('[REDACTED]');
    expect((logObj.details as Record<string, unknown>).safeField).toBe('campaign-123');
    expect((logObj.details as Record<string, unknown>).self).toBe('[Circular]');

    // Valid Retry-After values are preserved while untrusted values are dropped.
    expect(sanitizer.sanitizeRetryAfter('120')).toBe('120');
    expect(sanitizer.sanitizeRetryAfter('Wed, 21 Oct 2026 07:28:00 GMT')).toBe('Wed, 21 Oct 2026 07:28:00 GMT');
    expect(sanitizer.sanitizeRetryAfter(`access_token=${ SYNTHETIC_ACCESS_TOKEN }`)).toBeUndefined();
  });
});
