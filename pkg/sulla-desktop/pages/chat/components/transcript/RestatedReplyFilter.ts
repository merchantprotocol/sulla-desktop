// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Message, SullaMessage } from '../../models/Message';

/**
 * Decides whether a later reply fully contains an earlier one. Pure and
 * deterministic: markdown, markup and whitespace are ignored, case folds.
 * Lossless by design: a match never drops text the later reply lacks.
 */
export class ReplyTextSimilarity {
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

  /** True when `later` repeats all of `earlier`: identical, or `later` opens
   * with the whole of `earlier` and only adds text after a word boundary. */
  containedIn(earlier: string, later: string): boolean {
    const head = this.normalize(earlier);
    const full = this.normalize(later);
    if (!head || !full.startsWith(head)) return false;
    if (full.length === head.length) return true;
    return full[head.length] === ' ' || /[^\p{L}\p{N}]$/u.test(head);
  }

  /** True only for the same normalized text. */
  identical(a: string, b: string): boolean {
    const left = this.normalize(a);
    return !!left && left === this.normalize(b);
  }
}

/**
 * Standard/Detailed view: when a model restates the same answer in a later
 * bubble of the same turn, hide the earlier interim copy. Only settled
 * interim prose bubbles are ever hidden; finals, live streams, cards and
 * anything across a user message are left alone. While a run is live its
 * current turn has no final yet, so only the identical-consecutive rule runs
 * there (on settled interims); earlier, closed turns are unaffected.
 */
export class RestatedReplyFilter {
  constructor(private readonly similarity = new ReplyTextSimilarity()) {}

  hiddenIds(messages: readonly Message[], runIsLive = false): ReadonlySet<string> {
    const hidden = new Set<string>();
    const liveTurnStart = runIsLive ? this.lastUserIndex(messages) + 1 : messages.length;
    let interims: SullaMessage[] = [];
    let previousProse: Message | undefined;

    for (const [index, message] of messages.entries()) {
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
      } else if (message.kind === 'sulla' && message.replyDisposition === 'final' && index < liveTurnStart) {
        for (const interim of interims) {
          if (this.similarity.containedIn(interim.text, message.text)) hidden.add(interim.id);
        }
        interims = [];
      }
      previousProse = message;
    }
    return hidden;
  }

  private lastUserIndex(messages: readonly Message[]): number {
    for (let index = messages.length - 1; index >= 0; index--) {
      if (messages[index].kind === 'user') return index;
    }
    return -1;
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
