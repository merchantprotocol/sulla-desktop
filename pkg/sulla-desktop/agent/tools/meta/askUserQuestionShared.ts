// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Shared helpers for the `ask_user_question` capability.
 *
 * Two call-sites use these:
 *   1. The in-process BaseTool `ask_user_question` (ask_user_question.ts),
 *      invoked when any model in our own agent loop (Anthropic, OpenAI,
 *      Google, …) emits the tool call.
 *   2. The `ask_user_question` MCP tool (MCPServerHost.ts), invoked by
 *      claude-code's inner loop — Claude's native AskUserQuestion is
 *      disallowed so it reciprocates through ours instead.
 *
 * Both normalize the model's input into a `UserQuestion[]` and hand it to
 * DecisionService.requestQuestion, which saves the Decide row and its one
 * `tool_question` chat card together. Neither caller emits a card itself.
 */

import type {
  UserQuestion,
  UserQuestionOption,
  UserQuestionResolution,
} from '@pkg/agent/services/ApprovalService';
import type { DecisionRecord } from '@pkg/shared/decisions';

export const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
export const MIN_TIMEOUT_MS = 5 * 1000;
export const MAX_TIMEOUT_MS = 30 * 60 * 1000;

/** Clamp a caller-supplied timeout into the allowed band, falling back to
 *  the default when absent or non-numeric. */
export function clampTimeout(raw: unknown): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0
    ? Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, n))
    : DEFAULT_TIMEOUT_MS;
}

/**
 * Coerce loose model output into a validated `UserQuestion[]`. Accepts the
 * canonical `{ questions: [...] }` shape and is forgiving about types
 * (strings, missing headers, etc.). Returns an error string when nothing
 * usable could be extracted so the caller can return a tool error.
 */
export function normalizeQuestions(input: any): { questions: UserQuestion[]; error?: string } {
  const rawList: any[] = Array.isArray(input?.questions)
    ? input.questions
    : Array.isArray(input)
      ? input
      : [];

  if (rawList.length === 0) {
    return { questions: [], error: 'ask_user_question: `questions` must be a non-empty array.' };
  }

  const questions: UserQuestion[] = [];
  for (const q of rawList.slice(0, 4)) {
    const question = typeof q?.question === 'string' ? q.question.trim() : '';
    if (!question) continue;

    const header = typeof q?.header === 'string' && q.header.trim() ? q.header.trim() : undefined;
    const multiSelect = q?.multiSelect === true;

    const rawOptions: any[] = Array.isArray(q?.options) ? q.options : [];
    const options: UserQuestionOption[] = [];
    for (const o of rawOptions.slice(0, 8)) {
      // Allow both { label, description } objects and bare strings.
      if (typeof o === 'string') {
        const label = o.trim();
        if (label) options.push({ label });
        continue;
      }
      const label = typeof o?.label === 'string' ? o.label.trim() : '';
      if (!label) continue;
      const description = typeof o?.description === 'string' && o.description.trim()
        ? o.description.trim()
        : undefined;
      options.push({ label, description });
    }

    // A task is something the user does, not picks: it is answered with Done.
    const task = q?.task === true;
    const command = task && typeof q?.command === 'string' && q.command.trim() ? q.command.trim().slice(0, 4000) : undefined;
    if (task && !options.some(o => /^done$/i.test(o.label))) options.unshift({ label: 'Done' });
    // An open-text question is answered in the human's own words; its options (if any) are suggestions.
    const freeText = !task && q?.freeText === true;
    if (options.length === 0 && !freeText) continue;
    questions.push({
      question, header, multiSelect: task ? false : multiSelect, options,
      ...(task ? { task, ...(command ? { command } : {}) } : {}),
      ...(freeText ? { freeText } : {}),
    });
  }

  if (questions.length === 0) {
    return { questions: [], error: 'ask_user_question: every question needs `question` text and at least one option, or `freeText: true` for an open-text answer.' };
  }

  return { questions };
}

/**
 * Render the user's resolution into a compact, deterministic string the
 * model can read back. Timeouts are reported explicitly so the model knows
 * no choice was made.
 */
export function formatQuestionResolution(
  questions:  UserQuestion[],
  resolution: UserQuestionResolution,
  timeoutMs:  number,
): string {
  if (resolution.status === 'timed_out') {
    return `User did not answer within ${ Math.round(timeoutMs / 1000) }s. The question remains open as a card in this chat and in Decide. This is not an answer or consent. Do not ask it again or assume a selection; continue only unrelated work while its answer is pending.`;
  }

  if (!resolution.answers.length) {
    return 'User dismissed the question without selecting anything.';
  }

  const lines = resolution.answers.map((a) => {
    const label = a.question || 'Question';
    const picked = a.selected.length ? a.selected.join(', ') : '(no selection)';
    return `- ${ label }: ${ picked }`;
  });

  return ['User answered:', ...lines].join('\n');
}

/** A question receipt contains no inferred choice and never asks the model to keep a tool connection open. */
export function formatQuestionReceipt(id: string, answerSaved = false, parentMayAnswer = false): string {
  const state = answerSaved
    ? `The answer is already saved and queued (request ${ id }).`
    : parentMayAnswer
      ? `The question is saved as a card in the direct parent’s chat and in Decide (request ${ id }); it remains open until answered or dismissed.`
      : `The question is saved as a card in this chat and in Decide (request ${ id }); it remains open until answered or dismissed.`;
  const answerer = answerSaved
    ? 'The answer identifies who answered.'
    : parentMayAnswer
      ? 'Any ancestor agent in the asker’s parent chain or the human may answer; replies identify who answered.'
      : 'There is no agent ancestor in the saved route, so the human is the available answerer; replies identify who answered.';
  const chatSyncNote = answerSaved
    ? ''
    : ' If the human answers this plain question directly in chat instead of clicking the card, call ask_user_question with resolveAnsweredInChat ({ decisionId, answerSummary }) using this request id to keep the inline card and Decide in sync.';
  return `${ state } ${ answerer } This request does not park you or keep this tool call open. The answer arrives as ordinary later input in this conversation. You may continue independent work or end the turn naturally; don’t re-ask or infer an answer or consent, and don’t do decision-dependent work until that input arrives.${ chatSyncNote }`;
}

/** Prevents receipts from implying a launch parent exists for top-level agents. */
export class QuestionReceiptPolicy {
  parentMayAnswer(record: Pick<DecisionRecord, 'route'>): boolean {
    return record.route?.chain.some(entry => entry.kind === 'agent') ?? false;
  }
}
