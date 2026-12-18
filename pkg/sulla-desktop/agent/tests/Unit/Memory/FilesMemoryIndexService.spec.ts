// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FilesHttpError, type FilesCallerContext } from '../../../files/containerClient';
import { FilesTransportFailureClassifier, SullaFilesUnreachableError } from '../../../files/desktopFilesTransport';
import { FilesTransportConcurrencyMeter } from '../../../files/FilesTransportConcurrencyMeter';
import {
  FilesMemoryIndexService,
  type FilesMemoryIndexClient,
} from '../../../memory/FilesMemoryIndexService';

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

interface RecordedCall {
  kind: 'json' | 'request';
  path: string;
  context: FilesCallerContext;
  method?: string;
  signal?: AbortSignal | null;
}

/**
 * OOP synthetic Files client routed through a real `FilesTransportConcurrencyMeter`
 * so tests prove both behavioral correctness and zero leaked `bodyOpen` counts.
 */
class MeteredFakeFilesIndexClient implements FilesMemoryIndexClient {
  readonly meter = new FilesTransportConcurrencyMeter(() => 10, () => undefined);
  readonly calls: RecordedCall[] = [];

  private resolveHandler: (path: string, context: FilesCallerContext, init?: RequestInit) => Promise<Response>;
  private downloadHandler: (path: string, context: FilesCallerContext, init?: RequestInit) => Promise<Response>;

  constructor(options: {
    resolveHandler?: (path: string, context: FilesCallerContext, init?: RequestInit) => Promise<Response>;
    downloadHandler?: (path: string, context: FilesCallerContext, init?: RequestInit) => Promise<Response>;
  } = {}) {
    this.resolveHandler = options.resolveHandler ?? (async () => Response.json({ kind: 'file', fileId: 'file-memory-index' }));
    this.downloadHandler = options.downloadHandler ?? (async () => new Response('# Memory Index\n'));
  }

  setResolveResult(payload: unknown): void {
    this.resolveHandler = async () => new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }

  setDownloadContent(content: string | Uint8Array | Buffer): void {
    const bytes = typeof content === 'string'
      ? new TextEncoder().encode(content)
      : new Uint8Array(content.buffer, content.byteOffset, content.byteLength);
    this.downloadHandler = async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        if (bytes.byteLength > 0) controller.enqueue(bytes);
        controller.close();
      },
    }), { status: 200 });
  }

  setDownloadChunks(chunks: Uint8Array[]): void {
    this.downloadHandler = async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }), { status: 200 });
  }

  async json<T>(path: string, context: FilesCallerContext, init?: RequestInit): Promise<T> {
    this.calls.push({ kind: 'json', path, context, method: init?.method, signal: init?.signal });
    const pathname = path.split('?', 1)[0];
    const response = await this.meter.run(
      { transport: 'node', method: init?.method ?? 'GET', pathname },
      () => this.resolveHandler(path, context, init),
      init?.signal,
    );
    if (response.status === 204) {
      await response.body?.cancel().catch(() => undefined);
      return undefined as T;
    }
    return response.json() as Promise<T>;
  }

  async request(path: string, context: FilesCallerContext, init?: RequestInit): Promise<Response> {
    this.calls.push({ kind: 'request', path, context, method: init?.method, signal: init?.signal });
    const pathname = path.split('?', 1)[0];
    return this.meter.run(
      { transport: 'node', method: init?.method ?? 'GET', pathname },
      () => this.downloadHandler(path, context, init),
      init?.signal,
    );
  }

  totalBodyOpen(): number {
    return Object.values(this.meter.snapshot()).reduce((sum, entry) => sum + entry.bodyOpen, 0);
  }
}

