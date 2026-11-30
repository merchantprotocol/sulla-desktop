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
