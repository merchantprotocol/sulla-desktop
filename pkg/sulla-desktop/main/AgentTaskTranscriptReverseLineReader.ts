// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface ReverseLineHandle {
  read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
}

export interface ReverseLine {
  line: Buffer;
  offset: number;
}

/**
 * Yields complete newline-terminated lines newest-first from `[0, end)`, reading fixed-size
 * blocks only as far back as the caller asks. A trailing segment without a newline is a
 * half-written append and is dropped (reported through `partial`).
 */
export class AgentTaskTranscriptReverseLineReader {
  private static readonly BLOCK_BYTES = 64 * 1024;
  private static readonly PAGE_BYTES = 1024 * 1024;
  private static readonly MAX_LINE_BYTES = 256 * 1024;
  private position: number;
  private resumeAt: number;
  private bytesRead = 0;
  private carry: Buffer = Buffer.alloc(0);
  private readonly queue: ReverseLine[] = [];
  private dropTail: boolean;
  private dropOversizedLine = false;
  private didTruncate = false;
  private stopped = false;
  private shortRead = false;
  private droppedTail = false;

  constructor(private readonly handle: ReverseLineHandle, end: number, endsWithNewline: boolean) {
    this.position = end;
    this.resumeAt = end;
    this.dropTail = end > 0 && !endsWithNewline;
  }

  /** True when a half-written tail was dropped or a block read came back short. */
  get partial(): boolean { return this.shortRead || this.droppedTail }
  get truncated(): boolean { return this.didTruncate }
  get hasMore(): boolean { return this.didTruncate && this.resumeAt > 0 }
  get resumeOffset(): number { return this.resumeAt }

  async next(): Promise<ReverseLine | null> {
    while (!this.queue.length && !this.stopped) {
      if (this.position <= 0) {
        this.resumeAt = 0;
        if (this.carry.length > AgentTaskTranscriptReverseLineReader.MAX_LINE_BYTES) this.didTruncate = true;
        else if (this.carry.length) this.push(this.carry, 0);
        this.carry = Buffer.alloc(0);
        break;
      }
      const requested = Math.min(AgentTaskTranscriptReverseLineReader.BLOCK_BYTES, this.position,
        AgentTaskTranscriptReverseLineReader.PAGE_BYTES - this.bytesRead);
      if (!requested) {
        this.didTruncate = true;
        this.resumeAt = this.position;
        this.carry = Buffer.alloc(0);
        this.stopped = true;
        break;
      }
      const start = this.position - requested;
      const block = Buffer.alloc(requested);
      const { bytesRead } = await this.handle.read(block, 0, requested, start);
      if (bytesRead !== requested) {
        this.shortRead = true;
        this.position = 0;
        this.carry = Buffer.alloc(0);
        break;
      }
      this.bytesRead += bytesRead;
      const combined = this.carry.length ? Buffer.concat([block, this.carry]) : block;
      let segmentEnd = combined.length;
      for (let index = requested - 1; index >= 0; index--) {
        if (combined[index] !== 0x0a) continue;
        this.push(combined.subarray(index + 1, segmentEnd), start + index + 1);
        segmentEnd = index;
      }
      this.carry = combined.subarray(0, segmentEnd);
      this.position = start;
      this.resumeAt = start;
      if (this.carry.length > AgentTaskTranscriptReverseLineReader.MAX_LINE_BYTES) {
        this.didTruncate = true;
        this.dropOversizedLine = true;
        this.carry = Buffer.alloc(0);
      }
    }
    return this.queue.shift() ?? null;
  }

  private push(line: Buffer, offset: number): void {
    if (this.dropOversizedLine) {
      this.dropOversizedLine = false;
      return;
    }
    if (line.length > AgentTaskTranscriptReverseLineReader.MAX_LINE_BYTES) {
      this.didTruncate = true;
      return;
    }
    if (this.dropTail) {
      this.dropTail = false;
      this.droppedTail = true;
      return;
    }
    if (line.length) this.queue.push({ line, offset });
  }
}
