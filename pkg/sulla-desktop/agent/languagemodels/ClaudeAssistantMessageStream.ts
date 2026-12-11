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
  private readonly consumedStreamedTextBlockIndices = new Set<number>();
  private readonly blockSlots: number[] = [];
  private streamedTextCursor = 0;
  private activeBlockIndex?: number;
  private hasUnindexedStreamText = false;
  private streamedText = '';
  private unindexedStreamTextCursor = 0;

  constructor(private readonly callbacks: { onMessageBoundary?: () => void }) {}

  noteBlockStart(blockIndex?: number): void {
    if (typeof blockIndex !== 'number' || !Number.isInteger(blockIndex) || blockIndex < 0) return;
    this.activeBlockIndex = blockIndex;
    if (!this.blockSlots.includes(blockIndex)) {
      const insertionIndex = this.blockSlots.findIndex(index => index > blockIndex);
      if (insertionIndex < 0) this.blockSlots.push(blockIndex);
      else this.blockSlots.splice(insertionIndex, 0, blockIndex);
    }
  }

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
    const perBlockSnapshot = blocks.length === 1 && this.activeBlockIndex !== undefined;
    for (const [position, block] of blocks.entries()) {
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
        const blockIndex = perBlockSnapshot
          ? this.activeBlockIndex
          : blocks.length === 1 ? undefined
            : this.blockSlots.length === blocks.length ? this.blockSlots[position] : position;
        let streamed = blockIndex === undefined ? undefined : this.streamedTextByBlock.get(blockIndex);
        if (streamed !== undefined && blockIndex !== undefined) this.consumedStreamedTextBlockIndices.add(blockIndex);

        // A zero-length text block still occupies its API slot. Never let it
        // consume the next non-empty block's stream snapshot by text order.
        if (streamed === undefined && block.text.length > 0) {
          const next = this.peekStreamedTextBlock();
          const nextIndexIsReservedForLaterSlot = !perBlockSnapshot && blocks.slice(position + 1).some((_, offset) => {
            const laterPosition = position + offset + 1;
            const laterIndex = this.blockSlots.length === blocks.length ? this.blockSlots[laterPosition] : laterPosition;
            return laterIndex === next?.index;
          });
          if (next && !nextIndexIsReservedForLaterSlot) {
            streamed = next.text;
            this.consumedStreamedTextBlockIndices.add(next.index);
            this.advanceStreamedTextCursor();
          }
        }

        remainingText = streamed === undefined ? block.text
          : block.text.startsWith(streamed) ? block.text.slice(streamed.length)
            : streamed.startsWith(block.text) ? '' : block.text;
      }
      if (remainingText !== '') projected.push({ type: 'text', text: remainingText });
      if (remainingText !== '') this.hasText = true;
    }
    return projected;
  }

  finish(): void {
    if (!this.hasText) return;
    this.hasText = false;
    try { this.callbacks.onMessageBoundary?.() } catch { /* observer callback */ }
  }

  /** Discard the current response after Claude Code explicitly abandons it for an API retry. */
  discardAbandonedMessage(): void {
    this.hasText = false;
    this.resetStreamedText();
  }

  private resetStreamedText(): void {
    this.streamedTextByBlock.clear();
    this.streamedTextBlockIndices.length = 0;
    this.consumedStreamedTextBlockIndices.clear();
    this.blockSlots.length = 0;
    this.streamedTextCursor = 0;
    this.activeBlockIndex = undefined;
    this.hasUnindexedStreamText = false;
    this.streamedText = '';
    this.unindexedStreamTextCursor = 0;
  }

  private peekStreamedTextBlock(): { index: number; text: string } | undefined {
    while (this.streamedTextCursor < this.streamedTextBlockIndices.length
      && this.consumedStreamedTextBlockIndices.has(this.streamedTextBlockIndices[this.streamedTextCursor]!)) {
      this.streamedTextCursor++;
    }
    const index = this.streamedTextBlockIndices[this.streamedTextCursor];
    const text = index === undefined ? undefined : this.streamedTextByBlock.get(index);
    return index === undefined || text === undefined ? undefined : { index, text };
  }

  private advanceStreamedTextCursor(): void {
    this.streamedTextCursor++;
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
