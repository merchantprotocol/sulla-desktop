// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { postgresClient } from '../../database/PostgresClient';
import { V7SubjectMemoryWriter } from '../../memory/V7SubjectMemoryWriter';

import {
  SubjectMemoryNotFoundError,
  SubjectMemoryQuery,
  type SubjectMemoryClient,
  type SubjectMemoryDatabase,
  type SubjectMemoryHit,
  type SubjectMemoryRetire,
  type SubjectMemoryRetireResult,
  type SubjectMemorySearch,
} from './SubjectMemoryRecords';

import type { PoolClient } from 'pg';

/** Builds a writer that appends through the caller's open transaction. */
export type SubjectMemoryWriterFactory = (client: SubjectMemoryClient) => Pick<V7SubjectMemoryWriter, 'append'>;

interface ItemRow {
  id:             string;
  kind:           string;
  ptype:          string | null;
  text:           string;
  scope:          string[];
  ts:             number | string;
  always_on:      boolean;
  superseded_by:  string | null;
  retired_ts:     number | string | null;
  retired_reason: string | null;
}

/**
 * Finds and soft-retires subject-memory items. Nothing is ever deleted: a
 * retired row keeps its text and history, gains retired_ts/retired_reason, and
 * drops out of subject_memory.current_items(), which feeds agent recall.
 */
export class SubjectMemoryItemRepository {
  static readonly REPLACEMENT_KINDS: ReadonlySet<string> = new Set(['do', 'dont', 'preference', 'direction', 'lesson']);

  constructor(
    private readonly database: SubjectMemoryDatabase = postgresClient,
    private readonly writerFor: SubjectMemoryWriterFactory = client => new V7SubjectMemoryWriter({
      transaction: <T>(callback: (open: PoolClient) => Promise<T>) => callback(client as unknown as PoolClient),
    }),
    private readonly clock: () => number = () => Date.now(),
  ) {}

  async search(request: SubjectMemorySearch): Promise<SubjectMemoryHit[]> {
    const query = new SubjectMemoryQuery(request);
    const rows = await this.database.query<ItemRow & { active: boolean }>(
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
    if (!request.id.trim() || !reason) throw new Error('id and reason are required');

    return this.database.transaction(async(client: SubjectMemoryClient): Promise<SubjectMemoryRetireResult> => {
      const found = await client.query(
        `SELECT id, kind, ptype, text, scope, ts, always_on, superseded_by, retired_ts, retired_reason
           FROM subject_memory.items WHERE id = $1 FOR UPDATE`,
        [request.id.trim()],
      );
      const item = found.rows[0] as ItemRow | undefined;
      if (!item) throw new SubjectMemoryNotFoundError(request.id.trim());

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
      const replacementId = replacementText
        ? await this.appendReplacement(client, item, reason, replacementText, request.replacementKind, now)
        : undefined;

      await client.query(
        `UPDATE subject_memory.items
            SET retired_ts = $2,
                retired_reason = $3,
                superseded_ts = coalesce(superseded_ts, $2),
                superseded_by = coalesce(superseded_by, $4)
          WHERE id = $1`,
        [item.id, now, reason, replacementId ?? null],
      );

      return {
        status:        'retired',
        retired_id:    item.id,
        previous_text: item.text,
        reason,
        retired_ts:    now,
        ...(replacementId ? { replacement_id: replacementId } : {}),
      };
    });
  }

  /** Appends the replacement through V7SubjectMemoryWriter so `supersedes` links it to the retired id. */
  private async appendReplacement(
    client: SubjectMemoryClient,
    item: ItemRow,
    reason: string,
    text: string,
    requestedKind: string | undefined,
    now: number,
  ): Promise<string> {
    const ptype = requestedKind?.trim() || item.ptype || 'direction';
    if (!SubjectMemoryItemRepository.REPLACEMENT_KINDS.has(ptype)) {
      throw new Error(`replacement_kind must be one of: ${ [...SubjectMemoryItemRepository.REPLACEMENT_KINDS].join(', ') }`);
    }
    if (text.length > 2_000) throw new Error('replacement_text must be at most 2000 characters');

    const ts = await this.freeTimestamp(client, now);
    const itemId = `${ ts }-retire-1`;
    const episodeId = `${ ts }-software-1`;
    const result = await this.writerFor(client).append({
      episodes: [{
        id:              episodeId,
        ts,
        conversation_id: null,
        source:          'software',
        text:            `Retired memory item ${ item.id }: ${ reason }`.slice(0, 4_000),
        keys:            item.scope,
        sentiment:       null,
        refs:            [item.id],
      }],
      items: [{
        id:         itemId,
        ptype,
        text,
        why:        `Replaces ${ item.id }: ${ reason }`.slice(0, 1_000),
        scope:      item.scope,
        ts,
        supersedes: item.id,
        always_on:  item.always_on,
      }],
      evidence: [{ item_id: itemId, episode_id: episodeId, role: 'origin' }],
    });
    if (!result.accepted) throw new Error(`Replacement was not written: ${ result.reason ?? 'unknown error' }`);

    const written = await client.query('SELECT id FROM subject_memory.items WHERE id = $1 AND supersedes = $2', [itemId, item.id]);
    if (!written.rows.length) throw new Error('Replacement was not written');
    return itemId;
  }

  /** Replacement ids embed their timestamp; step forward past any id already taken. */
  private async freeTimestamp(client: SubjectMemoryClient, start: number): Promise<number> {
    for (let ts = start; ts < start + 50; ts += 1) {
      const taken = await client.query(
        `SELECT 1 FROM subject_memory.items WHERE id = $1
         UNION ALL SELECT 1 FROM subject_memory.episodes WHERE id = $2`,
        [`${ ts }-retire-1`, `${ ts }-software-1`],
      );
      if (!taken.rows.length) return ts;
    }
    throw new Error('Could not allocate a replacement id');
  }
}
