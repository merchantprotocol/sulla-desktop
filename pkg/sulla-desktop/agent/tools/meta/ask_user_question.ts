// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * ask_user_question — save one or more persistent decision questions, or mark
 * an already-open plain question card as answered after the human replied in
 * plain chat. The question shows as an answerable card in this chat and in
 * Decide. Plain questions from delegated agents route to their parent first;
 * the tool returns a receipt immediately without parking the asking agent. The
 * answer arrives later as ordinary input in the original conversation.
 *
 * This is the single logical question tool exposed both as an in-process
 * graph tool and through the Sulla CLI catalog. Its caller identity is the
 * current graph/session, so a delegated child never asks as its root chat, and
 * resolveAnsweredInChat binds strictly to the verified session thread.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { BaseTool, type InputSchemaDef, type ToolResponse } from '../base';

import { decisionService } from '@pkg/agent/services/DecisionService';
import type { DismissOutdatedQuestionInput, ResolveQuestionInChatInput } from '@pkg/agent/services/QuestionChatSyncService';
import type { QuestionChatResolvePort } from '../toolDecisionPort';
import {
  formatQuestionReceipt,
  normalizeQuestions,
  QuestionReceiptPolicy,
} from './askUserQuestionShared';

export class AskUserQuestionWorker extends BaseTool {
  private readonly invocationThread = new AsyncLocalStorage<string>();

  constructor(private readonly resolvePort?: QuestionChatResolvePort) {
    super();
  }

  name = 'ask_user_question';
  description = 'Save a persistent question card in the asker’s thread or, for a delegated agent, its direct parent’s thread, and in Decide. Any ancestor in the delegation chain or the human may answer any question. The tool returns immediately without parking the asker; continue independent work or end the turn naturally, and do decision-dependent work only after the answer arrives as ordinary later input. Replies identify who answered. When the human answers an open plain question in chat instead of clicking the card, call ask_user_question with resolveAnsweredInChat ({ decisionId, answerSummary }) to keep the inline card and Decide in sync (never for approvals or task: true cards). When an open question or task card shown in <open_questions> is outdated, superseded, or no longer needed after the human replied, call ask_user_question with dismissOutdatedInChat ({ decisionId, reason }).';

  schemaDef: InputSchemaDef = {
    questions: {
      type:        'array',
      optional:    true,
      description: '1–4 questions to ask. Each renders as its own card with selectable options. Mutually exclusive with resolveAnsweredInChat.',
      items:       {
        type:       'object',
        properties: {
          question:    { type: 'string', description: 'The full question text shown to the user.' },
          header:      { type: 'string', description: 'Short label/chip shown above the question (≤ ~12 chars), e.g. "Auth method".' },
          multiSelect: { type: 'boolean', description: 'Set true to let the user pick multiple options. Default false (single choice).' },
          task:        { type: 'boolean', description: 'Set true when you need the user to DO something you cannot (run a command on their Mac, set a secret, sign in, approve something outside Sulla). Renders a task card with a Done button; options default to Done.' },
          command:     { type: 'string', description: 'For a task: the exact shell command for the user to run, shown with a Copy button. Never include secret values.' },
          freeText:    { type: 'boolean', optional: true, description: 'Set true for an open-text question the user answers in their own words. Options become optional suggestions.' },
          options:     {
            type:        'array',
            description: '2–4 distinct options the user can choose from.',
            items:       {
              type:       'object',
              properties: {
                label:       { type: 'string', description: 'The option text the user selects.' },
                description: { type: 'string', description: 'Optional one-line explanation of what this option means or implies.' },
              },
            },
          },
        },
      },
    },
    resolveAnsweredInChat: {
      type:        'object',
      optional:    true,
      description: 'Mark an open plain question card in this conversation as answered in chat after the human replied directly in chat instead of clicking the card. Mutually exclusive with questions and dismissOutdatedInChat. Never applies to approvals, publish requests, or task: true cards.',
      properties:  {
        decisionId:    { type: 'string', description: 'The decision id of the open plain question card that the human already answered in chat.' },
        answerSummary: { type: 'string', optional: true, description: 'Short plain-text summary of what the human answered in chat (capped at 1000 characters).' },
        answers:       {
          type:        'array',
          optional:    true,
          description: 'Structured per-question answers for multi-question cards.',
          items:       {
            type:       'object',
            properties: {
              question: { type: 'string' },
              selected: { type: 'array', items: { type: 'string' } },
            },
          },
        },
      },
    },
    dismissOutdatedInChat: {
      type:        'object',
      optional:    true,
      description: 'Expire an open question or task card shown in <open_questions> as outdated, superseded, or no longer needed after the human replied. Mutually exclusive with questions and resolveAnsweredInChat. Never applies to approvals, publish requests, or delegated agent questions.',
      properties:  {
        decisionId: { type: 'string', description: 'The decision id of the open question or task card that is no longer relevant.' },
        reason:     { type: 'string', optional: true, description: 'Short plain-text reason why the card is outdated or superseded (capped at 1000 characters).' },
      },
    },
    timeoutMs: {
      type:        'number',
      optional:    true,
      description: 'Legacy compatibility field. Questions no longer expire while waiting for the user.',
    },
  };

