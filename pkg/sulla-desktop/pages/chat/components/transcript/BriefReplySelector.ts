// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Message } from '../../models/Message';

type AssistantReply = Extract<Message, { kind: 'sulla' | 'streaming' | 'html' }>;

interface LegacyTurnReplies {
  replies: AssistantReply[];
  closedByBoundary: boolean;
  hasLiveReply: boolean;
}

/** Select settled assistant replies for the concise Brief transcript. */
export class BriefReplySelector {
  /** Preserve one last settled reply for every closed legacy run with no selected outcome. */
  legacyFinalReplyIds(messages: readonly Message[], runIsLive = false): ReadonlySet<string> {
    const turns: LegacyTurnReplies[] = [];
    let turn: LegacyTurnReplies = { replies: [], closedByBoundary: false, hasLiveReply: false };
    const closeTurn = (): void => {
      turn.closedByBoundary = true;
      turns.push(turn);
      turn = { replies: [], closedByBoundary: false, hasLiveReply: false };
    };

    for (const message of messages) {
      if (this.isLegacyTurnBoundary(message)) {
        closeTurn();
        continue;
      }
      // A channel message or sub-agent result can wake the agent for a new
      // turn. It closes the current turn only once that turn has its outcome,
      // so a reply in the woken turn is not swallowed by the earlier outcome,
      // while a result delivered mid-turn (a synchronous spawn) leaves the
      // unfinished turn intact.
      if (this.isWakeBoundary(message) && turn.replies.some(reply => this.isQualifyingReply(reply))) {
        closeTurn();
        continue;
      }
      if (!this.isAssistantReply(message)) continue;

      turn.replies.push(message);
      // A settled legacy reply (no producer disposition) after a stream means
      // that stream was left open by an old producer, not that the run is live.
      if (message.kind === 'streaming') turn.hasLiveReply = true;
      else if (this.replyDisposition(message) === undefined && this.isNormalReply(message)) turn.hasLiveReply = false;
    }

    if (turn.replies.length) turns.push(turn);
    const fallbackIds: string[] = [];
    for (const candidate of turns) {
      // A replyStreamId identifies one provider stream/segment, not a whole
      // agent run: native tool loops and container boundaries rotate it. The
      // persisted user/decision/wake cards are the reliable legacy boundaries.
      if (!candidate.closedByBoundary && (runIsLive || candidate.hasLiveReply)) continue;
      if (candidate.replies.some(reply => this.isQualifyingReply(reply))) continue;

      const settled = candidate.replies.filter(reply => reply.kind !== 'streaming' && this.isNormalReply(reply));
      const preferred = settled.filter(reply => reply.agentReporting !== 'standard').at(-1);
      const fallback = preferred ?? settled.at(-1);
      if (fallback) fallbackIds.push(fallback.id);
    }

    return new Set(fallbackIds);
  }

  /** Whether a reply bubble belongs in Brief; other cards are filtered elsewhere. */
  isVisible(message: AssistantReply, legacyFinalReplyIds: ReadonlySet<string>): boolean {
    if (this.isError(message) || this.hasRecordedFiles(message)) return true;
    if (message.kind === 'streaming') return false;
    if (legacyFinalReplyIds.has(message.id)) return true;
    if (this.replyDisposition(message) === 'interim' || message.agentReporting === 'standard') return false;
    return message.agentReporting === 'brief' || this.replyDisposition(message) === 'final';
  }

  isAssistantReply(message: Message): message is AssistantReply {
    return message.kind === 'sulla' || message.kind === 'streaming' || message.kind === 'html';
  }

  /** True only for assistant bubbles projected as ordinary replies, not decision follow-up cards. */
  isNormalReply(message: Message): message is AssistantReply {
    return this.isAssistantReply(message) && !this.isDecisionFollowUp(message);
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

  private isDecisionFollowUp(message: AssistantReply): boolean {
    return (message.kind === 'sulla' || message.kind === 'streaming') && !!message.decisionFollowUpId &&
      message.agentReporting !== 'brief' && !this.hasRecordedFiles(message);
  }

  private isQualifyingReply(message: AssistantReply): boolean {
    if (this.isError(message) || this.hasRecordedFiles(message)) return true;
    if (!this.isNormalReply(message)) return false;
    if (message.kind === 'streaming' || this.replyDisposition(message) === 'interim' || message.agentReporting === 'standard') {
      return false;
    }
    return message.agentReporting === 'brief' || this.replyDisposition(message) === 'final';
  }

  private isLegacyTurnBoundary(message: Message): boolean {
    if (message.kind === 'user' || message.kind === 'heartbeat' || message.kind === 'proactive') return true;
    if (message.kind === 'tool_question') return message.status !== 'pending';
    if (message.kind === 'tool_approval') return message.decision !== 'pending';
    return false;
  }

  /** Agent-to-agent messages and settled sub-agent results that may start a new turn. */
  private isWakeBoundary(message: Message): boolean {
    if (message.kind === 'channel') return true;
    if (message.kind === 'subagent_exchange') return message.direction === 'from_agent' && message.status !== 'running';
    return message.kind === 'subagent' && message.status !== 'running';
  }
}
