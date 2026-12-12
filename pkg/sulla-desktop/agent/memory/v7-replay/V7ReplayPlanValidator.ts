// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ReadonlyJsonValue, V7ReplayRelation } from './V7ReplaySource';
import type {
  V7ReplayPlanRow,
  V7ReplayQuarantine,
  V7ReplayReconciliationPlan,
} from './V7ReplayReconciliationPlanner';

export interface V7ReplayValidatedPlan extends V7ReplayReconciliationPlan {
  readonly rows: readonly V7ReplayPlanRow[];
  readonly quarantined: readonly V7ReplayQuarantine[];
  readonly counts: V7ReplayReconciliationPlan['counts'] & Readonly<{
    malformedOrUnlinked: number;
  }>;
}

/** Quarantines malformed rows and broken links, then orders FK parents first. */
export class V7ReplayPlanValidator {
  validate(plan: V7ReplayReconciliationPlan): V7ReplayValidatedPlan {
    const quarantined = [...plan.quarantined];
    const rows = new Map<string, V7ReplayPlanRow>();
    for (const row of plan.rows) {
      const problem = this.shapeProblem(row);
      if (problem) quarantined.push(Object.freeze({ sourceRow: row.sourceRow, identity: row.identity, reason: problem }));
      else rows.set(row.identity.key, row);
    }

    let changed = true;
    while (changed) {
      changed = false;
      for (const row of [...rows.values()]) {
        const problem = this.linkProblem(row, rows);
        if (problem) {
          rows.delete(row.identity.key);
          quarantined.push(Object.freeze({ sourceRow: row.sourceRow, identity: row.identity, reason: problem }));
          changed = true;
        }
      }
      const cycles = this.cyclicRows(rows);
      for (const row of cycles) {
        rows.delete(row.identity.key);
        quarantined.push(Object.freeze({
          sourceRow: row.sourceRow,
          identity: row.identity,
          reason: 'cyclic parent/correction dependency cannot be replayed safely',
        }));
        changed = true;
      }
    }

    const ordered = this.orderForForeignKeys(rows);
    quarantined.sort((left, right) =>
      left.sourceRow.relation.localeCompare(right.sourceRow.relation) ||
      left.sourceRow.sourceOrdinal - right.sourceRow.sourceOrdinal
    );
    return Object.freeze({
      ...plan,
      rows: Object.freeze(ordered),
      quarantined: Object.freeze(quarantined),
      counts: Object.freeze({
        ...plan.counts,
        plannedRows: ordered.length,
        quarantinedRows: quarantined.length,
        malformedOrUnlinked: quarantined.length - plan.quarantined.length,
      }),
    });
  }

