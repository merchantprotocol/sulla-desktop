// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentTranscriptMessageInput } from '../database/models/AgentTranscriptRepository';
import { AgentTranscriptSpoolLineDecoder } from './AgentTranscriptRecordEncoder';
import type { AgentTranscriptSpoolPort } from './AgentTranscriptSpool';

export interface SpoolReplayChunk {
  /** Rows in file order. */
  rows: AgentTranscriptMessageInput[];
  /** Byte offset just past the last line consumed. */
  nextOffset: number;
  /** Lines that could not be decoded (a crash-torn tail); they are skipped. */
  skippedLines: number;
}

/**
 * Reads a thread's spool file back in strict FIFO order, one bounded chunk at
 * a time. Rows carry the sha written at log time, so inserting a row that is
 * already in Postgres is a no-op.
 */
export class AgentTranscriptSpoolReplayer {
  static readonly maxRowsPerChunk = 200;
  static readonly readBytes = 4 * 1024 * 1024;

  constructor(
    private readonly spool: AgentTranscriptSpoolPort,
    private readonly decoder: AgentTranscriptSpoolLineDecoder = new AgentTranscriptSpoolLineDecoder(),
  ) {}

  /**
   * Reads complete lines from [start, end). `end` is always a point the
   * writer finished appending, so the last line before it is complete except
   * for a torn tail a crash left behind, which decodes to nothing.
   */
  async readChunk(threadId: string, start: number, end: number): Promise<SpoolReplayChunk> {
    const rows: AgentTranscriptMessageInput[] = [];
    let skippedLines = 0;
    let offset = start;
    let readSize = AgentTranscriptSpoolReplayer.readBytes;

    while (offset < end && rows.length < AgentTranscriptSpoolReplayer.maxRowsPerChunk) {
      const windowEnd = Math.min(end, offset + readSize);
      const buffer = await this.spool.read(threadId, offset, windowEnd);
      if (buffer.length === 0) break;
      const reachedEnd = offset + buffer.length >= end;
      const lastNewline = buffer.lastIndexOf(0x0a);
      if (lastNewline < 0 && !reachedEnd) {
        // One line is longer than the window (a large prompt snapshot): read more.
        readSize *= 2;
        continue;
      }

      const usable = reachedEnd ? buffer.length : lastNewline + 1;
      let lineStart = 0;
      while (lineStart < usable && rows.length < AgentTranscriptSpoolReplayer.maxRowsPerChunk) {
        const newline = buffer.indexOf(0x0a, lineStart);
        const lineEnd = newline < 0 || newline >= usable ? usable : newline;
        const text = buffer.toString('utf8', lineStart, lineEnd);
        if (text.trim()) {
          const row = this.decoder.decode(text);
          if (row) rows.push(row);
          else skippedLines += 1;
        }
        lineStart = Math.min(usable, lineEnd + 1);
      }
      offset += lineStart;
      readSize = AgentTranscriptSpoolReplayer.readBytes;
    }
    return { rows, nextOffset: offset, skippedLines };
  }
}
