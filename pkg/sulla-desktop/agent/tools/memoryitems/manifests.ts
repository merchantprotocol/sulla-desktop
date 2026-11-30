// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ToolManifest } from '../registry';

/** Find and soft-retire subject-memory items and skills (what recall feeds to agents). */
export const memoryItemToolManifests: ToolManifest[] = [
  {
    name:        'search_items',
    category:    'memory',
    description: 'Find subject-memory items and skills (the remembered rules, conclusions and skills agents receive in brain_memory and skills.md) by text, to get their ids. Skill ids look like skill:<slug>. Every word must match. Read-only.',
    schemaDef:   {
      query:           { type: 'string', description: 'Words to find in the item text, or an exact item id.' },
      subject:         { type: 'string', optional: true, description: 'Only items scoped to this subject slug.' },
      include_retired: { type: 'boolean', optional: true, description: 'Also return retired or superseded items. Default false.' },
      limit:           { type: 'number', optional: true, description: 'Max results, 1-100. Default 20.' },
    },
    operationTypes: ['read'],
    loader:         () => import('./search_items'),
  },
  {
    name:        'retire_item',
    category:    'memory',
    description: 'Soft-retire a subject-memory item or skill (id skill:<slug>) so agents stop recalling it, optionally replacing it with new text in the same subject. Nothing is deleted; rows, versions and history stay recoverable. Retiring an already-retired id is a no-op.',
    schemaDef:   {
      id:               { type: 'string', description: 'Item id, or skill:<slug>, from memory/search_items.' },
      reason:           { type: 'string', description: 'Why the item is retired; stored on the row.' },
      replacement_text: { type: 'string', optional: true, description: 'New text that supersedes the retired one: a new item, or a new active version of the skill body.' },
      replacement_kind: { type: 'string', optional: true, enum: ['do', 'dont', 'preference', 'direction', 'lesson'], description: "Replacement rule kind for items. Defaults to the retired item's kind. Ignored for skills." },
    },
    operationTypes: ['update'],
    loader:         () => import('./retire_item'),
  },
];