  override async invoke(input: unknown, state?: any) {
    const threadId = typeof state?.metadata?.threadId === 'string' ? state.metadata.threadId.trim() : '';
    if (threadId) {
      return this.invocationThread.run(threadId, () => super.invoke(input, state));
    }
    return super.invoke(input, state);
  }

  /** The authenticated CLI dispatch passes its resolved session thread per call, never via shared worker state. */
  async callWithVerifiedSession(threadId: string | undefined, rawInput: unknown) {
    const verified = typeof threadId === 'string' ? threadId.trim() : '';
    if (verified) {
      return this.invocationThread.run(verified, () => this.call(rawInput));
    }
    return this.call(rawInput);
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const hasResolve = input?.resolveAnsweredInChat !== undefined;
    const hasDismiss = input?.dismissOutdatedInChat !== undefined;
    const hasQuestions = input?.questions !== undefined;

    if ([hasResolve, hasDismiss, hasQuestions].filter(Boolean).length > 1) {
      return {
        successBoolean: false,
        responseString: 'ask_user_question: pass only one of `questions`, `resolveAnsweredInChat`, or `dismissOutdatedInChat`.',
      };
    }

    if (hasResolve) {
      const verifiedThreadId = this.invocationThread.getStore();
      if (!verifiedThreadId || (this.executionContext?.thread_id && this.executionContext.thread_id !== verifiedThreadId)) {
        return {
          successBoolean: false,
          responseString: 'ask_user_question resolveAnsweredInChat requires a verified tool session.',
        };
      }
      const raw = input.resolveAnsweredInChat as ResolveQuestionInChatInput;
      const outcome = await (this.resolvePort ?? decisionService).resolveQuestionInChat(verifiedThreadId, {
        decisionId: raw.decisionId,
        ...(raw.answerSummary !== undefined ? { answerSummary: raw.answerSummary } : {}),
        ...(raw.answers !== undefined ? { answers: raw.answers } : {}),
      });
      return {
        successBoolean: outcome.settled,
        responseString: outcome.settled
          ? 'Question card marked answered in chat.'
          : outcome.reason ?? 'Question card could not be resolved.',
      };
    }

    if (hasDismiss) {
      const verifiedThreadId = this.invocationThread.getStore();
      if (!verifiedThreadId || (this.executionContext?.thread_id && this.executionContext.thread_id !== verifiedThreadId)) {
        return {
          successBoolean: false,
          responseString: 'ask_user_question dismissOutdatedInChat requires a verified tool session.',
        };
      }
      const raw = input.dismissOutdatedInChat as DismissOutdatedQuestionInput;
      const dismiss = this.resolvePort
        ? this.resolvePort.dismissOutdatedQuestionInChat?.bind(this.resolvePort)
        : decisionService.dismissOutdatedQuestionInChat.bind(decisionService);
      if (!dismiss) {
        return {
          successBoolean: false,
          responseString: 'Dismissing outdated question cards is unavailable in this runtime.',
        };
      }
      const outcome = await dismiss(verifiedThreadId, {
        decisionId: raw.decisionId,
        ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
      });
      return {
        successBoolean: outcome.settled,
        responseString: outcome.settled
          ? 'Outdated question card expired.'
          : outcome.reason ?? 'Question card could not be dismissed.',
      };
    }

    if (!hasQuestions) {
      return {
        successBoolean: false,
        responseString: 'ask_user_question: pass one of `questions`, `resolveAnsweredInChat`, or `dismissOutdatedInChat`.',
      };
    }

    const { questions, error } = normalizeQuestions(input);
    if (error) {
      return { successBoolean: false, responseString: error };
    }

    const { record } = await decisionService.requestQuestion({
      title:          questions[0].question,
      questions,
      conversationId: this.invocationThread.getStore() || this.state?.metadata?.threadId || '',
      channel:        this.state?.metadata?.wsChannel || '',
      payload:        { askedVia: 'ask_user_question' },
    }, this.state?.metadata?.options?.abort?.signal);
    // DecisionService saved and delivered this decision's one chat card; the tool returns a receipt only.
    return { successBoolean: true, responseString: formatQuestionReceipt(record.id, ['queued', 'processing'].includes(record.answerDelivery ?? ''), new QuestionReceiptPolicy().parentMayAnswer(record)) };
  }
}
