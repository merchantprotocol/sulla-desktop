// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { GoalsExtractionEvidenceMessage } from './GoalsExtraction';

/** Prompt and input formatter for one bounded goals extraction pass. */
export class GoalsWriterPrompt {
  systemPrompt(): string {
    return `Extract only goals and project updates supported by the human-authored messages supplied to this turn.

Return one JSON object with exactly this top-level shape: {"items":[...]}. Each item must contain:
kind (goal|project_update|correction|retire|veto_heartbeat_goal),
classification (commitment|aim|joke|hypothetical|question), horizon (life|project),
optional project, text, optional projectStatus, optional nextMilestone, optional targetGoalId,
quote, conversationId, seq, evidenceKind (explicit|inferred), confidence (number from 0 to 1).

Extract Jonathon's long-term life goals and each project's short-term goal, current status, and next milestone. Include corrections such as a goal no longer being his, and vetoes such as dropping a Heartbeat goal. Classify jokes, hypotheticals, and questions accurately; those classifications will be discarded. Label evidence explicit only when the message states it directly; otherwise use inferred. Every quote must be an exact, contiguous, verbatim substring of the cited message. Copy conversationId and seq from the source message exactly. Do not invent evidence, timestamps, project ids, or target goal ids. Return an empty items array when no supported item exists.

Synthetic example only (not user data): if conversationId is "demo-conversation", seq is "3", and the message says "I plan to finish the sample project this month.", a valid item may use kind "goal", classification "commitment", horizon "project", project "sample project", text "Finish the sample project this month", quote "I plan to finish the sample project this month.", the cited conversationId and seq, evidenceKind "explicit", and confidence 0.95. A synthetic message like "A beach house would be nice someday, lol" is not a commitment; classify it as an aim or joke rather than strengthening it into a firm goal.`;
  }

  userMessage(messages: readonly GoalsExtractionEvidenceMessage[]): string {
    return JSON.stringify({ messages: messages.map(message => ({
      conversationId: message.conversationId,
      seq: message.seq,
      createdAt: message.createdAt instanceof Date ? message.createdAt.toISOString() : message.createdAt,
      text: message.text,
    })) });
  }
}
