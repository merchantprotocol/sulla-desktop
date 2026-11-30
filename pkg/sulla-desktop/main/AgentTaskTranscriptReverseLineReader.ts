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
  private position: number;
  private carry: Buffer = Buffer.alloc(0);
  private readonly queue: ReverseLine[] = [];
  private dropTail: boolean;
  private shortRead = false;
  private droppedTail = false;

  constructor(private readonly handle: ReverseLineHandle, end: number, endsWithNewline: boolean) {
    this.position = end;
    this.dropTail = end > 0 && !endsWithNewline;
  }

  /** True when a half-written tail was dropped or a block read came back short. */
  get partial(): boolean { return this.shortRead || this.droppedTail }

  async next(): Promise<ReverseLine | null> {
    while (!this.queue.length) {
      if (this.position <= 0) {
        if (this.carry.length) this.push(this.carry, 0);
        this.carry = Buffer.alloc(0);
        break;
      }
      const start = Math.max(0, this.position - AgentTaskTranscriptReverseLineReader.BLOCK_BYTES);
      const requested = this.position - start;
      const block = Buffer.alloc(requested);
      const { bytesRead } = await this.handle.read(block, 0, requested, start);
      if (bytesRead !== requested) {
        this.shortRead = true;
        this.position = 0;
        this.carry = Buffer.alloc(0);
        break;
      }
      const combined = this.carry.length ? Buffer.concat([block, this.carry]) : block;
      let segmentEnd = combined.length;
      for (let index = requested - 1; index >= 0; index--) {
        if (combined[index] !== 0x0a) continue;
        this.push(combined.subarray(index + 1, segmentEnd), start + index + 1);
        segmentEnd = index;
      }
      this.carry = combined.subarray(0, segmentEnd);
      this.position = start;
    }
    return this.queue.shift() ?? null;
  }

  private push(line: Buffer, offset: number): void {
    if (this.dropTail) {
      this.dropTail = false;
      this.droppedTail = true;
      return;
    }
    if (line.length) this.queue.push({ line, offset });
  }
}
