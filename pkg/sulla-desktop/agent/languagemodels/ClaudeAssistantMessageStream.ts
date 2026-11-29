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

/** Reconciles streamed text deltas with Claude's complete assistant message. */
export class ClaudeAssistantMessageStream {
  private hasText = false;
  private readonly streamedTextByBlock = new Map<number, string>();
  private hasUnindexedStreamText = false;

  constructor(private readonly callbacks: { onMessageBoundary?: () => void }) {}

  noteText(blockIndex?: number, text?: string): void {
    this.hasText = true;
    if (typeof blockIndex === 'number' && Number.isInteger(blockIndex) && blockIndex >= 0) {
      this.streamedTextByBlock.set(blockIndex, (this.streamedTextByBlock.get(blockIndex) ?? '') + (text ?? ''));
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
   * absent, or append only an unstreamed suffix when a block was partial.
   * Tool-use blocks remain in their original order so narration is flushed
   * before the corresponding tool activity.
   */
  projectAssistantBlocks(blocks: readonly unknown[]): ClaudeAssistantBlock[] {
    const projected: ClaudeAssistantBlock[] = [];
    blocks.forEach((block, index) => {
      if (this.isToolUseBlock(block)) {
        projected.push(block);
        return;
      }
      if (!this.isTextBlock(block) || this.hasUnindexedStreamText) return;

      const streamed = this.streamedTextByBlock.get(index);
      const remainingText = streamed === undefined ? block.text
        : block.text.startsWith(streamed) ? block.text.slice(streamed.length) : '';
      if (remainingText) projected.push({ type: 'text', text: remainingText });
      if (remainingText) this.hasText = true;
    });
    this.resetStreamedText();
    return projected;
  }

  finish(): void {
    if (!this.hasText) return;
    this.hasText = false;
    try { this.callbacks.onMessageBoundary?.() } catch { /* observer callback */ }
  }

  private resetStreamedText(): void {
    this.streamedTextByBlock.clear();
    this.hasUnindexedStreamText = false;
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
