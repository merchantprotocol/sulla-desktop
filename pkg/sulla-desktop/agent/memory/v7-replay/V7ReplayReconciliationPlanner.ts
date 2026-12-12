// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';
import type {
  ReadonlyJsonValue,
  V7ReplayRawRow,
  V7ReplayRelation,
  V7ReplaySourceSnapshot,
} from './V7ReplaySource';

export interface V7ReplayCanonicalIdentity {
  readonly relation: V7ReplayRelation;
  readonly key: string;
  readonly fields: readonly string[];
  readonly values: readonly string[];
}

export interface V7ReplayPlanRow {
  readonly sourceRow: V7ReplayRawRow;
  readonly identity: V7ReplayCanonicalIdentity;
  readonly valueSha256: string;
}

export interface V7ReplayDuplicate {
  readonly sourceRow: V7ReplayRawRow;
  readonly retainedSourceOrdinal: number;
  readonly identity: V7ReplayCanonicalIdentity;
}

export interface V7ReplayQuarantine {
  readonly sourceRow: V7ReplayRawRow;
  readonly reason: string;
  readonly identity?: V7ReplayCanonicalIdentity;
}

export interface V7ReplayReconciliationPlan {
  readonly sourceLabel: string;
  readonly sourceSha256: string;
  readonly parserVersion: number;
  readonly rows: readonly V7ReplayPlanRow[];
  readonly duplicates: readonly V7ReplayDuplicate[];
  readonly quarantined: readonly V7ReplayQuarantine[];
  readonly omissions: V7ReplaySourceSnapshot['omissions'];
  readonly counts: Readonly<{
    sourceRows: number;
    plannedRows: number;
    identicalDuplicates: number;
    quarantinedRows: number;
  }>;
}

/** Resolves stable source primary keys before any target storage is consulted. */
export class V7ReplayReconciliationPlanner {
  plan(source: V7ReplaySourceSnapshot): V7ReplayReconciliationPlan {
    const groups = new Map<string, V7ReplayPlanRow[]>();
    const quarantined: V7ReplayQuarantine[] = [];

    for (const sourceRow of source.rows) {
      if (sourceRow.parseIssue) {
        quarantined.push(Object.freeze({ sourceRow, reason: sourceRow.parseIssue }));
        continue;
      }
      const identityResult = this.identityFor(sourceRow);
      if ('reason' in identityResult) {
        quarantined.push(Object.freeze({ sourceRow, reason: identityResult.reason }));
        continue;
      }
      const candidate = Object.freeze({
        sourceRow,
        identity: identityResult.identity,
        valueSha256: this.sha256(this.canonicalJson(sourceRow.value)),
      });
      const existing = groups.get(candidate.identity.key) ?? [];
      existing.push(candidate);
      groups.set(candidate.identity.key, existing);
    }

    const rows: V7ReplayPlanRow[] = [];
    const duplicates: V7ReplayDuplicate[] = [];
    for (const candidates of groups.values()) {
      if (candidates.length === 1) {
        rows.push(candidates[0]);
        continue;
      }

      const first = candidates[0];
      if (candidates.every((candidate) => candidate.valueSha256 === first.valueSha256)) {
        rows.push(first);
        for (const duplicate of candidates.slice(1)) {
          duplicates.push(Object.freeze({
            sourceRow: duplicate.sourceRow,
            retainedSourceOrdinal: first.sourceRow.sourceOrdinal,
            identity: first.identity,
          }));
        }
        continue;
      }

      for (const conflict of candidates) {
        quarantined.push(Object.freeze({
          sourceRow: conflict.sourceRow,
          identity: conflict.identity,
          reason: 'conflicting source rows share one canonical primary key',
        }));
      }
    }

    rows.sort((left, right) => this.compareRows(left, right));
    duplicates.sort((left, right) => this.compareSourceRows(left.sourceRow, right.sourceRow));
    quarantined.sort((left, right) => this.compareSourceRows(left.sourceRow, right.sourceRow));

    return Object.freeze({
      sourceLabel: source.sourceLabel,
      sourceSha256: source.sourceSha256,
      parserVersion: source.parserVersion,
      rows: Object.freeze(rows),
      duplicates: Object.freeze(duplicates),
      quarantined: Object.freeze(quarantined),
      omissions: source.omissions,
      counts: Object.freeze({
        sourceRows: source.rows.length,
        plannedRows: rows.length,
        identicalDuplicates: duplicates.length,
        quarantinedRows: quarantined.length,
      }),
    });
  }

  private identityFor(
    sourceRow: V7ReplayRawRow
  ): { identity: V7ReplayCanonicalIdentity } | { reason: string } {
    if (!sourceRow.value || typeof sourceRow.value !== 'object' || Array.isArray(sourceRow.value)) {
      return { reason: 'row is not a JSON object' };
    }
    const fields = this.primaryKeyFields(sourceRow.relation);
    const values: string[] = [];
    for (const field of fields) {
      const value = (sourceRow.value as { readonly [key: string]: ReadonlyJsonValue })[field];
      const normalized = this.normalizeKey(value, field);
      if ('reason' in normalized) return normalized;
      values.push(normalized.value);
    }
    const frozenFields = Object.freeze(fields);
    const frozenValues = Object.freeze(values);
    return {
      identity: Object.freeze({
        relation: sourceRow.relation,
        fields: frozenFields,
        values: frozenValues,
        key: JSON.stringify([sourceRow.relation, ...values]),
      }),
    };
  }

  private primaryKeyFields(relation: V7ReplayRelation): string[] {
    switch (relation) {
      case 'subjects': return ['slug'];
      case 'episodes': return ['id'];
      case 'items': return ['id'];
      case 'evidence': return ['item_id', 'episode_id'];
      case 'overviews': return ['subject', 'ts'];
      case 'skills': return ['slug', 'version_ts'];
      case 'gaps': return ['id'];
    }
    throw new Error(`Unsupported v7 replay relation ${relation}`);
  }

  private normalizeKey(
    value: ReadonlyJsonValue | undefined,
    field: string
  ): { value: string } | { reason: string } {
    if (typeof value === 'string' && value.trim().length > 0) return { value };
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
      return { value: String(value) };
    }
    return { reason: `primary key ${field} is missing or not an exact string/safe integer` };
  }

  private canonicalJson(value: ReadonlyJsonValue): string {
    if (value === null || typeof value !== 'object') {
      const serialized = JSON.stringify(value);
      if (serialized === undefined) throw new Error('V7 replay values must be valid JSON values');
      return serialized;
    }
    if (Array.isArray(value)) {
      return `[${value.map((entry) => this.canonicalJson(entry)).join(',')}]`;
    }
    const record = value as { readonly [key: string]: ReadonlyJsonValue };
    return `{${Object.keys(record).sort().map((key) =>
      `${JSON.stringify(key)}:${this.canonicalJson(record[key])}`
    ).join(',')}}`;
  }

  private sha256(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex');
  }

  private compareRows(left: V7ReplayPlanRow, right: V7ReplayPlanRow): number {
    return left.identity.key.localeCompare(right.identity.key);
  }

  private compareSourceRows(left: V7ReplayRawRow, right: V7ReplayRawRow): number {
    return left.relation.localeCompare(right.relation) || left.sourceOrdinal - right.sourceOrdinal;
  }
}
