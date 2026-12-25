// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { OpenInboxQuestionSummary } from '../repositories/QuestionChatSyncRepository';

export interface OpenQuestionsReader {
  listOpenInboxQuestions(conversationId: string, limit?: number): Promise<OpenInboxQuestionSummary[]>;
}

const MAX_OPEN_QUESTIONS = 10;
const MAX_TITLE_CHARS = 120;

/**
 * Builds the compact per-turn `<open_questions>` context block listing open
 * `route=inbox` question cards for the current conversation so the agent can
 * evaluate relevance and close answered or outdated cards with zero extra LLM calls.
 */
export class OpenQuestionsContextBuilder {
  constructor(private readonly reader: OpenQuestionsReader) {}

  async buildForThread(threadId: string | undefined, nowMs = Date.now()): Promise<string> {
    const trimmed = typeof threadId === 'string' ? threadId.trim() : '';
    if (!trimmed) return '';

    const rows = await this.reader.listOpenInboxQuestions(trimmed, MAX_OPEN_QUESTIONS);
    if (rows.length === 0) return '';

    const lines = rows.map(row => {
      const age = Number.isFinite(row.createdAt) && row.createdAt > 0
        ? this.formatAge(Math.max(0, nowMs - row.createdAt))
        : 'unknown';
      const type = row.isTask ? 'task' : 'question';
      const title = this.cleanTitle(row.title);
      return `- id=${ row.id } | age=${ age } | type=${ type } | "${ title }"`;
    });

    return [
      'Open question cards in this conversation — evaluate whether any were already answered or are now outdated/superseded:',
      ...lines,
      'If answered in chat (type=question): call ask_user_question with resolveAnsweredInChat.',
      'If outdated/superseded/no longer needed (question or task): call ask_user_question with dismissOutdatedInChat.',
      'Leave still-relevant cards open.',
    ].join('\n');
  }

  private cleanTitle(raw: string): string {
    const flat = String(raw ?? '').replace(/\s+/g, ' ').replace(/"/g, "'").trim();
    if (!flat) return 'Question';
    return flat.length > MAX_TITLE_CHARS ? `${ flat.slice(0, MAX_TITLE_CHARS) }…` : flat;
  }

  private formatAge(ms: number): string {
    const minutes = Math.floor(ms / 60_000);
    if (minutes < 1) return '<1m';
    if (minutes < 60) return `${ minutes }m`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${ hours }h`;
    const days = Math.floor(hours / 24);
    return `${ days }d`;
  }
}

/** Lazy default entry point used by SubconsciousMiddleware. */
export async function buildOpenQuestionsContext(threadId: string | undefined, nowMs = Date.now()): Promise<string> {
  if (!threadId || !threadId.trim()) return '';
  const [{ postgresClient }, { QuestionChatSyncRepository }] = await Promise.all([
    import('../database/PostgresClient'),
    import('../repositories/QuestionChatSyncRepository'),
  ]);
  return new OpenQuestionsContextBuilder(new QuestionChatSyncRepository(postgresClient)).buildForThread(threadId, nowMs);
}
