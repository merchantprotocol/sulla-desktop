// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Someone the composer can @mention. The token sent is `<@id>`, which the timeline renders as a name. */
export interface ConversationMentionCandidate {
  id: string;
  name: string;
  kind: 'agent' | 'human';
}

export interface ConversationMentionTrigger {
  start: number;
  end: number;
  query: string;
}

export interface ConversationComposerSendState {
  disabled: boolean;
  sending: boolean;
}

/** Minimal keyboard event shape so the rules are testable without a DOM. */
export interface ConversationComposerKey {
  key: string;
  shiftKey: boolean;
  isComposing: boolean;
  keyCode: number;
}

export interface ConversationMentionInsert {
  value: string;
  cursor: number;
}

/**
 * The approved composer's editing rules: the 4,000-character limit, when Enter sends,
 * when an @ opens the mention list, and how a picked mention becomes a `<@id>` token.
 */
export class ConversationComposerEditor {
  constructor(readonly maxLength = 4000) {}

  /**
   * Cuts text to the 4,000 UTF-16 unit limit without splitting a character: a surrogate pair, an emoji
   * with modifiers or a combined sequence stays whole or is dropped whole, never sent half-encoded.
   */
  clamp(value: string): string {
    if (value.length <= this.maxLength) return value;
    let kept = '';
    for (const cluster of this.clusters(value)) {
      if (kept.length + cluster.length > this.maxLength) break;
      kept += cluster;
    }
    return kept;
  }

  /** Grapheme clusters where Intl.Segmenter exists; otherwise whole code points (never half a surrogate pair). */
  private clusters(value: string): string[] {
    const Segmenter = (Intl as { Segmenter?: typeof Intl.Segmenter }).Segmenter;
    if (typeof Segmenter !== 'function') return Array.from(value);
    return Array.from(new Segmenter(undefined, { granularity: 'grapheme' }).segment(value), part => part.segment);
  }

  canSend(value: string, state: ConversationComposerSendState): boolean {
    return !state.disabled && !state.sending && value.trim().length > 0 && value.length <= this.maxLength;
  }

  /** Enter sends; Shift+Enter is a new line; Enter that confirms an IME composition never sends. */
  isSubmitKey(event: ConversationComposerKey): boolean {
    return event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229;
  }

  /** An `@word` immediately before the cursor, at the start or after whitespace. */
  trigger(value: string, cursor: number): ConversationMentionTrigger | null {
    const beforeCursor = value.slice(0, Math.max(0, Math.min(cursor, value.length)));
    const match = /(?:^|\s)@([\w.-]*)$/u.exec(beforeCursor);
    if (!match) return null;
    const start = (match.index ?? 0) + match[0].lastIndexOf('@');
    return { start, end: beforeCursor.length, query: match[1].toLocaleLowerCase() };
  }

  filter(
    candidates: readonly ConversationMentionCandidate[],
    query: string,
    kind?: ConversationMentionCandidate['kind'],
  ): ConversationMentionCandidate[] {
    const needle = query.toLocaleLowerCase();
    return candidates.filter((candidate) => (!kind || candidate.kind === kind)
      && (!needle || candidate.name.toLocaleLowerCase().includes(needle)));
  }

  /** Replaces the trigger (or inserts at the cursor) with the mention token; refuses to exceed the limit. */
  insert(value: string, range: { start: number; end: number }, candidate: ConversationMentionCandidate): ConversationMentionInsert | null {
    const start = Math.max(0, Math.min(range.start, value.length));
    const end = Math.max(start, Math.min(range.end, value.length));
    const token = `<@${ candidate.id }> `;
    const next = value.slice(0, start) + token + value.slice(end);
    if (next.length > this.maxLength) return null;
    return { value: next, cursor: start + token.length };
  }
}
