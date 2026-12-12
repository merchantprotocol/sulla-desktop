// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { AsyncLocalStorage } from 'node:async_hooks';
import { BaseTool, type ToolResponse } from '../base';
import type { DecisionResponse } from '@pkg/shared/decisions';
import { toolDecisionPort, type QuestionChatResolvePort } from '../toolDecisionPort';

const MAX_SUMMARY_CHARS = 1_000;

/** Current-call identity comes from an active graph invocation or verified tool session only. */
export class ResolveQuestionInChatWorker extends BaseTool {
  constructor(private readonly decisions: QuestionChatResolvePort = toolDecisionPort.resolveQuestionChatPort()) { super() }

  name = 'resolve_question_in_chat';
  description = 'Mark an open plain question card in this conversation as answered in chat after the human replied directly in chat instead of clicking the card. Keeps the inline card, For You panel, and Needs-you badge in sync. Never applies to approvals, publish requests, or task: true cards.';
  schemaDef = {
    decisionId: { type: 'string' as const, description: 'The decision id of the open question card that the human already answered in chat.' },
    answerSummary: { type: 'string' as const, optional: true, description: 'Short plain-text summary of what the human answered in chat (capped at 1000 characters).' },
    answers: {
      type:        'array' as const,
      optional:    true,
      description: 'Structured per-question answers for multi-question cards.',
      items:       {
        type:       'object' as const,
        properties: {
          question: { type: 'string' as const },
          selected: { type: 'array' as const, items: { type: 'string' as const } },
        },
      },
    },
  };

  private readonly invocationThread = new AsyncLocalStorage<string>();

  override async invoke(input: unknown, state?: any) {
    const threadId = state?.metadata?.threadId;
    if (typeof threadId !== 'string' || !threadId.trim()) {
      return { toolName: this.name || 'resolve_question_in_chat', success: false, error: 'meta/resolve_question_in_chat requires a verified tool session.' };
    }
    return this.invocationThread.run(threadId.trim(), () => super.invoke(input, state));
  }

  override async call(rawInput: unknown) {
    const threadId = this.invocationThread.getStore();
    if (!threadId || (this.executionContext?.thread_id && this.executionContext.thread_id !== threadId)) {
      return { toolName: this.name || 'resolve_question_in_chat', success: false, error: 'meta/resolve_question_in_chat requires a verified tool session.' };
    }
    return super.call(rawInput);
  }

  /** The authenticated CLI dispatch passes its resolved session thread per call, never via shared worker state. */
  async callWithVerifiedSession(threadId: string | undefined, rawInput: unknown) {
    if (typeof threadId !== 'string' || !threadId.trim()) {
      return { toolName: this.name || 'resolve_question_in_chat', success: false, error: 'meta/resolve_question_in_chat requires a verified tool session.' };
    }
    return this.invocationThread.run(threadId.trim(), () => this.call(rawInput));
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const threadId = this.invocationThread.getStore();
    if (!threadId) return { successBoolean: false, responseString: 'A verified tool session is required.' };
    const decisionId = String(input.decisionId ?? '').trim();
    if (!decisionId || decisionId.length > 300) return { successBoolean: false, responseString: 'A valid decisionId is required.' };
    const answerSummary = typeof input.answerSummary === 'string'
      ? input.answerSummary.trim().slice(0, MAX_SUMMARY_CHARS)
      : undefined;
    const answers = Array.isArray(input.answers) ? input.answers as DecisionResponse['answers'] : undefined;
    const outcome = await this.decisions.resolveQuestionInChat(threadId, {
      decisionId,
      ...(answerSummary ? { answerSummary } : {}),
      ...(answers ? { answers } : {}),
    });
    return {
      successBoolean: outcome.settled,
      responseString: outcome.settled
        ? 'Question card marked answered in chat.'
        : outcome.reason ?? 'Question card could not be resolved.',
    };
  }
}
