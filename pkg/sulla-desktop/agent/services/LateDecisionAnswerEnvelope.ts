// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionAnswerItem, DecisionRecord } from '@pkg/shared/decisions';

/** Format persisted question context as data, without interpreting legacy answer strings. */
export class LateDecisionAnswerEnvelope {
  format(record: DecisionRecord, answers: DecisionAnswerItem[]): string {
    const actor = record.answeredBy;
    const answeredBy = actor?.kind === 'agent'
      ? { kind: actor.kind, agentId: actor.agentId, threadId: actor.threadId, label: actor.label }
      : actor?.kind === 'human' ? { kind: actor.kind } : null;
    const settledAt = record.settledAt ?? record.route?.history?.findLast(event => event.action === 'answered')?.at ?? null;
    const questions = (record.questions ?? []).map((question, index) => ({
      question: question.question,
      header: question.header,
      multiSelect: question.multiSelect,
      freeTextQuestion: question.freeText,
      options: question.options?.map(option => ({ label: option.label, description: option.description })),
      selected: answers[index]?.selected ?? [],
      ...(answers[index]?.selection ? { selection: answers[index].selection } : {}),
    }));
    return `[Decision answer — JSON data]
${ JSON.stringify({ decisionId: record.id, title: record.title, answeredBy, settledAt, questions }) }`;
  }
}
