// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ServerResponse } from 'node:http';

import type { CallTimeline } from './CallTimeline.js';

/** Counts bytes submitted through ServerResponse.write/end, not bytes delivered on the wire. */
export class ResponseWriteByteCounter {
  private ending = false;

  constructor(private readonly timeline: CallTimeline) {}

  attach(response: ServerResponse): void {
    const write = response.write.bind(response);
    response.write = ((chunk: string | Uint8Array, encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void), callback?: (error?: Error | null) => void) => {
      const result = write(chunk, encodingOrCallback as BufferEncoding, callback);
      this.timeline.setSentStatus(response.statusCode);
      if (!this.ending) this.timeline.addResponseBytes(this.byteLength(chunk, typeof encodingOrCallback === 'string' ? encodingOrCallback : undefined));
      return result;
    }) as typeof response.write;

    const end = response.end.bind(response);
    response.end = ((chunk?: string | Uint8Array, encodingOrCallback?: BufferEncoding | (() => void), callback?: () => void) => {
      this.ending = true;
      let result: ReturnType<typeof end>;
      try { result = end(chunk, encodingOrCallback as BufferEncoding, callback); }
      finally { this.ending = false; }
      this.timeline.setSentStatus(response.statusCode);
      this.timeline.addResponseBytes(this.byteLength(chunk, typeof encodingOrCallback === 'string' ? encodingOrCallback : undefined));
      return result;
    }) as typeof response.end;

    const flushHeaders = response.flushHeaders.bind(response);
    response.flushHeaders = (() => {
      const result = flushHeaders();
      this.timeline.setSentStatus(response.statusCode);
      return result;
    }) as typeof response.flushHeaders;

    const writeHead = response.writeHead.bind(response) as (...args: unknown[]) => ServerResponse;
    response.writeHead = ((...args: unknown[]) => {
      const result = Reflect.apply(writeHead, response, args) as ServerResponse;
      this.timeline.setSentStatus(response.statusCode);
      return result;
    }) as typeof response.writeHead;
  }

  private byteLength(chunk: string | Uint8Array | undefined, encoding?: BufferEncoding): number {
    if (typeof chunk === 'string') return Buffer.byteLength(chunk, encoding);
    return chunk?.byteLength ?? 0;
  }
}
