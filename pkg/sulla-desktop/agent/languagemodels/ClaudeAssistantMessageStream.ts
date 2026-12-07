// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface ClaudeAssistantTextBlock {
  type: 'text';
  text: string;
}

export interface ClaudeAssistantToolUseBlock {
  type: 'tool_use';
  name?: string;
  id?: string;
  input?: unknown;
}

export type ClaudeAssistantBlock = ClaudeAssistantTextBlock | ClaudeAssistantToolUseBlock;

/**
 * Reconciles streamed text deltas with Claude's complete assistant message.
 * Claude stream-json message starts/stops become provider message boundaries
 * (paragraph breaks, not new bubbles).
 */
export class ClaudeAssistantMessageStream {
  private hasText = false;
  private readonly streamedTextByBlock = new Map<number, string>();
  private readonly streamedTextBlockIndices: number[] = [];
  private streamedTextCursor = 0;
  private hasUnindexedStreamText = false;
  private streamedText = '';
  private unindexedStreamTextCursor = 0;

  constructor(private readonly callbacks: { onMessageBoundary?: () => void }) {}

  noteText(blockIndex?: number, text?: string): void {
    this.hasText = true;
    if (typeof text !== 'string') return;
    this.streamedText += text;
    if (typeof blockIndex === 'number' && Number.isInteger(blockIndex) && blockIndex >= 0) {
      if (!this.streamedTextByBlock.has(blockIndex)) {
        const insertionIndex = this.streamedTextBlockIndices.findIndex(index => index > blockIndex);
        if (insertionIndex < 0) this.streamedTextBlockIndices.push(blockIndex);
        else {
          this.streamedTextBlockIndices.splice(insertionIndex, 0, blockIndex);
          if (insertionIndex < this.streamedTextCursor) this.streamedTextCursor++;
        }
      }
      this.streamedTextByBlock.set(blockIndex, (this.streamedTextByBlock.get(blockIndex) ?? '') + text);
    } else {
      this.hasUnindexedStreamText = true;
    }
  }

  onStreamEvent(type: string): void {
    if (type === 'message_start') {
      this.finish();
      this.resetStreamedText();
    } else if (type === 'message_stop') {
      this.finish();
    }
  }

  /**
   * Use whole-message text blocks as a fallback when their stream deltas were
   * absent, append only an unstreamed suffix when a block was partial, and
   * prefer the canonical block over silently dropping text if it diverges.
   * Tool-use blocks remain in their original order so narration is flushed
   * before the corresponding tool activity.
   */
  projectAssistantBlocks(blocks: readonly unknown[]): ClaudeAssistantBlock[] {
    const projected: ClaudeAssistantBlock[] = [];
    let unindexedRemainder = this.streamedText.slice(this.unindexedStreamTextCursor);
    for (const block of blocks) {
      if (this.isToolUseBlock(block)) {
        projected.push(block);
        continue;
      }
      if (!this.isTextBlock(block)) continue;

      let remainingText: string;
      if (this.hasUnindexedStreamText) {
        if (!unindexedRemainder) remainingText = block.text;
        else if (unindexedRemainder.startsWith(block.text)) {
          this.unindexedStreamTextCursor += block.text.length;
          unindexedRemainder = unindexedRemainder.slice(block.text.length);
          continue;
        }
        else if (block.text.startsWith(unindexedRemainder)) {
          remainingText = block.text.slice(unindexedRemainder.length);
          this.unindexedStreamTextCursor += unindexedRemainder.length;
          unindexedRemainder = '';
        }
        else {
          remainingText = block.text;
          this.unindexedStreamTextCursor += unindexedRemainder.length;
          unindexedRemainder = '';
        }
      } else {
        const streamed = this.nextStreamedTextBlock();
        remainingText = streamed === undefined ? block.text
          : block.text.startsWith(streamed) ? block.text.slice(streamed.length)
            : streamed.startsWith(block.text) ? '' : block.text;
      }
      if (remainingText) projected.push({ type: 'text', text: remainingText });
      if (remainingText) this.hasText = true;
    }
    return projected;
  }

  finish(): void {
    if (!this.hasText) return;
    this.hasText = false;
    try { this.callbacks.onMessageBoundary?.() } catch { /* observer callback */ }
  }

  private resetStreamedText(): void {
    this.streamedTextByBlock.clear();
    this.streamedTextBlockIndices.length = 0;
    this.streamedTextCursor = 0;
    this.hasUnindexedStreamText = false;
    this.streamedText = '';
    this.unindexedStreamTextCursor = 0;
  }

  private nextStreamedTextBlock(): string | undefined {
    const blockIndex = this.streamedTextBlockIndices[this.streamedTextCursor];
    if (blockIndex === undefined) return undefined;
    this.streamedTextCursor++;
    return this.streamedTextByBlock.get(blockIndex);
  }

  private isTextBlock(block: unknown): block is ClaudeAssistantTextBlock {
    if (!block || typeof block !== 'object') return false;
    const candidate = block as Record<string, unknown>;
    return candidate.type === 'text' && typeof candidate.text === 'string';
  }

  private isToolUseBlock(block: unknown): block is ClaudeAssistantToolUseBlock {
    if (!block || typeof block !== 'object') return false;
    return (block as Record<string, unknown>).type === 'tool_use';
  }
}
