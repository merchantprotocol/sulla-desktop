// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  filesContainerJson,
  filesContainerRequest,
  FilesHttpError,
  type FilesCallerContext,
} from '../files/containerClient';
import { SullaFilesUnreachableError } from '../files/desktopFilesTransport';

export interface FilesMemoryIndexClient {
  json<T>(path: string, context: FilesCallerContext, init?: RequestInit): Promise<T>;
  request(path: string, context: FilesCallerContext, init?: RequestInit): Promise<Response>;
}

export interface FilesMemoryIndexReadOptions {
  callerContext?: FilesCallerContext;
  signal?: AbortSignal;
}

export interface FilesMemoryIndexPort {
  readIndex(options?: FilesMemoryIndexReadOptions): Promise<string | null>;
}

export interface FilesMemoryIndexLogger {
  warn(message: string): void;
}

export interface FilesMemoryIndexServiceOptions {
  client?: FilesMemoryIndexClient;
  callerContext?: FilesCallerContext;
  timeoutMs?: number;
  maxLines?: number;
  maxBytes?: number;
  logger?: FilesMemoryIndexLogger;
}

interface FilesResolveResponse {
  kind?: unknown;
  fileId?: unknown;
}

interface ReadAttemptState {
  timedOut: boolean;
  reader?: ReadableStreamDefaultReader<Uint8Array>;
}

/**
 * Safely reads and caps `/mnt/sulla-files/Memory/MEMORY.md` directly from
 * Sulla's managed Files service for per-turn prompt injection. Always
 * read-only, stream-bounded, UTF-8 boundary-safe, leak-free on cancellation,
 * and bounded by both line and byte caps.
 */
export class FilesMemoryIndexService implements FilesMemoryIndexPort {
  static readonly DEFAULT_TIMEOUT_MS = 1_500;
  static readonly DEFAULT_MAX_LINES = 200;
  static readonly DEFAULT_MAX_BYTES = 8_192;
  static readonly READ_OVERHEAD_BYTES = 512;
  static readonly INDEX_PATH = '/mnt/sulla-files/Memory/MEMORY.md';
  static readonly SOURCE_HEADER = 'Source: /mnt/sulla-files/Memory/MEMORY.md';
  static readonly TRUNCATION_NOTICE =
    '[Truncated: Memory/MEMORY.md exceeded the 200-line / 8 KB limit. Prune stale entries or move details into linked topic files under Memory/.]';

  private static readonly INDEX_TAG_RE = /<(\/?file_memory_index\b)/gi;

  private static readonly SILENT_HTTP_STATUSES: ReadonlySet<number> = new Set([
    404,
    423,
    503,
  ]);

  private static readonly SILENT_ERROR_MESSAGES: readonly string[] = [
    'Desktop Files transport is not available in this runtime',
    'Sulla Files could not resolve the local principal',
  ];

  private static readonly SILENT_STATUS_MESSAGE_RE =
    /\b(?:Sulla Files returned|HTTP|status)\s+(?:404|423|503)\b|^(?:404|423|503)\b/i;

  private readonly client: FilesMemoryIndexClient;
  private readonly defaultCallerContext?: FilesCallerContext;
  private readonly timeoutMs: number;
  private readonly maxLines: number;
  private readonly maxBytes: number;
  private readonly logger: FilesMemoryIndexLogger;

  constructor(options: FilesMemoryIndexServiceOptions = {}) {
    this.client = options.client ?? FilesMemoryIndexService.createDefaultClient();
    this.defaultCallerContext = options.callerContext;
    this.timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : FilesMemoryIndexService.DEFAULT_TIMEOUT_MS;
    this.maxLines = typeof options.maxLines === 'number' && Number.isFinite(options.maxLines) && options.maxLines > 0
      ? Math.floor(options.maxLines)
      : FilesMemoryIndexService.DEFAULT_MAX_LINES;
    this.maxBytes = typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : FilesMemoryIndexService.DEFAULT_MAX_BYTES;
    this.logger = options.logger ?? console;
  }

