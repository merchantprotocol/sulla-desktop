// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Message } from '../../models/Message';

type AssistantReply = Extract<Message, { kind: 'sulla' | 'streaming' | 'html' }>;

interface LegacyTurnReplies {
  hasReportingMetadata: boolean;
  lastUntaggedReplyId?: string;
}

/** Select settled assistant replies for the concise Brief transcript. */
export class BriefReplySelector {
  /** Old transcripts have no reporting tags, so retain one last reply per user turn. */
  legacyFinalReplyIds(messages: readonly Message[]): ReadonlySet<string> {
    const turns = new Map<number, LegacyTurnReplies>();
    let turnIndex = 0;

    for (const message of messages) {
      if (message.kind === 'user') {
        turnIndex++;
        continue;
      }
      if (!this.isAssistantReply(message)) continue;

      const turn = turns.get(turnIndex) ?? { hasReportingMetadata: false };
      const disposition = this.replyDisposition(message);
      if (message.agentReporting !== undefined || disposition !== undefined) {
        turn.hasReportingMetadata = true;
      } else {
        turn.lastUntaggedReplyId = message.id;
      }
      turns.set(turnIndex, turn);
    }

    return new Set([...turns.values()]
      .filter(turn => !turn.hasReportingMetadata && turn.lastUntaggedReplyId !== undefined)
      .map(turn => turn.lastUntaggedReplyId!));
  }

  /** Whether a reply bubble belongs in Brief; other cards are filtered elsewhere. */
  isVisible(message: AssistantReply, legacyFinalReplyIds: ReadonlySet<string>): boolean {
    if (this.isError(message) || this.hasRecordedFiles(message)) return true;
    if (message.kind === 'streaming' || this.replyDisposition(message) === 'interim') return false;
    return message.agentReporting === 'brief' || this.replyDisposition(message) === 'final' ||
      legacyFinalReplyIds.has(message.id);
  }

  isAssistantReply(message: Message): message is AssistantReply {
    return message.kind === 'sulla' || message.kind === 'streaming' || message.kind === 'html';
  }

  private replyDisposition(message: AssistantReply): 'interim' | 'final' | undefined {
    return message.kind === 'sulla' ? message.replyDisposition : undefined;
  }

  private isError(message: AssistantReply): boolean {
    return message.kind === 'sulla' && (message.terminalRunError === true ||
      message.text.trimStart().startsWith('Agent error:'));
  }

  private hasRecordedFiles(message: AssistantReply): boolean {
    return message.kind === 'sulla' && !message.fileReferencesInferred && !!message.fileReferences?.length;
  }
}