  private shapeProblem(row: V7ReplayPlanRow): string | undefined {
    if (!this.isRecord(row.sourceRow.value)) return 'row is not a JSON object';
    const value = row.sourceRow.value;
    switch (row.sourceRow.relation) {
      case 'subjects':
        if (!this.string(value.name) || !this.oneOf(value.kind, ['global', 'major', 'project', 'person', 'client', 'system', 'tool']) || !this.stringArray(value.aliases)) return 'subject row has invalid name, kind, or aliases';
        if (!this.nullableString(value.parent) || !this.nullableString(value.overview) || !this.nullableString(value.status) || !this.optionalNullableInteger(value.updated_ts)) return 'subject row has malformed parent or summary fields';
        break;
      case 'episodes':
        if (!this.integer(value.ts) || !this.oneOf(value.source, ['user', 'model', 'software', 'observed']) || !this.string(value.text) || !this.stringArray(value.keys) || !this.stringArray(value.refs) || !this.nullableString(value.conversation_id) || !this.nullableString(value.sentiment) || !this.nullableString(value.worker)) return 'episode row has invalid timestamp, source, text, keys, refs, or nullable field';
        if (value.sentiment !== null && !this.oneOf(value.sentiment, ['correction', 'frustration', 'praise', 'approval', 'neutral'])) return 'episode sentiment is unsupported';
        if (!this.optionalNullableString(value.checkin_key) || !this.optionalNullableString(value.superseded_by) || !this.optionalNullableString(value.superseded_reason) || !this.optionalNullableInteger(value.superseded_ts)) return 'episode supersession fields are malformed';
        break;
      case 'items':
        if (!this.oneOf(value.kind, ['policy', 'conclusion']) || !this.nullableOneOf(value.ptype, ['do', 'dont', 'preference', 'direction', 'lesson']) || !this.string(value.text) || !this.nullableString(value.why) || !this.stringArray(value.scope) || !this.oneOf(value.origin, ['user_stated', 'model_inferred', 'observed_outcome', 'seeded']) || !this.integer(value.ts) || !this.nullableString(value.supersedes) || !this.nullableString(value.superseded_by) || !this.optionalNullableInteger(value.superseded_ts) || typeof value.always_on !== 'boolean' || !this.nullableString(value.skill_slug) || !this.nullableString(value.worker)) return 'memory item row has malformed required fields';
        if (!this.optionalNullableInteger(value.retired_ts) || !this.optionalNullableString(value.retired_reason) || !this.optionalNullableString(value.retired_by) || !this.optionalNullableString(value.changed_by) || !this.optionalNullableString(value.change_reason)) return 'memory item audit fields are malformed';
        break;
      case 'evidence':
        if (!this.string(value.role) || !this.oneOf(value.role, ['origin', 'reinforces', 'contradicts'])) return 'evidence role is unsupported';
        break;
      case 'overviews':
        if (!this.integer(value.ts) || !this.string(value.text) || !this.nullableString(value.status) || !this.nullableString(value.worker)) return 'overview row has malformed fields';
        break;
      case 'skills':
        if (!this.string(value.label) || !this.string(value.trigger_when) || !this.stringArray(value.trigger_actions) || !this.stringArray(value.trigger_phrases) || !this.string(value.body) || !this.stringArray(value.scope) || !this.integer(value.strength) || !this.string(value.status) || !this.nullableString(value.worker)) return 'skill row has malformed fields';
        if (!this.optionalNullableString(value.changed_by) || !this.optionalNullableString(value.change_reason)) return 'skill audit fields are malformed';
        break;
      case 'gaps':
        if (!this.positiveSafeInteger(value.id) || !this.optionalNullableString(value.item_id) || !this.optionalNullableString(value.lens) || !this.optionalNullableString(value.severity) || !this.optionalNullableString(value.finding) || !this.optionalNullableString(value.question) || !this.optionalNullableString(value.who_can_answer) || !this.optionalNullableString(value.reviewer) || !this.optionalNullableString(value.label) || !this.optionalNullableString(value.source) || !this.optionalNullableString(value.case_ref) || !this.optionalNullableString(value.status) || !this.optionalNullableString(value.resolution) || !this.optionalNullableString(value.new_item_id) || !this.optionalNullableString(value.resolved_by)) return 'gap row has malformed fields or a non-exact identifier';
        if (value.created_at !== undefined && value.created_at !== null && typeof value.created_at !== 'string') return 'gap created_at must be a timestamp string';
        if (value.resolved_at !== undefined && value.resolved_at !== null && typeof value.resolved_at !== 'string') return 'gap resolved_at must be a timestamp string';
        break;
    }
    return undefined;
  }

  private linkProblem(row: V7ReplayPlanRow, rows: ReadonlyMap<string, V7ReplayPlanRow>): string | undefined {
    const value = row.sourceRow.value as { readonly [key: string]: ReadonlyJsonValue };
    const has = (relation: V7ReplayRelation, components: readonly string[]) => rows.has(JSON.stringify([relation, ...components]));
    const stringRef = (relation: V7ReplayRelation, field: string, optional = false): string | undefined => {
      const target = value[field];
      if (optional && (target === null || target === undefined)) return undefined;
      if (typeof target !== 'string' || !has(relation, [target])) return `missing ${relation} reference in ${field}`;
      return undefined;
    };
    const stringRefs = (relation: V7ReplayRelation, field: string): string | undefined => {
      const targets = value[field];
      if (!Array.isArray(targets)) return `malformed ${relation} references in ${field}`;
      if (targets.some((target) => typeof target !== 'string' || !has(relation, [target]))) return `missing ${relation} reference in ${field}`;
      return undefined;
    };

    switch (row.sourceRow.relation) {
      case 'subjects': return stringRef('subjects', 'parent', true);
      case 'episodes': {
        const keys = stringRefs('subjects', 'keys');
        return keys || stringRef('episodes', 'superseded_by', true);
      }
      case 'items': {
        const scopeProblem = stringRefs('subjects', 'scope');
        if (scopeProblem) return scopeProblem;
        const prior = stringRef('items', 'supersedes', true);
        if (prior) return prior;
        return stringRef('items', 'superseded_by', true);
      }
      case 'evidence': {
        const item = stringRef('items', 'item_id');
        return item || stringRef('episodes', 'episode_id');
      }
      case 'overviews': return stringRef('subjects', 'subject');
      case 'skills': return stringRefs('subjects', 'scope');
      case 'gaps': return undefined;
    }
  }

