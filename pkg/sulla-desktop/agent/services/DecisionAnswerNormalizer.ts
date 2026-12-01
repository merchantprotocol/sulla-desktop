// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { DecisionAnswerSelection } from '@pkg/shared/DecisionAnswerSelection';
import type { DecisionAnswerItem, DecisionRecord, DecisionResponse } from '@pkg/shared/decisions';

/** Validate renderer and tool data against the original, server-stored questions. */
export class DecisionAnswerNormalizer {
  normalize(record: DecisionRecord, answers: DecisionResponse['answers']): DecisionAnswerItem[] {
    const questions = record.questions ?? [];
    if (!Array.isArray(answers) || answers.length !== questions.length) throw new Error('Answer every question');
    return questions.map((question, index) => {
      const answer = answers[index];
      const selected = answer?.selected;
      if (!Array.isArray(selected) || !selected.length || (!question.multiSelect && selected.length !== 1) ||
          Array.from(selected).some(value => !this.isText(value))) throw new Error('Answer could not be recorded.');
      const normalized = { question: question.question, selected: selected.map(value => value.trim()) };
      if (answer.selection === undefined) return normalized;
      const selection = answer.selection;
      if (answer.question !== question.question || !selection || !Array.isArray(selection.choices) ||
          Array.from(selection.choices).some(choice => !this.isText(choice) || !question.options.some(option => option.label === choice)) ||
          new Set(selection.choices).size !== selection.choices.length ||
          (!question.multiSelect && selection.choices.length > 1) ||
          ((question.freeText || question.task) && selection.choices.length !== 0) ||
          (selection.freeText !== undefined && !this.isText(selection.freeText))) throw new Error('Answer could not be recorded.');
      const freeText = selection.freeText?.trim();
      const projected = DecisionAnswerSelection.project(selection.choices, freeText ?? '', !!question.multiSelect).map(value => value.trim());
      if (projected.length !== normalized.selected.length || projected.some((value, i) => value !== normalized.selected[i])) throw new Error('Answer could not be recorded.');
      return { ...normalized, selection: { choices: [...selection.choices], ...(freeText !== undefined ? { freeText } : {}) } };
    });
  }

  private isText(value: unknown): value is string {
    return typeof value === 'string' && !!value.trim() && value.length <= 10000;
  }
}
