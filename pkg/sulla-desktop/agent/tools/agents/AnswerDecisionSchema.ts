// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { InputSchemaDef } from '../ToolTypes';

export const answerDecisionSchema: InputSchemaDef = {
  decisionId: { type: 'string', description: 'The decision id from the holder notification.' },
  action: { type: 'enum', enum: ['answer', 'pass'], description: 'Answer or pass a plain question.' },
  answers: { type: 'array', optional: true, items: { type: 'object', properties: {
    question: { type: 'string', description: 'Exact original question text, required when supplying selection.' },
    selected: { type: 'array', items: { type: 'string' }, description: 'Answer text for legacy clients; must match the projection of selection when provided.' },
    selection: { type: 'object', optional: true, properties: {
      choices: { type: 'array', items: { type: 'string' }, description: 'Exact option labels, excluding custom text.' },
      freeText: { type: 'string', optional: true, description: 'Custom answer text, if any.' },
    } },
  } } },
  note: { type: 'string', optional: true, description: 'A short plain-text pass note (stored up to 500 characters).' },
};
