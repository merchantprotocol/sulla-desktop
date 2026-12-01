// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ToolManifest } from '../registry';

/** Find, soft-retire and edit subject-memory items and skills (what recall feeds to agents). */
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
  {
    name:        'edit_item',
    category:    'memory',
    description: 'Edit a subject-memory item or skill (id skill:<slug>) by superseding it: a new version carries the changes, the old one stays as history and drops out of recall. Records who, when and why. For a skill you can also retitle it (label) and change when it fires (trigger_when, trigger_actions, trigger_phrases); fields you leave out, including the body, carry over unchanged. Give at least one of text, kind, why, scope, subject, label, trigger_when, trigger_actions or trigger_phrases.',
    schemaDef:   {
      id:              { type: 'string', description: 'Item id, or skill:<slug>, from memory/search_items.' },
      reason:          { type: 'string', description: 'Why the memory is changing; stored for audit.' },
      text:            { type: 'string', optional: true, description: 'New text (item text, or skill body).' },
      kind:            { type: 'string', optional: true, description: "Items only: DO, DON'T, DECIDED, LESSON or PREFERENCE (or do, dont, direction, lesson, preference)." },
      why:             { type: 'string', optional: true, description: 'Items only: new rationale.' },
      scope:           { type: 'array', optional: true, items: { type: 'string' }, description: 'New subject slugs.' },
      subject:         { type: 'string', optional: true, description: 'Shorthand for a single-subject scope.' },
      label:           { type: 'string', optional: true, description: 'Skills only: new title shown in recall and search.' },
      trigger_when:    { type: 'string', optional: true, description: 'Skills only: new sentence saying when the skill applies.' },
      trigger_actions: { type: 'array', optional: true, items: { type: 'string' }, description: 'Skills only: replaces the action triggers ([] clears them).' },
      trigger_phrases: { type: 'array', optional: true, items: { type: 'string' }, description: 'Skills only: replaces the phrase triggers ([] clears them).' },
    },
    operationTypes: ['update'],
    loader:         () => import('./edit_item'),
  },
];
