// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface SSEEvent {
  event?: string;
  data:   string;
}

/**
 * Reads and parses a provider SSE body without inferring liveness from silence.
 * A caller abort ends the stream quietly: events already received are kept (the
 * caller keeps its partial text) and the pending body read is cancelled so the
 * reader is never left locked waiting on a provider that will not answer.
 */
export class SSEStreamReader {
  async *read(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<SSEEvent> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let cancelled = false;

    try {
      while (true) {
        if (signal?.aborted) {
          cancelled = true;
          break;
        }

        const chunk = await this.readChunk(reader, signal);
        if (chunk === 'aborted') {
          cancelled = true;
          break;
        }
        if (chunk.done) break;

        buffer += decoder.decode(chunk.value, { stream: true });
        const parts = buffer.split('\n\n');
        buffer = parts.pop()!;

        for (const part of parts) {
          const parsed = this.parseBlock(part.trim());
          if (parsed) yield parsed;
        }
      }

      buffer += decoder.decode();
      const parsed = this.parseBlock(buffer.trim());
      if (parsed) yield parsed;
    } finally {
      if (cancelled) {
        // Cancellation resolves a pending reader.read(); don't wait on its promise.
        void reader.cancel(signal?.reason).catch(() => undefined);
      }
      try { reader.releaseLock() } catch { /* cancellation may still be resolving a pending read */ }
    }
  }

  /** The next chunk, or 'aborted' when the caller stops first (or the body read fails because of that stop). */
  private async readChunk(reader: ReadableStreamDefaultReader<Uint8Array>, signal?: AbortSignal): Promise<ReadableStreamReadResult<Uint8Array> | 'aborted'> {
    if (!signal) return reader.read();
    let abortHandler: (() => void) | undefined;
    const aborted = new Promise<'aborted'>(resolve => {
      abortHandler = () => resolve('aborted');
      signal.addEventListener('abort', abortHandler, { once: true });
      if (signal.aborted) abortHandler();
    });

    try {
      return await Promise.race([reader.read(), aborted]);
    } catch (error) {
      // A fetch sharing the caller's signal errors its body on abort; that is the same stop.
      if (signal.aborted) return 'aborted';
      throw error;
    } finally {
      if (abortHandler) signal.removeEventListener('abort', abortHandler);
    }
  }

  private parseBlock(block: string): SSEEvent | null {
    if (!block) return null;
    let event: string | undefined;
    const dataLines: string[] = [];

    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data: ')) dataLines.push(line.slice(6));
      else if (line.startsWith('data:')) dataLines.push(line.slice(5));
      // Ignore id:, retry:, and comment lines (starting with :).
    }

    if (dataLines.length === 0) return null;
    return { event, data: dataLines.join('\n').trim() };
  }
}

/** Compatibility entry point used by provider parsers. */
export function readSSEEvents(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<SSEEvent> {
  return new SSEStreamReader().read(body, signal);
}
