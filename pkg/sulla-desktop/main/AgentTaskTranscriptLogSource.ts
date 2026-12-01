// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentTaskTranscriptLogEventMapper, AgentTaskTranscriptLogKind } from './AgentTaskTranscriptLogEventMapper';
import { AgentTaskTranscriptReverseLineReader } from './AgentTaskTranscriptReverseLineReader';
import type { AgentTaskTranscriptEntry } from './AgentTaskTranscriptTypes';

/** The slice of fs.FileHandle the transcript readers use; injectable so tests can meter reads. */
export interface TranscriptFileHandle {
  read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
  stat(): Promise<{ size: number }>;
  close(): Promise<void>;
}

/** One transcript line, newest-first; `build` scrubs and is called only for entries that are shown. */
export interface AgentTaskTranscriptLogItem {
  offset: number;
  /** Logged time in epoch ms, or null when missing/unparseable. */
  order: number | null;
  build(): Promise<AgentTaskTranscriptEntry>;
}

/**
 * Reads one conversation log backwards from a byte offset, yielding only transcript lines and
 * only as many as the caller consumes. Never reads the whole file for a page.
 */
export class AgentTaskTranscriptLogSource {
  private static readonly BRIEF_SCAN_BYTES = 1024 * 1024;
  private static readonly BRIEF_BLOCK_BYTES = 64 * 1024;
  private readonly lines: AgentTaskTranscriptReverseLineReader;
  private malformed = false;
  private failed = false;
  private briefOffset: Promise<number | null> | undefined;

  private constructor(
    private readonly handle: TranscriptFileHandle,
    private readonly mapper: AgentTaskTranscriptLogEventMapper,
    private readonly threadId: string,
    private readonly taskLive: boolean,
    /** Exclusive byte bound the scan started from. */
    readonly end: number,
    private readonly initialSize: number,
    private readonly misalignedStart: boolean,
    endsWithNewline: boolean,
  ) {
    this.lines = new AgentTaskTranscriptReverseLineReader(handle, end, endsWithNewline);
  }

  static async open(handle: TranscriptFileHandle, mapper: AgentTaskTranscriptLogEventMapper, threadId: string, taskLive: boolean,
    beforeOffset: number | null): Promise<AgentTaskTranscriptLogSource> {
    const size = (await handle.stat()).size;
    const end = beforeOffset === null ? size : Math.min(Math.max(0, beforeOffset), size);
    let endsWithNewline = true;
    if (end > 0) {
      const byte = Buffer.alloc(1);
      const { bytesRead } = await handle.read(byte, 0, 1, end - 1);
      endsWithNewline = bytesRead === 1 && byte[0] === 0x0a;
    }
    const misaligned = beforeOffset !== null && (beforeOffset > size || !endsWithNewline);
    return new AgentTaskTranscriptLogSource(handle, mapper, threadId, taskLive, end, size, misaligned, endsWithNewline);
  }

  async next(): Promise<AgentTaskTranscriptLogItem | null> {
    if (this.failed) return null;
    try {
      for (let line = await this.lines.next(); line; line = await this.lines.next()) {
        let event: any;
        try {
          event = JSON.parse(line.line.toString('utf8'));
        } catch {
          this.malformed = true;
          continue;
        }
        const kind = this.mapper.kind(event);
        if (!kind) continue;
        return this.item(event, kind, line.offset);
      }
      return null;
    } catch {
      this.failed = true;
      return null;
    }
  }

  /** True when any part of the scanned range was half-written, malformed, unreadable, or changed. */
  async partial(): Promise<boolean> {
    if (this.malformed || this.failed || this.misalignedStart || this.lines.partial) return true;
    const finalStat = await this.handle.stat().catch(() => null);
    return !finalStat || finalStat.size !== this.initialSize;
  }

  get unreadable(): boolean { return this.failed }
  get truncated(): boolean { return this.lines.truncated }
  get hasMore(): boolean { return this.lines.hasMore }
  get resumeOffset(): number { return this.lines.resumeOffset }

  private item(event: any, kind: AgentTaskTranscriptLogKind, offset: number): AgentTaskTranscriptLogItem {
    return {
      offset,
      order: this.mapper.order(event),
      build: async() => this.mapper.build(event, kind, offset, this.threadId, this.taskLive,
        kind === 'user' && await this.firstUserOffset() === offset),
    };
  }

  /** The brief is the first user message in the file; found with a bounded forward read. */
  private firstUserOffset(): Promise<number | null> {
    this.briefOffset ??= this.scanForBrief().catch(() => null);
    return this.briefOffset;
  }

  private async scanForBrief(): Promise<number | null> {
    let position = 0;
    let carry = Buffer.alloc(0);
    let carryOffset = 0;
    while (position < AgentTaskTranscriptLogSource.BRIEF_SCAN_BYTES) {
      const block = Buffer.alloc(AgentTaskTranscriptLogSource.BRIEF_BLOCK_BYTES);
      const { bytesRead } = await this.handle.read(block, 0, block.length, position);
      if (!bytesRead) return null;
      const combined = carry.length ? Buffer.concat([carry, block.subarray(0, bytesRead)]) : block.subarray(0, bytesRead);
      let lineStart = 0;
      for (let newline = combined.indexOf(0x0a); newline >= 0; newline = combined.indexOf(0x0a, lineStart)) {
        const line = combined.subarray(lineStart, newline);
        if (line.includes('"user"')) {
          try {
            if (this.mapper.kind(JSON.parse(line.toString('utf8'))) === 'user') return carryOffset + lineStart;
          } catch { /* malformed line: keep looking */ }
        }
        lineStart = newline + 1;
      }
      carryOffset += lineStart;
      carry = combined.subarray(lineStart);
      position += bytesRead;
    }
    return null;
  }
}
