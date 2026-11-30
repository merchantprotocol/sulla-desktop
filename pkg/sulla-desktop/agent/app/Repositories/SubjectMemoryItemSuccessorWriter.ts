// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { V7SubjectMemoryWriter } from '../../memory/V7SubjectMemoryWriter';

import type { SubjectMemoryClient } from './SubjectMemoryRecords';
import type { PoolClient } from 'pg';

/** Builds a writer that appends through the caller's open transaction. */
export type SubjectMemoryWriterFactory = (client: SubjectMemoryClient) => Pick<V7SubjectMemoryWriter, 'append'>;

export interface SubjectMemoryItemRow {
  id:             string;
  kind:           string;
  ptype:          string | null;
  text:           string;
  why:            string | null;
  scope:          string[];
  ts:             number | string;
  always_on:      boolean;
  superseded_by:  string | null;
  superseded_ts:  number | string | null;
  retired_ts:     number | string | null;
  retired_reason: string | null;
}

export interface SubjectMemoryItemSuccessor {
  text:  string;
  ptype: string;
  why:   string | null;
  scope: string[];
}

export interface SubjectMemoryItemAudit {
  /** Short id tag: `retire` for replacements, `edit` for edits. */
  tag:    'retire' | 'edit';
  reason: string;
  actor:  string;
}

/**
 * Writes the item that supersedes another one. The new row goes through
 * V7SubjectMemoryWriter with `supersedes`, so the existing trigger stamps the
 * old row's superseded_by/superseded_ts; nothing is overwritten in place.
 */
export class SubjectMemoryItemSuccessorWriter {
  constructor(
    private readonly writerFor: SubjectMemoryWriterFactory = client => new V7SubjectMemoryWriter({
      transaction: <T>(callback: (open: PoolClient) => Promise<T>) => callback(client as unknown as PoolClient),
    }),
  ) {}

  async append(
    client: SubjectMemoryClient,
    previous: SubjectMemoryItemRow,
    next: SubjectMemoryItemSuccessor,
    audit: SubjectMemoryItemAudit,
    now: number,
  ): Promise<{ id: string; ts: number }> {
    if (!next.text.trim() || next.text.length > 2_000) throw new Error('text must be 1-2000 characters');
    if (next.why && next.why.length > 1_000) throw new Error('why must be at most 1000 characters');

    const ts = await this.freeTimestamp(client, now, audit.tag);
    const id = `${ ts }-${ audit.tag }-1`;
    const episodeId = `${ ts }-software-1`;
    const verb = audit.tag === 'edit' ? 'Edited' : 'Retired';
    const result = await this.writerFor(client).append({
      episodes: [{
        id:              episodeId,
        ts,
        conversation_id: null,
        source:          'software',
        text:            `${ verb } memory item ${ previous.id } (${ audit.actor }): ${ audit.reason }`.slice(0, 4_000),
        keys:            next.scope,
        sentiment:       null,
        refs:            [previous.id],
      }],
      items: [{
        id,
        ptype:      next.ptype,
        text:       next.text,
        why:        next.why,
        scope:      next.scope,
        ts,
        supersedes: previous.id,
        always_on:  previous.always_on,
      }],
      evidence: [{ item_id: id, episode_id: episodeId, role: 'origin' }],
    });
    if (!result.accepted) throw new Error(`Successor was not written: ${ result.reason ?? 'unknown error' }`);

    // The writer always writes kind 'policy'; keep the original kind and record who and why.
    const written = await client.query(
      `UPDATE subject_memory.items SET kind = $3, changed_by = $4, change_reason = $5
        WHERE id = $1 AND supersedes = $2 RETURNING id`,
      [id, previous.id, previous.kind, audit.actor, audit.reason],
    );
    if (!written.rows.length) throw new Error('Successor was not written');
    return { id, ts };
  }

  /** Successor ids embed their timestamp; step forward past any id already taken. */
  private async freeTimestamp(client: SubjectMemoryClient, start: number, tag: string): Promise<number> {
    for (let ts = start; ts < start + 50; ts += 1) {
      const taken = await client.query(
        `SELECT 1 FROM subject_memory.items WHERE id = $1
         UNION ALL SELECT 1 FROM subject_memory.episodes WHERE id = $2`,
        [`${ ts }-${ tag }-1`, `${ ts }-software-1`],
      );
      if (!taken.rows.length) return ts;
    }
    throw new Error('Could not allocate a successor id');
  }
}
