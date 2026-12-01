// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { DecisionAnswerSelection } from '@pkg/shared/DecisionAnswerSelection';
import type { DecisionAnswerItem } from '@pkg/shared/decisions';

export function answerSelection(picked: readonly string[], other: string, multiSelect: boolean): string[] {
  return DecisionAnswerSelection.project(picked, other, multiSelect);
}

export function explicitQuestionAnswer(question: string, choices: readonly string[], other: string, multiSelect: boolean): DecisionAnswerItem {
  const freeText = other.trim();
  return {
    question,
    selected: answerSelection(choices, freeText, multiSelect),
    selection: { choices: [...choices], ...(freeText ? { freeText } : {}) },
  };
}
