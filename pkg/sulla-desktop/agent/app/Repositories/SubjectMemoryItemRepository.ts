// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { postgresClient } from '../../database/PostgresClient';

import { SubjectMemoryItemSuccessorWriter, type SubjectMemoryItemRow } from './SubjectMemoryItemSuccessorWriter';
import {
  SubjectMemoryKind,
  SubjectMemoryNotCurrentError,
  SubjectMemoryNotFoundError,
  SubjectMemoryQuery,
  type SubjectMemoryClient,
  type SubjectMemoryDatabase,
  type SubjectMemoryEdit,
  type SubjectMemoryEditResult,
  type SubjectMemoryHit,
  type SubjectMemoryRetire,
  type SubjectMemoryRetireResult,
  type SubjectMemorySearch,
} from './SubjectMemoryRecords';

const ITEM_COLUMNS = 'id, kind, ptype, text, why, scope, ts, always_on, superseded_by, superseded_ts, retired_ts, retired_reason';

/**
 * Finds, soft-retires and edits subject-memory items. Nothing is ever deleted
 * or overwritten: a retired row gains retired_ts/retired_reason/retired_by, an
 * edit appends a successor that supersedes the old row, and both drop the old
 * row out of subject_memory.current_items(), which feeds agent recall.
 */
export class SubjectMemoryItemRepository {
  constructor(
    private readonly database: SubjectMemoryDatabase = postgresClient,
    private readonly successor: SubjectMemoryItemSuccessorWriter = new SubjectMemoryItemSuccessorWriter(),
    private readonly clock: () => number = () => Date.now(),
  ) {}

  async search(request: SubjectMemorySearch): Promise<SubjectMemoryHit[]> {
    const query = new SubjectMemoryQuery(request);
    const rows = await this.database.query<SubjectMemoryItemRow & { active: boolean }>(
      `SELECT id, kind, ptype, text, scope, ts, always_on, superseded_by, retired_ts, retired_reason,
              (retired_ts IS NULL AND (superseded_ts IS NULL OR superseded_ts > $4)) AS active
         FROM subject_memory.items
        WHERE (id = $5 OR (coalesce(why, '') || ' ' || text) ILIKE ALL($1::text[]))
          AND ($2::text IS NULL OR $2 = ANY(scope))
          AND ($3::boolean OR (retired_ts IS NULL AND (superseded_ts IS NULL OR superseded_ts > $4)))
        ORDER BY active DESC, ts DESC, id
        LIMIT $6`,
      [query.patterns, request.subject?.trim() || null, request.includeRetired === true, this.clock(), query.exact, query.limit],
    );

    return rows.map(row => ({
      id:             row.id,
      subject:        row.scope?.[0] ?? null,
      scope:          row.scope ?? [],
      kind:           row.kind,
      ptype:          row.ptype,
      text:           row.text,
      created_at:     new Date(Number(row.ts)).toISOString(),
      retired:        !row.active,
      retired_reason: row.retired_reason,
    }));
  }

  async retire(request: SubjectMemoryRetire): Promise<SubjectMemoryRetireResult> {
    const reason = request.reason.trim();
    const actor = request.actor?.trim() || 'unknown-agent';
    if (!request.id.trim() || !reason) throw new Error('id and reason are required');

    return this.database.transaction(async(client: SubjectMemoryClient): Promise<SubjectMemoryRetireResult> => {
      const item = await this.lock(client, request.id.trim());
      if (item.retired_ts !== null && item.retired_ts !== undefined) {
        return {
          status:        'already_retired',
          retired_id:    item.id,
          previous_text: item.text,
          reason:        item.retired_reason ?? '',
          retired_ts:    Number(item.retired_ts),
          ...(item.superseded_by ? { replacement_id: item.superseded_by } : {}),
        };
      }

      const now = Math.max(this.clock(), Number(item.ts));
      const replacementText = request.replacementText?.trim();
      const replacement = replacementText
        ? await this.successor.append(client, item, {
          text:  replacementText,
          ptype: SubjectMemoryKind.toPtype(request.replacementKind?.trim() || item.ptype || 'direction'),
          why:   `Replaces ${ item.id }: ${ reason }`.slice(0, 1_000),
          scope: item.scope,
        }, { tag: 'retire', reason, actor }, now)
        : undefined;

      await client.query(
        `UPDATE subject_memory.items
            SET retired_ts = $2,
                retired_reason = $3,
                retired_by = $5,
                superseded_ts = coalesce(superseded_ts, $2),
                superseded_by = coalesce(superseded_by, $4)
          WHERE id = $1`,
        [item.id, now, reason, replacement?.id ?? null, actor],
      );

      return {
        status:        'retired',
        retired_id:    item.id,
        previous_text: item.text,
        reason,
        retired_ts:    now,
        ...(replacement ? { replacement_id: replacement.id } : {}),
      };
    });
  }

  /** Edits by superseding: the old row stays as history, the new row carries the changes. */
  async edit(request: SubjectMemoryEdit): Promise<SubjectMemoryEditResult> {
    const reason = request.reason.trim();
    const actor = request.actor?.trim() || 'unknown-agent';
    if (!request.id.trim() || !reason) throw new Error('id and reason are required');

    return this.database.transaction(async(client: SubjectMemoryClient): Promise<SubjectMemoryEditResult> => {
      const item = await this.lock(client, request.id.trim());
      const now = Math.max(this.clock(), Number(item.ts));
      const retired = item.retired_ts !== null && item.retired_ts !== undefined;
      const superseded = item.superseded_ts !== null && item.superseded_ts !== undefined && Number(item.superseded_ts) <= now;
      if (retired || superseded) throw new SubjectMemoryNotCurrentError(item.id, retired ? null : item.superseded_by);

      const next = {
        text:  request.text?.trim() || item.text,
        ptype: request.kind?.trim() ? SubjectMemoryKind.toPtype(request.kind) : (item.ptype ?? 'direction'),
        why:   request.why?.trim() || item.why,
        scope: request.scope?.length ? [...new Set(request.scope.map(slug => slug.trim()).filter(Boolean))] : item.scope,
      };
      const unchanged = next.text === item.text && next.ptype === (item.ptype ?? 'direction') && next.why === item.why &&
        next.scope.join('\u0000') === item.scope.join('\u0000');
      if (unchanged) throw new Error('Nothing to change: give a different text, kind, why or scope');
      await this.assertSubjects(client, next.scope);

      const written = await this.successor.append(client, item, next, { tag: 'edit', reason, actor }, now);
      return {
        status:        'edited',
        edited_id:     item.id,
        new_id:        written.id,
        previous_text: item.text,
        text:          next.text,
        reason,
        changed_by:    actor,
        ts:            written.ts,
      };
    });
  }

  private async lock(client: SubjectMemoryClient, id: string): Promise<SubjectMemoryItemRow> {
    const found = await client.query(`SELECT ${ ITEM_COLUMNS } FROM subject_memory.items WHERE id = $1 FOR UPDATE`, [id]);
    const item = found.rows[0] as SubjectMemoryItemRow | undefined;
    if (!item) throw new SubjectMemoryNotFoundError(id);
    return item;
  }

  private async assertSubjects(client: SubjectMemoryClient, scope: string[]): Promise<void> {
    if (!scope.length) throw new Error('scope must name at least one subject');
    const known = await client.query('SELECT slug FROM subject_memory.subjects WHERE slug = ANY($1::text[])', [scope]);
    const missing = scope.filter(slug => !known.rows.some(row => row.slug === slug));
    if (missing.length) throw new Error(`Unknown subject: ${ missing.join(', ') }`);
  }
}
