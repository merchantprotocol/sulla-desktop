// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { GoalsExtractionEvidenceMessage } from './GoalsExtraction';
import type { GoalsWriterGoalContext, GoalsWriterGoalReference } from './GoalsExtractionApplier';

export interface GoalsWriterPromptInput {
  readonly userMessage: string;
  readonly targetGoalIds: readonly string[];
}

/** Prompt and input formatter for one bounded goals extraction pass. */
export class GoalsWriterPrompt {
  static readonly MAX_GOALS_PER_KIND = 100;
  static readonly MAX_GOAL_TEXT_CHARS = 240;

  systemPrompt(): string {
    return `Extract only goals and project updates supported by the human-authored messages supplied to this turn.

Return one JSON object with exactly this top-level shape: {"items":[...]}. Each item must contain:
kind (goal|project_update|correction|retire|veto_heartbeat_goal),
classification (commitment|aim|joke|hypothetical|question), horizon (life|project),
optional project, text, optional projectStatus, optional nextMilestone, optional targetGoalId,
quote, conversationId, seq, evidenceKind (explicit|inferred), confidence (number from 0 to 1).

Extract the user's long-term life goals and each project's short-term goal, current status, and next milestone. Use kind=retire with an active human-goal id when the user says a goal is no longer theirs; use kind=correction when they update a goal's wording or details. Use kind=veto_heartbeat_goal with an active Heartbeat-goal id when the user explicitly says to drop that goal. Jokes, hypotheticals, and questions are never goals; classify them accurately and they will be discarded. Label evidence explicit only when the message states it directly; otherwise use inferred. If a source message is marked evidenceKind=inferred, its items must remain inferred. Every quote must be an exact, contiguous, verbatim substring of the cited message. Copy conversationId and seq from the source message exactly. Do not invent evidence, timestamps, project ids, or target goal ids. A targetGoalId must exactly match an id in the current active-goal lists supplied with the messages. Use human-goal ids for retire/correction items and Heartbeat-goal ids for veto items. Return an empty items array when no supported item exists.

Synthetic example only (not user data): if conversationId is "demo-conversation", seq is "3", and the message says "I plan to finish the sample project this month.", a valid item may use kind "goal", classification "commitment", horizon "project", project "sample project", text "Finish the sample project this month", quote "I plan to finish the sample project this month.", the cited conversationId and seq, evidenceKind "explicit", and confidence 0.95. A synthetic message like "A beach house would be nice someday, lol" is a joke, never a goal; classify it as "joke" rather than strengthening it into a firm goal.`;
  }

  prepareUserMessage(
    messages: readonly GoalsExtractionEvidenceMessage[],
    activeGoals: GoalsWriterGoalContext,
  ): GoalsWriterPromptInput {
    const humanGoals = this.boundedReferences(activeGoals.humanGoals);
    const heartbeatGoals = this.boundedReferences(activeGoals.heartbeatGoals);
    return {
      userMessage: JSON.stringify({
        activeHumanGoals: humanGoals,
        activeHeartbeatGoals: heartbeatGoals,
        messages: messages.map(message => ({
          conversationId: message.conversationId,
          seq: message.seq,
          createdAt: message.createdAt instanceof Date ? message.createdAt.toISOString() : message.createdAt,
          text: message.text,
          ...(message.evidenceKind ? { evidenceKind: message.evidenceKind } : {}),
        })),
      }),
      targetGoalIds: [...new Set([...humanGoals, ...heartbeatGoals].map(goal => goal.id))],
    };
  }

  private boundedReferences(goals: readonly GoalsWriterGoalReference[]): GoalsWriterGoalReference[] {
    return goals.slice(0, GoalsWriterPrompt.MAX_GOALS_PER_KIND)
      .filter(goal => typeof goal.id === 'string' && goal.id.trim() && goal.id.length <= 128 && typeof goal.text === 'string' && goal.text.trim())
      .map(goal => ({ id: goal.id, text: goal.text.slice(0, GoalsWriterPrompt.MAX_GOAL_TEXT_CHARS) }));
  }
}
