// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Compatibility projection of explicit choices and an optional custom response. */
export class DecisionAnswerSelection {
  static project(choices: readonly string[], freeText: string, multiSelect: boolean): string[] {
    const text = freeText.trim();
    if (multiSelect) return text ? [...choices, text] : [...choices];
    if (!choices.length) return text ? [text] : [];
    return [text ? `${ choices[0] } (${ text })` : choices[0]];
  }
}
