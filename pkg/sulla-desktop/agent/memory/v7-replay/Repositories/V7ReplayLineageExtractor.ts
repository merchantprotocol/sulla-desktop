// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type {
  V7ReplayCanonicalIdentity,
  V7ReplayPlanRow,
} from '../V7ReplayReconciliationPlanner';
import type {
  ReadonlyJsonValue,
  V7ReplayRawRow,
  V7ReplayRelation,
} from '../V7ReplaySource';

export interface V7ReplayLineageEdge {
  readonly sourceIdentity?: V7ReplayCanonicalIdentity;
  readonly sourceField: string;
  readonly targetRelation?: V7ReplayRelation;
  readonly targetIdentityKey?: string;
  readonly targetValue: ReadonlyJsonValue;
  readonly edgeKind: 'foreign_key' | 'correction' | 'soft_reference' | 'opaque';
  readonly resolution: 'retained_unresolved' | 'ambiguous_source';
}

/** Captures known typed references without rewriting rows or mutating their targets. */
export class V7ReplayLineageExtractor {
  extract(row: V7ReplayRawRow, identity?: V7ReplayPlanRow['identity']): readonly V7ReplayLineageEdge[] {
    if (!row.value || typeof row.value !== 'object' || Array.isArray(row.value)) return Object.freeze([]);
    const value = row.value as { readonly [key: string]: ReadonlyJsonValue };
    const edges: V7ReplayLineageEdge[] = [];
    const add = (
      field: string,
      targetRelation: V7ReplayRelation | undefined,
      edgeKind: V7ReplayLineageEdge['edgeKind'],
      rawValue: ReadonlyJsonValue | undefined
    ): void => {
      if (rawValue === undefined || rawValue === null) return;
      const values = Array.isArray(rawValue) ? rawValue : [rawValue];
      values.forEach((targetValue, ordinal) => {
        if (targetValue === null) return;
        const sourceField = Array.isArray(rawValue) ? field + '[' + ordinal + ']' : field;
        const targetIdentityKey = targetRelation && targetRelation !== 'skills' && typeof targetValue === 'string'
          ? JSON.stringify([targetRelation, targetValue])
          : undefined;
        edges.push(Object.freeze({
          ...(identity ? { sourceIdentity: identity } : {}),
          sourceField,
          ...(targetRelation ? { targetRelation } : {}),
          ...(targetIdentityKey ? { targetIdentityKey } : {}),
          targetValue,
          edgeKind,
          resolution: row.parseIssue ? 'ambiguous_source' : 'retained_unresolved',
        }));
      });
    };

    switch (row.relation) {
      case 'subjects':
        add('parent', 'subjects', 'foreign_key', value.parent);
        break;
      case 'episodes':
        add('keys', 'subjects', 'foreign_key', value.keys);
        add('superseded_by', 'episodes', 'correction', value.superseded_by);
        add('refs', undefined, 'opaque', value.refs);
        break;
      case 'items':
        add('scope', 'subjects', 'foreign_key', value.scope);
        add('supersedes', 'items', 'correction', value.supersedes);
        add('superseded_by', 'items', 'correction', value.superseded_by);
        add('skill_slug', 'skills', 'soft_reference', value.skill_slug);
        break;
      case 'evidence':
        add('item_id', 'items', 'foreign_key', value.item_id);
        add('episode_id', 'episodes', 'foreign_key', value.episode_id);
        break;
      case 'overviews':
        add('subject', 'subjects', 'foreign_key', value.subject);
        break;
      case 'skills':
        add('scope', 'subjects', 'foreign_key', value.scope);
        break;
      case 'gaps':
        add('item_id', 'items', 'soft_reference', value.item_id);
        add('new_item_id', 'items', 'soft_reference', value.new_item_id);
        add('resolved_by', undefined, 'opaque', value.resolved_by);
        break;
    }
    return Object.freeze(edges);
  }
}