describe('FilesMemoryIndexService (Sulla Files service)', () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Story: Agents read /mnt/sulla-files/Memory/MEMORY.md directly from the Sulla Files service with zero host filesystem reads
  // Asked: 2026-12-17 · Source: Epic A live-build fix & ACCEPTANCE.md (AC4)
  // Catches: wrong resolve/download endpoints, untrimmed/unencoded fileId, missing callerContext forwarding, BOM/CRLF corruption, or leaked bodyOpen
  it('resolves and streams Memory/MEMORY.md via Sulla Files service, forwards callerContext, normalizes BOM/CRLF, and leaves bodyOpen at 0', async () => {
    const warn = vi.fn();
    const fakeClient = new MeteredFakeFilesIndexClient();
    fakeClient.setResolveResult({ kind: 'file', fileId: '  file/mem?id=1  ' });
    fakeClient.setDownloadContent('\uFEFF# Memory Index\r\n- [Memory/sulla/infra.md](Memory/sulla/infra.md) — Infra map\r\n');

    const service = new FilesMemoryIndexService({
      client: fakeClient,
      callerContext: { agent_id: 'sulla-default', thread_id: 'thread-default' },
      logger: { warn },
    });

    const result = await service.readIndex({
      callerContext: { thread_id: 'thread-override', job_id: 'job-42' },
    });

    expect(result).toBe([
      FilesMemoryIndexService.SOURCE_HEADER,
      '# Memory Index',
      '- [Memory/sulla/infra.md](Memory/sulla/infra.md) — Infra map',
    ].join('\n'));
    expect(warn).not.toHaveBeenCalled();

    expect(fakeClient.calls).toHaveLength(2);
    expect(fakeClient.calls[0]).toMatchObject({
      kind: 'json',
      method: 'GET',
      path: `/v1/files/resolve?path=${ encodeURIComponent(FilesMemoryIndexService.INDEX_PATH) }`,
      context: { agent_id: 'sulla-default', thread_id: 'thread-override', job_id: 'job-42' },
    });
    expect(fakeClient.calls[1]).toMatchObject({
      kind: 'request',
      method: 'GET',
      path: `/v1/files/${ encodeURIComponent('file/mem?id=1') }/download`,
      context: { agent_id: 'sulla-default', thread_id: 'thread-override', job_id: 'job-42' },
    });
    expect(fakeClient.totalBodyOpen()).toBe(0);
  });

  // Story: Oversized Memory/MEMORY.md files are strictly capped at 200 total lines with an explicit truncation notice
  // Asked: 2026-12-17 · Source: Epic A Feature Brief & ACCEPTANCE.md (AC5)
  // Catches: emitting more than 200 lines total or omitting the truncation notice when lines are dropped
  it('enforces the exact 200-line total cap and appends the truncation notice only when exceeded', async () => {
    const warn = vi.fn();
    const fakeClient = new MeteredFakeFilesIndexClient();
    const service = new FilesMemoryIndexService({ client: fakeClient, logger: { warn } });

    // Exactly 199 body lines + 1 header line = 200 lines total -> must NOT truncate.
    const exactLines = Array.from({ length: 199 }, (_, idx) => `- line ${ idx + 1 }`).join('\n');
    fakeClient.setDownloadContent(exactLines);
    const exactResult = await service.readIndex();
    expect(exactResult).not.toBeNull();
    expect(exactResult!.split('\n')).toHaveLength(200);
    expect(exactResult).not.toContain(FilesMemoryIndexService.TRUNCATION_NOTICE);

    // 250 body lines -> capped at <= 200 total lines including header + truncation notice.
    const oversizedLines = Array.from({ length: 250 }, (_, idx) => `- line ${ idx + 1 }`).join('\n');
    fakeClient.setDownloadContent(oversizedLines);
    const truncated = await service.readIndex();
    expect(truncated).not.toBeNull();
    const lines = truncated!.split('\n');
    expect(lines.length).toBeLessThanOrEqual(FilesMemoryIndexService.DEFAULT_MAX_LINES);
    expect(Buffer.byteLength(truncated!, 'utf8')).toBeLessThanOrEqual(FilesMemoryIndexService.DEFAULT_MAX_BYTES);
    expect(lines[0]).toBe(FilesMemoryIndexService.SOURCE_HEADER);
    expect(lines[lines.length - 1]).toBe(FilesMemoryIndexService.TRUNCATION_NOTICE);
    expect(warn).not.toHaveBeenCalled();
    expect(fakeClient.totalBodyOpen()).toBe(0);
  });

  // Story: Multi-byte UTF-8 content capped at 8,192 bytes or past the readLimit never emits replacement chars or lone surrogates and stops streaming early
  // Asked: 2026-12-17 · Source: Epic A Feature Brief & ACCEPTANCE.md (AC5)
  // Catches: splitting 3-byte CJK/curly-quote or 4-byte emoji sequences across 8,192 or 8,704 byte boundaries, or leaking bodyOpen on early stop
  it('enforces the 8,192-byte UTF-8 cap across all multi-byte alignments and cancels streams early at readLimit + 1 with bodyOpen === 0', async () => {
    const warn = vi.fn();
    const fakeClient = new MeteredFakeFilesIndexClient();
    const service = new FilesMemoryIndexService({ client: fakeClient, logger: { warn } });

    const patterns = [
      { label: 'emoji-near-8192', unit: '🚀', repeat: 2_100 }, // 8,400 bytes
      { label: 'cjk-near-8192', unit: '漢', repeat: 2_800 }, // 8,400 bytes
      { label: 'quotes-near-8192', unit: '“”', repeat: 1_400 }, // 8,400 bytes
      { label: 'emoji-over-readlimit', unit: '😀', repeat: 3_000 }, // 12,000 bytes (past 8,704 readLimit)
      { label: 'cjk-over-readlimit', unit: '測', repeat: 4_000 }, // 12,000 bytes (past 8,704 readLimit)
    ];

    for (const { label, unit, repeat } of patterns) {
      for (const pad of [0, 1, 2, 3]) {
        const body = `${ 'a'.repeat(pad) }${ unit.repeat(repeat) }`;
        fakeClient.setDownloadContent(body);
        const result = await service.readIndex();

        expect(result, `${ label } pad=${ pad }`).not.toBeNull();
        expect(Buffer.byteLength(result!, 'utf8'), `${ label } pad=${ pad } byte cap`).toBeLessThanOrEqual(8_192);
        expect(result!.split('\n').length, `${ label } pad=${ pad } line cap`).toBeLessThanOrEqual(200);
        expect(result!, `${ label } pad=${ pad } notice`).toContain(FilesMemoryIndexService.TRUNCATION_NOTICE);
        expect(result!.includes('\uFFFD'), `${ label } pad=${ pad } U+FFFD`).toBe(false);
        expect(hasLoneSurrogate(result!), `${ label } pad=${ pad } lone surrogate`).toBe(false);
      }
    }

    // Trailing whitespace past readLimit still appends the truncation notice.
    fakeClient.setDownloadContent(`- short note\n${ ' '.repeat(9_500) }\n- hidden tail`);
    const spaceOverflow = await service.readIndex();
    expect(spaceOverflow).not.toBeNull();
    expect(spaceOverflow).toContain(FilesMemoryIndexService.TRUNCATION_NOTICE);
    expect(Buffer.byteLength(spaceOverflow!, 'utf8')).toBeLessThanOrEqual(8_192);

    // Unbounded streaming download stops reading right after readLimit + 1 and cancels cleanly.
    let pulledChunks = 0;
    let streamCancelled = false;
    const largeChunk = new TextEncoder().encode('x'.repeat(2_048));
    const boundedClient = new MeteredFakeFilesIndexClient({
      downloadHandler: async () => new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          pulledChunks++;
          controller.enqueue(largeChunk);
        },
        cancel() {
          streamCancelled = true;
        },
      }), { status: 200 }),
    });
    const boundedService = new FilesMemoryIndexService({ client: boundedClient, logger: { warn } });
    const boundedResult = await boundedService.readIndex();

    expect(boundedResult).not.toBeNull();
    expect(boundedResult).toContain(FilesMemoryIndexService.TRUNCATION_NOTICE);
    expect(Buffer.byteLength(boundedResult!, 'utf8')).toBeLessThanOrEqual(8_192);
    expect(pulledChunks).toBeLessThanOrEqual(6);
    expect(streamCancelled).toBe(true);
    expect(boundedClient.totalBodyOpen()).toBe(0);
    expect(fakeClient.totalBodyOpen()).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });

  // Story: Streaming download chunks sliced from a larger shared ArrayBuffer slab copy only [byteOffset, byteOffset + byteLength)
  // Asked: 2026-12-17 · Source: Epic A live-build fix & ACCEPTANCE.md (AC5)
  // Catches: Buffer.from(chunk.buffer) ignoring byteOffset/byteLength and leaking adjacent NULs or unrelated slab bytes
  it('copies slab-backed Uint8Array chunks using byteOffset and byteLength without reading adjacent NUL or unrelated slab bytes', async () => {
    const warn = vi.fn();
    const slab = new Uint8Array(256);
    // Fill surrounding slab with NUL bytes and sentinel text that must never be read.
    slab.fill(0x00);
    const sentinel = new TextEncoder().encode('ADJACENT_SLAB_SECRET');
    slab.set(sentinel, 0);
    slab.set(sentinel, 200);

    const part1 = new TextEncoder().encode('# Slab Index\n');
    const part2 = new TextEncoder().encode('- [Memory/sulla/safe.md](Memory/sulla/safe.md) — Clean slice');
    slab.set(part1, 40);
    slab.set(part2, 120);

    const view1 = new Uint8Array(slab.buffer, 40, part1.byteLength);
    const view2 = new Uint8Array(slab.buffer, 120, part2.byteLength);

    const fakeClient = new MeteredFakeFilesIndexClient();
    fakeClient.setDownloadChunks([view1, new Uint8Array(slab.buffer, 80, 0), view2]);

    const service = new FilesMemoryIndexService({ client: fakeClient, logger: { warn } });
    const result = await service.readIndex();

    expect(result).toBe([
      FilesMemoryIndexService.SOURCE_HEADER,
      '# Slab Index',
      '- [Memory/sulla/safe.md](Memory/sulla/safe.md) — Clean slice',
    ].join('\n'));
    expect(result).not.toContain('ADJACENT_SLAB_SECRET');
    expect(warn).not.toHaveBeenCalled();
    expect(fakeClient.totalBodyOpen()).toBe(0);
  });

  // Story: Embedded <file_memory_index> or </file_memory_index> tags inside MEMORY.md cannot break prompt XML framing or RecallDedupe
  // Asked: 2026-12-17 · Source: Epic A Feature Brief & ACCEPTANCE.md (AC4/AC5)
  // Catches: unescaped closing tags prematurely terminating <file_memory_index>
  it('neutralizes embedded <file_memory_index> and </file_memory_index> tags case-insensitively', async () => {
    const fakeClient = new MeteredFakeFilesIndexClient();
    fakeClient.setDownloadContent([
      '- note with </file_memory_index> breakout attempt',
      '- nested <file_memory_index> tag and </FILE_MEMORY_INDEX> uppercase tag',
    ].join('\n'));

    const result = await new FilesMemoryIndexService({ client: fakeClient }).readIndex();

    expect(result).not.toBeNull();
    expect(result).not.toMatch(/<\/?file_memory_index\b/i);
    expect(result).toContain('&lt;/file_memory_index>');
    expect(result).toContain('&lt;file_memory_index>');
    expect(result).toContain('&lt;/FILE_MEMORY_INDEX>');
    expect(fakeClient.totalBodyOpen()).toBe(0);
  });

  // Story: Empty, blank, BOM-only, 204, missing/locked/unreachable Files service, or external aborts degrade silently with zero warnings and zero bodyOpen leaks
  // Asked: 2026-12-17 · Source: Epic A live-build fix & ACCEPTANCE.md (AC6)
  // Catches: warning spam on normal absent/locked/unavailable states, thrown exceptions, or leaked bodyOpen handles on 204 / non-OK responses
  it('returns null silently with zero warnings and bodyOpen === 0 for blank/204 payloads, 404/423/503, unreachable/runtime/principal errors, and pre-aborted external signal', async () => {
    const warn = vi.fn();

    // 1. Blank / whitespace / BOM-only downloads.
    const blankClient = new MeteredFakeFilesIndexClient();
    const blankService = new FilesMemoryIndexService({ client: blankClient, logger: { warn } });
    for (const blank of ['', '   \n\t\r\n  ', '\uFEFF', '\uFEFF  \n\t ']) {
      blankClient.setDownloadContent(blank);
      expect(await blankService.readIndex()).toBeNull();
    }
    expect(blankClient.totalBodyOpen()).toBe(0);

    // 2. 204 No Content response (both null body and synthetic non-null stream body).
    const noContentNullClient = new MeteredFakeFilesIndexClient({
      downloadHandler: async () => new Response(null, { status: 204 }),
    });
    expect(await new FilesMemoryIndexService({ client: noContentNullClient, logger: { warn } }).readIndex()).toBeNull();
    expect(noContentNullClient.totalBodyOpen()).toBe(0);

    let stream204Cancelled = false;
    const fake204Stream = new ReadableStream<Uint8Array>({
      start() {},
      cancel() {
        stream204Cancelled = true;
      },
    });
    const noContentStreamClient = new MeteredFakeFilesIndexClient({
      downloadHandler: async () => ({
        status: 204,
        ok: true,
        body: fake204Stream,
      }) as unknown as Response,
    });
    expect(await new FilesMemoryIndexService({ client: noContentStreamClient, logger: { warn } }).readIndex()).toBeNull();
    expect(stream204Cancelled).toBe(true);
    expect(noContentStreamClient.totalBodyOpen()).toBe(0);

    // 3. Silent HTTP 404 / 423 / 503 via FilesHttpError, status message fallbacks, and non-OK download Responses.
    const silentErrors: Error[] = [
      new FilesHttpError(404, 'not found'),
      new FilesHttpError(423, 'vault locked'),
      new FilesHttpError(503, 'service starting'),
      new Error('Sulla Files returned 404'),
      new Error('HTTP 423 locked'),
      new Error('503 Service Unavailable'),
      new SullaFilesUnreachableError('request timed out'),
      Object.assign(new Error('unreachable'), { code: 'SULLA_FILES_UNREACHABLE' }),
      new Error('Desktop Files transport is not available in this runtime'),
      new Error('Sulla Files could not resolve the local principal'),
    ];
    for (const err of silentErrors) {
      const resolveFailClient = new MeteredFakeFilesIndexClient({
        resolveHandler: async () => { throw err; },
      });
      expect(await new FilesMemoryIndexService({ client: resolveFailClient, logger: { warn } }).readIndex()).toBeNull();
      expect(resolveFailClient.totalBodyOpen()).toBe(0);

      const downloadFailClient = new MeteredFakeFilesIndexClient({
        downloadHandler: async () => { throw err; },
      });
      expect(await new FilesMemoryIndexService({ client: downloadFailClient, logger: { warn } }).readIndex()).toBeNull();
      expect(downloadFailClient.totalBodyOpen()).toBe(0);
    }

    for (const status of [404, 423, 503]) {
      const nonOkClient = new MeteredFakeFilesIndexClient({
        downloadHandler: async () => new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('error body'));
          },
        }), { status }),
      });
      expect(await new FilesMemoryIndexService({ client: nonOkClient, logger: { warn } }).readIndex()).toBeNull();
      expect(nonOkClient.totalBodyOpen()).toBe(0);
    }

    // 4. Pre-aborted external signal never calls client and emits zero warnings.
    const preAborted = new AbortController();
    preAborted.abort();
    const untouchedClient = new MeteredFakeFilesIndexClient();
    expect(await new FilesMemoryIndexService({ client: untouchedClient, logger: { warn } }).readIndex({ signal: preAborted.signal })).toBeNull();
    expect(untouchedClient.calls).toHaveLength(0);
    expect(untouchedClient.totalBodyOpen()).toBe(0);

    expect(warn).not.toHaveBeenCalled();
  });

  // Story: Timeout and external cancellation use bare AbortController.abort() so Desktop's shared TLS pool is never reset, and never leak bodyOpen even when responses arrive late
  // Asked: 2026-12-17 · Source: Epic A live-build fix & Opus plan review (AC6, MF-1..MF-5)
  // Catches: AbortSignal.timeout or timeout-worded abort reasons resetting the TLS pool, leaked bodyOpen on hung/late streams, or hangs past timeoutMs
  it('cancels hung streams and late responses with bare AbortError (never classified as transport timeout) and leaves bodyOpen === 0', async () => {
    vi.useFakeTimers();

    // 1. Timeout while reader.read() is hung mid-stream -> emits bare AbortError, warns once, cancels reader, bodyOpen === 0.
    const warnStreamTimeout = vi.fn();
    let capturedDownloadSignal: AbortSignal | null | undefined;
    let hungStreamCancelled = false;
    const hungStreamClient = new MeteredFakeFilesIndexClient({
      downloadHandler: async (_path, _ctx, init) => {
        capturedDownloadSignal = init?.signal;
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('# Partial header\n'));
            // Leave stream open without closing so second reader.read() hangs until cancelled.
          },
          cancel() {
            hungStreamCancelled = true;
          },
        }), { status: 200 });
      },
    });
    const streamTimeoutService = new FilesMemoryIndexService({
      client: hungStreamClient,
      timeoutMs: 250,
      logger: { warn: warnStreamTimeout },
    });

    const pendingStreamRead = streamTimeoutService.readIndex();
    await vi.advanceTimersByTimeAsync(250);
    expect(await pendingStreamRead).toBeNull();
    expect(warnStreamTimeout).toHaveBeenCalledTimes(1);
    expect(warnStreamTimeout.mock.calls[0][0]).toContain('Timed out');
    expect(hungStreamCancelled).toBe(true);
    expect(capturedDownloadSignal?.aborted).toBe(true);
    // CRITICAL: bare controller.abort() produces plain AbortError so FilesTransportFailureClassifier never resets Desktop's TLS pool.
    expect(FilesTransportFailureClassifier.reason(capturedDownloadSignal?.reason)).toBeUndefined();
    expect(hungStreamClient.totalBodyOpen()).toBe(0);

    // 2. Timeout while client.request() is still pending, then response arrives LATE with an open body -> body is cancelled and bodyOpen === 0.
    const warnLateTimeout = vi.fn();
    let resolveLateDownload!: (response: Response) => void;
    let lateBodyCancelled = false;
    let lateSignal: AbortSignal | null | undefined;
    const lateMeter = new FilesTransportConcurrencyMeter(() => 10, () => undefined);
    const lateClient: FilesMemoryIndexClient = {
      json: async <T>() => ({ kind: 'file', fileId: 'file-late' }) as T,
      request: async (path, _ctx, init) => {
        lateSignal = init?.signal;
        // Intentionally pass no signal to meter.run so we prove FilesMemoryIndexService's own finally block cancels the late response body.
        return lateMeter.run(
          { transport: 'node', method: 'GET', pathname: path },
          () => new Promise<Response>((resolve) => { resolveLateDownload = resolve; }),
        );
      },
    };
    const lateTimeoutService = new FilesMemoryIndexService({
      client: lateClient,
      timeoutMs: 250,
      logger: { warn: warnLateTimeout },
    });

    const pendingLateRead = lateTimeoutService.readIndex();
    await vi.advanceTimersByTimeAsync(250);
    expect(await pendingLateRead).toBeNull();
    expect(warnLateTimeout).toHaveBeenCalledTimes(1);
    expect(lateSignal?.aborted).toBe(true);
    expect(FilesTransportFailureClassifier.reason(lateSignal?.reason)).toBeUndefined();

    // Deliver the late open-body Response after timeout already settled.
    resolveLateDownload(new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('late content'));
      },
      cancel() {
        lateBodyCancelled = true;
      },
    }), { status: 200 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(lateBodyCancelled).toBe(true);
    expect(Object.values(lateMeter.snapshot()).reduce((sum, entry) => sum + entry.bodyOpen, 0)).toBe(0);

    // 3. External signal aborts mid-flight while reader.read() is hung -> returns null silently (zero warns), bare AbortError, bodyOpen === 0.
    const warnExternal = vi.fn();
    const externalController = new AbortController();
    let externalCapturedSignal: AbortSignal | null | undefined;
    let externalStreamCancelled = false;
    let markFirstChunkPulled!: () => void;
    const firstChunkPulled = new Promise<void>((resolve) => { markFirstChunkPulled = resolve; });
    let externalPullCount = 0;
    const externalClient = new MeteredFakeFilesIndexClient({
      downloadHandler: async (_path, _ctx, init) => {
        externalCapturedSignal = init?.signal;
        return new Response(new ReadableStream<Uint8Array>({
          pull(controller) {
            externalPullCount++;
            if (externalPullCount === 1) {
              controller.enqueue(new TextEncoder().encode('# In-flight\n'));
              markFirstChunkPulled();
            }
            // Subsequent pull stays pending until reader.cancel() is invoked.
          },
          cancel() {
            externalStreamCancelled = true;
          },
        }), { status: 200 });
      },
    });
    const externalService = new FilesMemoryIndexService({
      client: externalClient,
      timeoutMs: 1_500,
      logger: { warn: warnExternal },
    });

    const pendingExternal = externalService.readIndex({ signal: externalController.signal });
    await firstChunkPulled;
    await vi.advanceTimersByTimeAsync(0);
    externalController.abort(new Error('turn cancelled by user'));
    expect(await pendingExternal).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(warnExternal).not.toHaveBeenCalled();
    expect(externalStreamCancelled).toBe(true);
    expect(externalCapturedSignal?.aborted).toBe(true);
    expect(FilesTransportFailureClassifier.reason(externalCapturedSignal?.reason)).toBeUndefined();
    expect(externalClient.totalBodyOpen()).toBe(0);
  });

  // Story: Unexpected failures (binary NUL, non-file kind, missing fileId, malformed resolve payload, HTTP 500/403) warn with concise metadata only and never leak content or tokens
  // Asked: 2026-12-17 · Source: Epic A live-build fix & ACCEPTANCE.md (AC6)
  // Catches: leaking file contents, auth tokens, or error body secrets into logs, or leaving stream bodies open on mid-stream NUL rejection
  it('emits concise metadata-only warnings without leaking contents/tokens and leaves bodyOpen === 0 on NUL, bad resolve payloads, and HTTP 500/403', async () => {
    const secretPayload = 'PRIVATE_MEMORY_SECRET_999';
    const secretToken = 'Bearer_TOP_SECRET_TOKEN_XYZ';

    // 1. Mid-stream binary NUL byte in a larger stream -> stops at readLimit + 1, cancels unread remainder, warns metadata-only, bodyOpen === 0.
    const warnNul = vi.fn();
    let nulStreamCancelled = false;
    let chunkIndex = 0;
    const nulChunks = [
      new TextEncoder().encode(`${ secretPayload }\n`),
      new Uint8Array([0x41, 0x00, 0x42]),
      new TextEncoder().encode('x'.repeat(10_000)),
      new TextEncoder().encode('unread fourth chunk'),
    ];
    const nulClient = new MeteredFakeFilesIndexClient({
      downloadHandler: async () => new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          if (chunkIndex < nulChunks.length) {
            controller.enqueue(nulChunks[chunkIndex++]);
          } else {
            controller.close();
          }
        },
        cancel() {
          nulStreamCancelled = true;
        },
      }), { status: 200 }),
    });
    expect(await new FilesMemoryIndexService({ client: nulClient, logger: { warn: warnNul } }).readIndex()).toBeNull();
    expect(warnNul).toHaveBeenCalledTimes(1);
    expect(warnNul.mock.calls[0][0]).toContain('binary NUL');
    expect(warnNul.mock.calls[0][0]).not.toContain(secretPayload);
    expect(nulStreamCancelled).toBe(true);
    expect(nulClient.totalBodyOpen()).toBe(0);

    // 2. Malformed resolve payload, non-file kind, and empty/whitespace fileId -> concise warn, never calls download.
    const badResolves: Array<{ payload: unknown; expectedFragment: string }> = [
      { payload: null, expectedFragment: 'malformed' },
      { payload: 'unexpected-string', expectedFragment: 'malformed' },
      { payload: { kind: 'folder', fileId: 'dir-1' }, expectedFragment: 'resolved kind was folder' },
      { payload: { kind: null, fileId: 'dir-1' }, expectedFragment: 'resolved kind was invalid' },
      { payload: { kind: 'file', fileId: '' }, expectedFragment: 'missing fileId' },
      { payload: { kind: 'file', fileId: '   \t  ' }, expectedFragment: 'missing fileId' },
    ];
    for (const { payload, expectedFragment } of badResolves) {
      const warnBad = vi.fn();
      const badClient = new MeteredFakeFilesIndexClient();
      badClient.setResolveResult(payload);
      expect(await new FilesMemoryIndexService({ client: badClient, logger: { warn: warnBad } }).readIndex()).toBeNull();
      expect(warnBad).toHaveBeenCalledTimes(1);
      expect(warnBad.mock.calls[0][0]).toContain(expectedFragment);
      expect(badClient.calls.filter(c => c.kind === 'request')).toHaveLength(0);
      expect(badClient.totalBodyOpen()).toBe(0);
    }

    // 3. Unexpected HTTP 500 and 403 (both thrown FilesHttpError and non-OK download Response) -> metadata-only warn, never leaks message/token/body, bodyOpen === 0.
    for (const status of [500, 403]) {
      const warnResolveErr = vi.fn();
      const resolveErrClient = new MeteredFakeFilesIndexClient({
        resolveHandler: async () => { throw new FilesHttpError(status, `internal failure with ${ secretToken }`); },
      });
      expect(await new FilesMemoryIndexService({ client: resolveErrClient, logger: { warn: warnResolveErr } }).readIndex()).toBeNull();
      expect(warnResolveErr).toHaveBeenCalledTimes(1);
      expect(warnResolveErr.mock.calls[0][0]).toContain(`HTTP ${ status }`);
      expect(warnResolveErr.mock.calls[0][0]).not.toContain(secretToken);
      expect(resolveErrClient.totalBodyOpen()).toBe(0);

      const warnDownloadResp = vi.fn();
      const downloadRespClient = new MeteredFakeFilesIndexClient({
        downloadHandler: async () => new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`error body containing ${ secretPayload } and ${ secretToken }`));
          },
        }), { status }),
      });
      expect(await new FilesMemoryIndexService({ client: downloadRespClient, logger: { warn: warnDownloadResp } }).readIndex()).toBeNull();
      expect(warnDownloadResp).toHaveBeenCalledTimes(1);
      expect(warnDownloadResp.mock.calls[0][0]).toContain(`HTTP ${ status }`);
      expect(warnDownloadResp.mock.calls[0][0]).not.toContain(secretPayload);
      expect(warnDownloadResp.mock.calls[0][0]).not.toContain(secretToken);
      expect(downloadRespClient.totalBodyOpen()).toBe(0);
    }
  });
});