  async readIndex(options?: FilesMemoryIndexReadOptions): Promise<string | null> {
    const externalSignal = options?.signal;
    if (externalSignal?.aborted) return null;

    const callerContext = this.resolveCallerContext(options?.callerContext);
    const controller = new AbortController();
    const attempt: ReadAttemptState = { timedOut: false };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onExternalAbort: (() => void) | undefined;

    const abortPromise = externalSignal
      ? new Promise<null>((resolve) => {
        onExternalAbort = () => {
          // Bare abort() emits a plain AbortError so FilesTransportFailureClassifier
          // never treats caller cancellation as a transport timeout or resets Desktop's TLS pool.
          controller.abort();
          void attempt.reader?.cancel().catch(() => undefined);
          resolve(null);
        };
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      })
      : undefined;

    if (externalSignal?.aborted) {
      if (onExternalAbort) externalSignal.removeEventListener('abort', onExternalAbort);
      return null;
    }

    const workPromise = this.readIndexInternal(attempt, callerContext, controller.signal, externalSignal).catch((error) => {
      if (this.shouldIgnoreError(error, attempt, externalSignal)) return null;
      this.warn(`Unexpected error reading Memory/MEMORY.md (${ FilesMemoryIndexService.describeError(error) }).`);
      return null;
    });

    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        attempt.timedOut = true;
        // Bare abort() only — never a timeout signal or timeout-worded reason —
        // so sullaFilesTls.ts does not tear down Desktop's shared undici pool.
        controller.abort();
        void attempt.reader?.cancel().catch(() => undefined);
        this.warn(`Timed out reading Memory/MEMORY.md after ${ this.timeoutMs }ms.`);
        resolve(null);
      }, this.timeoutMs);
      timer.unref?.();
    });

    const contenders: Promise<string | null>[] = abortPromise
      ? [workPromise, timeoutPromise, abortPromise]
      : [workPromise, timeoutPromise];

    try {
      return await Promise.race(contenders);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (externalSignal && onExternalAbort) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  private async readIndexInternal(
    attempt: ReadAttemptState,
    callerContext: FilesCallerContext,
    signal: AbortSignal,
    externalSignal?: AbortSignal,
  ): Promise<string | null> {
    const resolveEndpoint = `/v1/files/resolve?path=${ encodeURIComponent(FilesMemoryIndexService.INDEX_PATH) }`;
    let resolved: FilesResolveResponse;
    try {
      resolved = await this.client.json<FilesResolveResponse>(resolveEndpoint, callerContext, {
        method: 'GET',
        signal,
      });
    } catch (error) {
      if (this.shouldIgnoreError(error, attempt, externalSignal)) return null;
      this.warn(`Failed to resolve Memory/MEMORY.md (${ FilesMemoryIndexService.describeError(error) }).`);
      return null;
    }
    if (attempt.timedOut || externalSignal?.aborted) return null;

    if (!resolved || typeof resolved !== 'object') {
      this.warn('Rejected Memory/MEMORY.md: resolve response was malformed.');
      return null;
    }
    if (resolved.kind !== 'file') {
      const kindLabel = typeof resolved.kind === 'string' && resolved.kind.trim()
        ? resolved.kind.trim().slice(0, 32)
        : 'invalid';
      this.warn(`Rejected Memory/MEMORY.md: resolved kind was ${ kindLabel }.`);
      return null;
    }
    const fileId = typeof resolved.fileId === 'string' ? resolved.fileId.trim() : '';
    if (!fileId) {
      this.warn('Rejected Memory/MEMORY.md: resolve response missing fileId.');
      return null;
    }

    const downloadEndpoint = `/v1/files/${ encodeURIComponent(fileId) }/download`;
    let response: Response;
    try {
      response = await this.client.request(downloadEndpoint, callerContext, {
        method: 'GET',
        signal,
      });
    } catch (error) {
      if (this.shouldIgnoreError(error, attempt, externalSignal)) return null;
      this.warn(`Failed to download Memory/MEMORY.md (${ FilesMemoryIndexService.describeError(error) }).`);
      return null;
    }

    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      if (attempt.timedOut || externalSignal?.aborted) return null;
      if (response.status === 204) return null;
      if (response.ok === false) {
        if (FilesMemoryIndexService.SILENT_HTTP_STATUSES.has(response.status)) return null;
        this.warn(`Failed to download Memory/MEMORY.md (HTTP ${ response.status }).`);
        return null;
      }
      if (!response.body) return null;

      // Bounded stream read with +1 sentinel byte to detect read-limit overflow.
      const readLimit = this.maxBytes + Math.max(FilesMemoryIndexService.READ_OVERHEAD_BYTES, this.maxLines + 4);
      const buf = Buffer.alloc(readLimit + 1);
      let offset = 0;

      reader = response.body.getReader();
      attempt.reader = reader;
      while (offset < buf.length) {
        if (attempt.timedOut || externalSignal?.aborted) return null;
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await reader.read();
        } catch (error) {
          if (this.shouldIgnoreError(error, attempt, externalSignal)) return null;
          this.warn(`Failed reading Memory/MEMORY.md (${ FilesMemoryIndexService.describeError(error) }).`);
          return null;
        }
        if (attempt.timedOut || externalSignal?.aborted) return null;
        if (chunk.done) break;
        const value = chunk.value;
        if (!value || value.byteLength === 0) continue;
        const bytesToCopy = Math.min(value.byteLength, buf.length - offset);
        Buffer.from(value.buffer, value.byteOffset, value.byteLength).copy(buf, offset, 0, bytesToCopy);
        offset += bytesToCopy;
      }

      const readSlice = buf.subarray(0, offset);
      if (readSlice.includes(0)) {
        this.warn('Rejected Memory/MEMORY.md: binary NUL byte detected.');
        return null;
      }

      const exceededReadLimit = offset > readLimit;
      let raw: Buffer = exceededReadLimit ? readSlice.subarray(0, readLimit) : readSlice;
      if (exceededReadLimit) {
        raw = FilesMemoryIndexService.trimIncompleteTrailingUtf8(raw);
      }

      return this.formatPayload(raw.toString('utf8'), exceededReadLimit);
    } finally {
      attempt.reader = undefined;
      if (reader) {
        // Cancel BEFORE releaseLock() so FilesTransportConcurrencyMeter observes
        // reader.cancel() settling and decrements bodyOpen cleanly.
        await reader.cancel().catch(() => undefined);
        try {
          reader.releaseLock();
        } catch {
          // Ignore lock release errors after cancellation.
        }
      } else {
        await response.body?.cancel().catch(() => undefined);
      }
    }
  }

  private formatPayload(decoded: string, exceededReadLimit: boolean): string | null {
    const withoutBom = decoded.startsWith('\uFEFF') ? decoded.slice(1) : decoded;
    const normalized = withoutBom.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    if (!normalized.trim()) return null;

    // Neutralize embedded <file_memory_index> tags before applying line/byte caps
    // so content cannot break XML framing or RecallDedupe's non-greedy regex.
    const sanitized = normalized
      .trimEnd()
      .replace(FilesMemoryIndexService.INDEX_TAG_RE, '&lt;$1');

    const header = FilesMemoryIndexService.SOURCE_HEADER;
    const notice = FilesMemoryIndexService.TRUNCATION_NOTICE;
    const candidate = `${ header }\n${ sanitized }`;
    const candidateLines = candidate.split('\n').length;
    const candidateBytes = Buffer.byteLength(candidate, 'utf8');

    if (!exceededReadLimit && candidateLines <= this.maxLines && candidateBytes <= this.maxBytes) {
      return candidate;
    }

    const maxBodyLines = Math.max(0, this.maxLines - 2);
    const headerPrefixBytes = Buffer.byteLength(`${ header }\n`, 'utf8');
    const noticeSuffixBytes = Buffer.byteLength(`\n${ notice }`, 'utf8');
    const maxBodyBytes = Math.max(0, this.maxBytes - headerPrefixBytes - noticeSuffixBytes);

    let truncatedBody = '';
    if (maxBodyLines > 0 && maxBodyBytes > 0) {
      const lineCapped = sanitized.split('\n').slice(0, maxBodyLines).join('\n');
      const bodyBuffer = Buffer.from(lineCapped, 'utf8');
      if (bodyBuffer.length <= maxBodyBytes) {
        truncatedBody = lineCapped;
      } else {
        truncatedBody = FilesMemoryIndexService
          .trimIncompleteTrailingUtf8(bodyBuffer.subarray(0, maxBodyBytes))
          .toString('utf8');
      }
      truncatedBody = truncatedBody.replace(/\n+$/, '');
    }

    const assembled = truncatedBody.length > 0
      ? `${ header }\n${ truncatedBody }\n${ notice }`
      : `${ header }\n${ notice }`;

    return this.enforceHardCap(assembled);
  }

  /** Guarantees total line and UTF-8 byte caps even under artificially small test limits. */
  private enforceHardCap(payload: string): string {
    let result = payload;
    const lines = result.split('\n');
    if (lines.length > this.maxLines) {
      result = lines.slice(0, this.maxLines).join('\n');
    }
    const buf = Buffer.from(result, 'utf8');
    if (buf.length > this.maxBytes) {
      result = FilesMemoryIndexService
        .trimIncompleteTrailingUtf8(buf.subarray(0, this.maxBytes))
        .toString('utf8');
    }
    return result;
  }

  private resolveCallerContext(override?: FilesCallerContext): FilesCallerContext {
    if (override) {
      return this.defaultCallerContext
        ? { ...this.defaultCallerContext, ...override }
        : override;
    }
    return this.defaultCallerContext ?? {};
  }

  private shouldIgnoreError(
    error: unknown,
    attempt: ReadAttemptState,
    externalSignal?: AbortSignal,
  ): boolean {
    if (attempt.timedOut) return true;
    if (externalSignal?.aborted && !attempt.timedOut) return true;
    if (error instanceof FilesHttpError) {
      return FilesMemoryIndexService.SILENT_HTTP_STATUSES.has(error.status);
    }
    const status = FilesMemoryIndexService.httpStatus(error);
    if (status !== undefined) {
      return FilesMemoryIndexService.SILENT_HTTP_STATUSES.has(status);
    }
    if (error instanceof SullaFilesUnreachableError) return true;
    if (error && typeof error === 'object') {
      const record = error as { name?: unknown; code?: unknown };
      if (record.name === 'SullaFilesUnreachableError' || record.code === 'SULLA_FILES_UNREACHABLE') {
        return true;
      }
    }
    const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
    if (message) {
      if (FilesMemoryIndexService.SILENT_ERROR_MESSAGES.some((phrase) => message.includes(phrase))) {
        return true;
      }
      if (FilesMemoryIndexService.SILENT_STATUS_MESSAGE_RE.test(message)) {
        return true;
      }
    }
    return false;
  }

  private warn(message: string): void {
    this.logger.warn(`[FilesMemoryIndexService] ${ message }`);
  }

  private static createDefaultClient(): FilesMemoryIndexClient {
    return {
      json: filesContainerJson,
      request: filesContainerRequest,
    };
  }

  private static trimIncompleteTrailingUtf8(buf: Buffer): Buffer {
    if (buf.length === 0) return buf;
    let leadIndex = buf.length - 1;
    let continuationCount = 0;
    while (leadIndex >= 0 && (buf[leadIndex] & 0xc0) === 0x80 && continuationCount < 3) {
      leadIndex--;
      continuationCount++;
    }
    if (leadIndex < 0) return buf.subarray(0, 0);

    const expectedLength = FilesMemoryIndexService.utf8SequenceLength(buf[leadIndex]);
    if (expectedLength === 0) return buf;

    const availableLength = buf.length - leadIndex;
    return availableLength < expectedLength ? buf.subarray(0, leadIndex) : buf;
  }

  private static utf8SequenceLength(leadByte: number): number {
    if ((leadByte & 0x80) === 0x00) return 1;
    if ((leadByte & 0xe0) === 0xc0) return 2;
    if ((leadByte & 0xf0) === 0xe0) return 3;
    if ((leadByte & 0xf8) === 0xf0) return 4;
    return 0;
  }

  private static httpStatus(error: unknown): number | undefined {
    if (error instanceof FilesHttpError) return error.status;
    if (error && typeof error === 'object' && 'status' in error) {
      const status = (error as { status?: unknown }).status;
      if (typeof status === 'number' && Number.isFinite(status)) return status;
    }
    return undefined;
  }

  private static rawErrorCode(error: unknown): string | undefined {
    if (error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string') {
      return (error as { code: string }).code;
    }
    return undefined;
  }

  /** Concise metadata-only error descriptor; never logs file contents, messages, or tokens. */
  private static describeError(error: unknown): string {
    const status = FilesMemoryIndexService.httpStatus(error);
    if (status !== undefined) return `HTTP ${ status }`;
    const code = FilesMemoryIndexService.rawErrorCode(error);
    if (code) return code;
    if (error instanceof Error && error.name) return error.name;
    return 'unknown';
  }
}
