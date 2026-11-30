// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Message } from '../models/Message';

/** The facts ChatPage knows about a chat tab. */
export interface ChatDecisionScopeInput {
  /** Set for a visible agent tab (a delegated agent the human can watch and talk to). */
  agentTabThreadId?: string;
  /** Set for a top-level chat opened with a chosen agent. */
  initialAgentId?:   string;
  /** Set when the tab shows a support session run for someone else. */
  supportSessionId?: string;
}

/**
 * Decides whether a chat answers its decision cards in place.
 *
 * Every chat the human can see answers its cards: the root chat, a top-level
 * chat opened with a chosen agent, and a visible agent tab. DecisionService
 * places each card in the nearest of those chats (DecisionCardTargetResolver),
 * so that chat must be able to settle it; otherwise the card would only point
 * somewhere else. Answers always go to the decision's own conversation id
 * (decisions:resolve), never to whatever agent the tab talks to.
 *
 * A support session is the one exception: it is someone else's conversation,
 * so its cards stay on their legacy route.
 */
export class ChatDecisionScope {
  answersInline(input: ChatDecisionScopeInput): boolean {
    // An agent tab and a chosen-agent chat are the human's own chats; only a support session is not.
    return !input.supportSessionId;
  }

  /**
   * The decision ids this chat's own card messages refer to, so the chat can load
   * their saved state (including settled history older than the first page).
   * Approvals always settle through their record; questions only where the chat
   * answers inline, so a support session keeps its legacy question route.
   */
  transcriptDecisionIds(messages: readonly Message[], answersInline: boolean): string[] {
    return messages.flatMap(message => {
      const id = message.kind === 'tool_approval' ? message.approvalId :
        answersInline && message.kind === 'tool_question' ? message.questionId : undefined;
      return id ? [id] : [];
    });
  }
}