  private cyclicRows(rows: ReadonlyMap<string, V7ReplayPlanRow>): V7ReplayPlanRow[] {
    const unresolved: V7ReplayPlanRow[] = [];
    for (const relation of ['subjects', 'items'] as const) {
      const candidates = [...rows.values()].filter((row) => row.sourceRow.relation === relation);
      unresolved.push(...this.topologicalRows(candidates, relation).unresolved);
    }
    return unresolved;
  }

  private orderForForeignKeys(rows: ReadonlyMap<string, V7ReplayPlanRow>): V7ReplayPlanRow[] {
    const output: V7ReplayPlanRow[] = [];
    const relationOrder: readonly V7ReplayRelation[] = ['subjects', 'episodes', 'items', 'overviews', 'skills', 'evidence', 'gaps'];
    for (const relation of relationOrder) {
      const relationRows = [...rows.values()].filter((row) => row.sourceRow.relation === relation);
      if (relation === 'subjects' || relation === 'items') {
        output.push(...this.topologicalRows(relationRows, relation).ordered);
      } else {
        relationRows.sort((left, right) => left.identity.key.localeCompare(right.identity.key));
        output.push(...relationRows);
      }
    }
    return output;
  }

  private topologicalRows(
    rows: readonly V7ReplayPlanRow[],
    relation: 'subjects' | 'items'
  ): { ordered: V7ReplayPlanRow[]; unresolved: V7ReplayPlanRow[] } {
    const byKey = new Map<string, V7ReplayPlanRow>();
    for (const row of rows) byKey.set(row.identity.key, row);
    const dependentsByKey = new Map<string, string[]>();
    const remainingDependencies = new Map<string, number>();
    for (const row of rows) {
      const value = row.sourceRow.value as { readonly [key: string]: ReadonlyJsonValue };
      const dependency = value[relation === 'subjects' ? 'parent' : 'supersedes'];
      if (typeof dependency === 'string') {
        const dependencyKey = JSON.stringify([relation, dependency]);
        if (byKey.has(dependencyKey)) {
          const dependents = dependentsByKey.get(dependencyKey) ?? [];
          dependents.push(row.identity.key);
          dependentsByKey.set(dependencyKey, dependents);
          remainingDependencies.set(row.identity.key, 1);
          continue;
        }
      }
      remainingDependencies.set(row.identity.key, 0);
    }

    const ready = rows.filter((row) => remainingDependencies.get(row.identity.key) === 0);
    ready.sort((left, right) => left.identity.key.localeCompare(right.identity.key));
    const ordered: V7ReplayPlanRow[] = [];
    while (ready.length) {
      const row = ready.shift()!;
      ordered.push(row);
      for (const dependentKey of dependentsByKey.get(row.identity.key) ?? []) {
        const remaining = (remainingDependencies.get(dependentKey) ?? 0) - 1;
        remainingDependencies.set(dependentKey, remaining);
        if (remaining === 0) {
          const dependent = byKey.get(dependentKey);
          if (dependent) ready.push(dependent);
        }
      }
      ready.sort((left, right) => left.identity.key.localeCompare(right.identity.key));
    }
    const visited = new Set(ordered.map((row) => row.identity.key));
    return { ordered, unresolved: rows.filter((row) => !visited.has(row.identity.key)) };
  }

  private isRecord(value: ReadonlyJsonValue): value is { readonly [key: string]: ReadonlyJsonValue } {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  }

  private string(value: ReadonlyJsonValue | undefined): value is string {
    return typeof value === 'string';
  }

  private nullableString(value: ReadonlyJsonValue | undefined): boolean {
    return value === null || this.string(value);
  }

  private optionalNullableString(value: ReadonlyJsonValue | undefined): boolean {
    return value === undefined || this.nullableString(value);
  }

  private integer(value: ReadonlyJsonValue | undefined): boolean {
    return typeof value === 'number' && Number.isSafeInteger(value);
  }

  private positiveSafeInteger(value: ReadonlyJsonValue | undefined): value is number {
    return this.integer(value) && typeof value === 'number' && value > 0;
  }

  private optionalNullableInteger(value: ReadonlyJsonValue | undefined): boolean {
    return value === undefined || value === null || this.integer(value);
  }

  private stringArray(value: ReadonlyJsonValue | undefined): boolean {
    return Array.isArray(value) && value.every((entry) => this.string(entry));
  }

  private oneOf(value: ReadonlyJsonValue | undefined, allowed: readonly string[]): boolean {
    return typeof value === 'string' && allowed.includes(value);
  }

  private nullableOneOf(value: ReadonlyJsonValue | undefined, allowed: readonly string[]): boolean {
    return value === null || this.oneOf(value, allowed);
  }
}
