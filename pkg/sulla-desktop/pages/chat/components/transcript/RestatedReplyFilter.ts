// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Message, SullaMessage } from '../../models/Message';

/**
 * Decides whether two assistant prose texts say the same thing. Pure and
 * deterministic: markdown, markup and whitespace are ignored, case folds.
 */
export class ReplyTextSimilarity {
  constructor(
    /** A shared opening must cover this share of the shorter text. */
    private readonly prefixShare = 0.8,
    /** Shared words must cover this share of the longer text. */
    private readonly tokenShare = 0.9,
    /** Below this many normalized characters only an exact match counts. */
    private readonly minFuzzyLength = 20,
  ) {}

  normalize(text: string): string {
    return text
      .replace(/<[^>\n]+>/g, ' ')
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/[`*_~#>|]+/g, ' ')
      .replace(/^\s*(?:[-+]|\d+\.)\s+/gm, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  /** True when one text restates the other. */
  restates(a: string, b: string): boolean {
    const left = this.normalize(a);
    const right = this.normalize(b);
    if (!left || !right) return false;
    if (left === right) return true;
    const shorter = Math.min(left.length, right.length);
    if (shorter < this.minFuzzyLength) return false;
    if (this.commonPrefixLength(left, right) >= shorter * this.prefixShare) return true;
    return this.tokenOverlap(left, right) >= this.tokenShare;
  }

  /** True only for the same normalized text. */
  identical(a: string, b: string): boolean {
    const left = this.normalize(a);
    return !!left && left === this.normalize(b);
  }

  private commonPrefixLength(a: string, b: string): number {
    const limit = Math.min(a.length, b.length);
    let index = 0;
    while (index < limit && a[index] === b[index]) index++;
    return index;
  }

  /** Multiset word overlap measured against the longer text, so a short
   * interim note is not "covered" just because the final answer repeats it. */
  private tokenOverlap(a: string, b: string): number {
    const left = this.tokens(a);
    const right = this.tokens(b);
    const longer = Math.max(left.length, right.length);
    if (!longer) return 0;
    const counts = new Map<string, number>();
    for (const token of left) counts.set(token, (counts.get(token) ?? 0) + 1);
    let shared = 0;
    for (const token of right) {
      const count = counts.get(token) ?? 0;
      if (count > 0) {
        shared++;
        counts.set(token, count - 1);
      }
    }
    return shared / longer;
  }

  private tokens(text: string): string[] {
    return text.split(/[^\p{L}\p{N}']+/u).filter(Boolean);
  }
}

/**
 * Standard/Detailed view: when a model restates the same answer in a later
 * bubble of the same turn, hide the earlier interim copy. Only settled
 * interim prose bubbles are ever hidden; finals, live streams, cards and
 * anything across a user message are left alone.
 */
export class RestatedReplyFilter {
  constructor(private readonly similarity = new ReplyTextSimilarity()) {}

  hiddenIds(messages: readonly Message[]): ReadonlySet<string> {
    const hidden = new Set<string>();
    let interims: SullaMessage[] = [];
    let previousProse: Message | undefined;

    for (const message of messages) {
      if (message.kind === 'user') {
        interims = [];
        previousProse = undefined;
        continue;
      }
      if (!this.isProse(message)) continue;

      if (this.isHideableInterim(message)) {
        if (previousProse && this.isHideableInterim(previousProse) &&
          this.similarity.identical(previousProse.text, message.text)) {
          hidden.add(previousProse.id);
        }
        interims.push(message);
      } else if (message.kind === 'sulla' && message.replyDisposition === 'final') {
        for (const interim of interims) {
          if (this.similarity.restates(interim.text, message.text)) hidden.add(interim.id);
        }
        interims = [];
      }
      previousProse = message;
    }
    return hidden;
  }

  /** Assistant reply bubbles; every other card kind is never touched. */
  private isProse(message: Message): boolean {
    return message.kind === 'sulla' || message.kind === 'streaming' || message.kind === 'html';
  }

  private isHideableInterim(message: Message): message is SullaMessage {
    return message.kind === 'sulla' &&
      message.replyDisposition === 'interim' &&
      !message.decisionFollowUpId &&
      !message.terminalRunError &&
      !message.fileReferences?.length &&
      !message.text.trimStart().startsWith('Agent error:');
  }
}
