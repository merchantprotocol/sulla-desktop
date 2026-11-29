// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Emits Claude's native thinking deltas without summarizing or discarding text. */
export class ClaudeThinkingStream {
  private buffer = '';
  private lastEmitAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly onText: (text: string) => void,
    private readonly throttleMs = 1200,
    private readonly maxChunkChars = 1200,
    private readonly now: () => number = Date.now,
  ) {}

  append(text: string): void {
    if (!text) return;
    this.buffer += text;
    this.flush();
  }

  /** Flushes all remaining text at a Claude block/message boundary. */
  finishBlock(): void {
    this.flush(true);
  }

  private flush(force = false): void {
    if (!this.buffer) return;
    const now = this.now();
    if (!force && now - this.lastEmitAt < this.throttleMs) return;

    do {
      const length = this.nextChunkLength(force);
      if (!length) return;
      const chunk = this.buffer.slice(0, length);
      this.buffer = this.buffer.slice(length);
      this.lastEmitAt = now;
      this.onText(chunk);
    } while (force && this.buffer.length > 0);
  }

  private nextChunkLength(force: boolean): number {
    const max = Math.max(1, this.maxChunkChars);
    const prefix = this.buffer.slice(0, max);
    const sentenceEnd = prefix.search(/[.!?\n][^.!?\n]*$/);
    if (sentenceEnd >= 0) return sentenceEnd + 1;
    if (this.buffer.length <= max) return force ? this.buffer.length : 0;

    // Prefer a word/line boundary, but never throw away a long unbroken token.
    const whitespace = Math.max(prefix.lastIndexOf(' '), prefix.lastIndexOf('\t'),
      prefix.lastIndexOf('\n'), prefix.lastIndexOf('\r'));
    return whitespace > 0 ? whitespace + 1 : max;
  }
}
