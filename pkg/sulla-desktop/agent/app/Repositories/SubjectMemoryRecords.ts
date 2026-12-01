// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Shared shapes for finding and soft-retiring subject memory (items and skills). */

/** The slice of a transaction client the repositories need (pg PoolClient-compatible). */
export interface SubjectMemoryClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

export interface SubjectMemoryDatabase {
  query<T = any>(sql: string, params?: unknown[]): Promise<T[]>;
  transaction<T>(callback: (client: any) => Promise<T>): Promise<T>;
}

export interface SubjectMemorySearch {
  query:           string;
  subject?:        string;
  includeRetired?: boolean;
  limit?:          number;
}

export interface SubjectMemoryHit {
  id:             string;
  subject:        string | null;
  scope:          string[];
  kind:           string;
  ptype:          string | null;
  text:           string;
  created_at:     string;
  retired:        boolean;
  retired_reason: string | null;
}

export interface SubjectMemoryRetire {
  id:               string;
  reason:           string;
  replacementText?: string;
  replacementKind?: string;
  /** Who asked: the calling agent, recorded for audit. */
  actor?:           string;
}

export interface SubjectMemoryEdit {
  id:     string;
  reason: string;
  text?:  string;
  kind?:  string;
  why?:   string;
  scope?: string[];
  actor?: string;
  /** Skills only: the new title. */
  label?:           string;
  /** Skills only: when the skill applies. */
  trigger_when?:    string;
  /** Skills only: replaces the action triggers (an empty array clears them). */
  trigger_actions?: string[];
  /** Skills only: replaces the phrase triggers (an empty array clears them). */
  trigger_phrases?: string[];
}

/** The SubjectMemoryEdit fields that only skills have. */
export class SubjectMemorySkillFields {
  static readonly NAMES = ['label', 'trigger_when', 'trigger_actions', 'trigger_phrases'] as const;

  /** Names of the skill-only fields this edit sets. */
  static given(request: SubjectMemoryEdit): string[] {
    return SubjectMemorySkillFields.NAMES.filter(name => request[name] !== undefined);
  }
}

export interface SubjectMemoryEditResult {
  status:          'edited';
  edited_id:       string;
  new_id:          string;
  previous_text:   string;
  text:            string;
  /** Skills only: the title before and after the edit. */
  previous_label?: string;
  label?:          string;
  reason:          string;
  changed_by:      string;
  ts:              number;
}

export interface SubjectMemoryRetireResult {
  status:          'retired' | 'already_retired';
  retired_id:      string;
  previous_text:   string;
  reason:          string;
  retired_ts:      number;
  replacement_id?: string;
}

export class SubjectMemoryNotFoundError extends Error {
  constructor(readonly id: string) {
    super(`No subject-memory item or skill found with id: ${ id }`);
  }
}

/** A skill-only field (label or a trigger) was given for an item that is not a skill. */
export class SubjectMemorySkillOnlyFieldError extends Error {
  constructor(readonly id: string, readonly fields: string[]) {
    super(`${ fields.join(', ') } only apply to skills (ids starting with skill:); ${ id } is not a skill`);
  }
}

/** The item or skill exists but has already been superseded or retired. */
export class SubjectMemoryNotCurrentError extends Error {
  constructor(readonly id: string, readonly currentId: string | null) {
    super(currentId
      ? `${ id } is no longer current; edit its current version ${ currentId } instead`
      : `${ id } is retired; nothing to edit`);
  }
}

/** Maps rule labels (DO, DON'T, DECIDED, LESSON, ...) onto the store's ptype values. */
export class SubjectMemoryKind {
  static readonly PTYPES: ReadonlySet<string> = new Set(['do', 'dont', 'preference', 'direction', 'lesson']);
  private static readonly ALIASES: Readonly<Record<string, string>> = {
    dont: 'dont', donot: 'dont', never: 'dont', decided: 'direction', decision: 'direction', prefer: 'preference',
  };

  static toPtype(value: string): string {
    const key = value.trim().toLowerCase().replace(/[^a-z]/g, '');
    const ptype = SubjectMemoryKind.ALIASES[key] ?? key;
    if (!SubjectMemoryKind.PTYPES.has(ptype)) {
      throw new Error(`kind must be one of: DO, DON'T, DECIDED, LESSON, PREFERENCE (or ${ [...SubjectMemoryKind.PTYPES].join(', ') })`);
    }
    return ptype;
  }
}

/** Audit label for the caller, from the verified tool execution context. */
export class SubjectMemoryActor {
  static describe(context: { agent_id?: string; job_id?: string; thread_id?: string; sub?: string } | undefined, threadId?: string): string {
    const parts = [
      context?.agent_id ? `agent:${ context.agent_id }` : '',
      context?.job_id ? `job:${ context.job_id }` : '',
      context?.thread_id || threadId ? `thread:${ context?.thread_id || threadId }` : '',
    ].filter(Boolean);
    return parts.join(' ') || (context?.sub ? `sub:${ context.sub }` : 'unknown-agent');
  }
}

/** Turns free text into ILIKE patterns (every word must match) and bounds the limit. */
export class SubjectMemoryQuery {
  static readonly MAX_LIMIT = 100;

  readonly patterns: string[];
  readonly limit: number;
  readonly exact: string;

  constructor(request: SubjectMemorySearch) {
    this.exact = request.query.trim();
    this.patterns = this.exact.split(/\s+/).filter(Boolean)
      .map(word => `%${ word.replace(/[\\%_]/g, match => `\\${ match }`) }%`);
    if (!this.patterns.length) throw new Error('query must contain at least one word');
    this.limit = Math.min(Math.max(Math.trunc(Number(request.limit) || 20), 1), SubjectMemoryQuery.MAX_LIMIT);
  }
}
