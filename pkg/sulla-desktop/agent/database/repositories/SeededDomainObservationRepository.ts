// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';

import { postgresClient } from '../PostgresClient';
import type { MultiDomainObservationDomain, MultiDomainObservationLevel } from '../../memory/MultiDomainObservationContracts';
import { MultiDomainObservationValidator } from '../../memory/MultiDomainObservationValidator';
import type { MultiDomainObservationTransactionalDatabase } from './MultiDomainObservationRepository';

/** One authored sentence (seed or memory-pack item, subject overview or skill) to keep current in the domain store. */
export interface SeededDomainEntry {
  /** Stable identity, e.g. 'seed:sulla-vm:<hash>' or 'pack:<slug>:skills/<skill>'. Starts with the request namespace. */
  readonly key:      string;
  readonly domain:   MultiDomainObservationDomain;
  readonly content:  string;
  /**
   * How the v7 -> domain migration rendered the same item. A migrated ('v7:<key>') head whose sentence equals it is
   * treated as unchanged, so adopting a migrated copy writes nothing.
   */
  readonly legacyContent?: string;
  readonly level:    MultiDomainObservationLevel;
  readonly basis:    string;
  readonly evidence: string;
}

export interface SeededDomainSyncRequest {
  /** Key prefix this installer owns: 'seed:' for the core seed, 'pack:<slug>:' for a memory pack. */
  readonly namespace:     string;
  /** written_by / archived_by marker of this installer ('memory-seed' or 'memory-pack:<slug>'). */
  readonly writtenBy:     string;
  readonly entries:       readonly SeededDomainEntry[];
  /** Archive reason for owned observations whose key is no longer in `entries`. */
  readonly archiveReason: string;
}

export interface SeededDomainSyncCounts {
  created:     number;
  updated:     number;
  reactivated: number;
  unchanged:   number;
  /** Keys whose observation a domain writer superseded or another actor archived; left alone. */
  skipped:     number;
  archived:    number;
}

interface SeededRevisionRow {
  source_thread_id:    string;
  observation_id:      string;
  revision_id:         string;
  revision_number:     number;
  content_hash:        string;
  domain:              string;
  status:              'active' | 'archived';
  archived_by:         string | null;
  current_revision_id: string | null;
  max_revision:        number;
}

/** The observation that currently carries a key's sentence, and whose it is. */
interface SeededHead {
  readonly row:   SeededRevisionRow;
  /** live: active; parked: archived by this installer; retired: archived by anyone else. */
  readonly state: 'live' | 'parked' | 'retired';
}

/**
 * Keeps installer-authored memory (the shipped core seed and marketplace memory packs) current in the
 * eight-domain store (multi_domain_observations / _revisions).
 *
 * Identity: each entry's key is stored as the revision's source_thread_id 'seeded:<key>' (source_conversation_id
 * 'seeded:<key>#r<revision>'). Rows the v7 -> domain migration copied from the same v7 item ('v7:<key>') are
 * adopted (only when the migrated row's source_agent_id, the v7 worker, is this installer), so an install that
 * already migrated its seed gains no duplicates and a migrated copy of an unchanged item is left exactly as it is.
 * Rows that came from user- or agent-written v7 items never match a namespace and are never touched.
 *
 * Per key (one transaction, serialized by an advisory lock):
 *  - no observation carries it            -> create (revision 1);
 *  - its observation is live              -> unchanged, or supersede with a new revision when the sentence changed;
 *  - archived by this installer           -> reactivate (and supersede when changed);
 *  - archived by someone else, or a domain writer superseded the installer's sentence -> skipped (theirs now).
 * Owned live observations whose key left the entry set are archived (never deleted), with archived_by = writtenBy.
 */
export class SeededDomainObservationRepository {
  static readonly SOURCE_PREFIX = 'seeded:';
  static readonly LEGACY_PREFIX = 'v7:';
  static readonly LOCK_NAME = 'multi_domain_observations.seeded';
  /**
   * SQL condition over revision alias `r`: true when the revision carries installer-authored text, i.e. this
   * repository wrote it ('seeded:<key>') or adopted the v7 migration's copy of a seed/pack item ('v7:seed:...' by
   * 'memory-seed', 'v7:pack:<slug>:...' by 'memory-pack:<slug>'). Must match the identities heads() owns. Recall
   * gives these rows their own allotment so live writer rows never push them out of the index.
   */
  static readonly INSTALLER_REVISION_SQL = `COALESCE(
      left(r.source_thread_id, 7) = 'seeded:'
      OR (left(r.source_thread_id, 8) = 'v7:seed:' AND r.source_agent_id = 'memory-seed')
      OR (left(r.source_thread_id, 8) = 'v7:pack:' AND r.source_agent_id = 'memory-pack:' || split_part(r.source_thread_id, ':', 3)),
    FALSE)`;

  constructor(
    private readonly database: MultiDomainObservationTransactionalDatabase = postgresClient,
    private readonly hasher: Pick<MultiDomainObservationValidator, 'contentHash'> = new MultiDomainObservationValidator(),
    private readonly createId: () => string = randomUUID,
  ) {}

  /** Syncs in its own transaction. */
  sync(request: SeededDomainSyncRequest): Promise<SeededDomainSyncCounts> {
    return this.database.transaction(client => this.syncWith(client, request));
  }

  /** Syncs inside the caller's transaction (a pack install updates its registry row in the same commit). */
  async syncWith(client: PoolClient, request: SeededDomainSyncRequest): Promise<SeededDomainSyncCounts> {
    this.assertNamespace(request);
    await this.lock(client);
    const heads = await this.heads(client, request.namespace, request.writtenBy);
    const counts: SeededDomainSyncCounts = { created: 0, updated: 0, reactivated: 0, unchanged: 0, skipped: 0, archived: 0 };
    const wanted = new Set<string>();
    for (const entry of request.entries) {
      if (wanted.has(entry.key)) continue;
      wanted.add(entry.key);
      const contentHash = this.hasher.contentHash(entry.content);
      const head = heads.get(entry.key);
      if (head === undefined) {
        await this.create(client, entry, contentHash, request.writtenBy);
        counts.created++;
        continue;
      }
      if (head === null || head.state === 'retired') {
        counts.skipped++;
        continue;
      }
      if (head.state === 'parked') {
        await this.reactivate(client, head.row.observation_id);
        counts.reactivated++;
      }
      const legacyHash = entry.legacyContent ? this.hasher.contentHash(entry.legacyContent) : null;
      if (head.row.content_hash !== contentHash && head.row.content_hash !== legacyHash) {
        await this.supersede(client, head.row, entry, contentHash, request.writtenBy);
        counts.updated++;
      } else if (head.state === 'live') {
        counts.unchanged++;
      }
    }
    for (const [key, head] of heads) {
      if (wanted.has(key) || head?.state !== 'live') continue;
      await this.archive(client, head.row.observation_id, request.writtenBy, request.archiveReason);
      counts.archived++;
    }

    return counts;
  }

  /** Archives every live observation the namespace owns (memory-pack uninstall). Returns how many. */
  async archiveNamespace(client: PoolClient, namespace: string, writtenBy: string, reason: string): Promise<number> {
    return (await this.syncWith(client, { namespace, writtenBy, entries: [], archiveReason: reason })).archived;
  }

  private assertNamespace(request: SeededDomainSyncRequest): void {
    if (!/^(seed:|pack:[a-z0-9][a-z0-9._-]*:)$/i.test(request.namespace)) throw new Error(`Invalid seeded memory namespace: ${ request.namespace }`);
    const stray = request.entries.find(entry => !entry.key.startsWith(request.namespace));
    if (stray) throw new Error(`Seeded memory key ${ stray.key } is outside namespace ${ request.namespace }`);
  }

  private async lock(client: PoolClient): Promise<void> {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [SeededDomainObservationRepository.LOCK_NAME]);
  }

  /**
   * Key -> its head. undefined: no row carries the key. null: rows carry it but none is an observation's current
   * revision (a domain writer superseded it).
   */
  private async heads(client: PoolClient, namespace: string, writtenBy: string): Promise<Map<string, SeededHead | null>> {
    const { SOURCE_PREFIX, LEGACY_PREFIX } = SeededDomainObservationRepository;
    const result = await client.query<SeededRevisionRow>(`
      SELECT r.source_thread_id, r.observation_id::text AS observation_id, r.revision_id::text AS revision_id,
             r.revision_number, r.content_hash, o.domain, o.status, o.archived_by,
             o.current_revision_id::text AS current_revision_id,
             (SELECT max(x.revision_number) FROM multi_domain_observation_revisions x
               WHERE x.observation_id = r.observation_id) AS max_revision
        FROM multi_domain_observation_revisions r
        JOIN multi_domain_observations o ON o.observation_id = r.observation_id
       WHERE left(r.source_thread_id, length($1)) = $1
          OR (left(r.source_thread_id, length($2)) = $2 AND r.source_agent_id = $3)`,
    [SOURCE_PREFIX + namespace, LEGACY_PREFIX + namespace, writtenBy]);
    const rank = { live: 0, parked: 1, retired: 2 } as const;
    const heads = new Map<string, SeededHead | null>();
    for (const row of result.rows) {
      const key = row.source_thread_id.startsWith(SOURCE_PREFIX)
        ? row.source_thread_id.slice(SOURCE_PREFIX.length)
        : row.source_thread_id.slice(LEGACY_PREFIX.length);
      const previous = heads.get(key) ?? null;
      if (row.current_revision_id !== row.revision_id) {
        if (!heads.has(key)) heads.set(key, null);
        continue;
      }
      const state = row.status === 'active' ? 'live' : row.archived_by === writtenBy ? 'parked' : 'retired';
      if (!previous || rank[state] < rank[previous.state]) heads.set(key, { row, state });
    }

    return heads;
  }

  private async create(client: PoolClient, entry: SeededDomainEntry, contentHash: string, writtenBy: string): Promise<void> {
    const observationId = this.createId();
    const revisionId = this.createId();
    await client.query(`
      INSERT INTO multi_domain_observations (observation_id, domain, scope, current_revision_id)
      VALUES ($1::uuid, $2, 'global', $3::uuid)`, [observationId, entry.domain, revisionId]);
    await this.insertRevision(client, {
      revisionId, observationId, domain: entry.domain, revisionNumber: 1, entry, contentHash, writtenBy, supersedesRevisionId: null,
    });
  }

  private async supersede(client: PoolClient, head: SeededRevisionRow, entry: SeededDomainEntry, contentHash: string, writtenBy: string): Promise<void> {
    const revisionId = this.createId();
    await client.query(`
      UPDATE multi_domain_observation_revisions SET is_current = FALSE WHERE revision_id = $1::uuid AND is_current`, [head.revision_id]);
    // The observation keeps its domain: a revision must match it (FK), and moving homes is a writer's call.
    await this.insertRevision(client, {
      revisionId,
      observationId:        head.observation_id,
      domain:               head.domain as MultiDomainObservationDomain,
      revisionNumber:       Number(head.max_revision) + 1,
      entry,
      contentHash,
      writtenBy,
      supersedesRevisionId: head.revision_id,
    });
    await client.query(`
      UPDATE multi_domain_observation_revisions SET superseded_by_revision_id = $2::uuid WHERE revision_id = $1::uuid`, [head.revision_id, revisionId]);
    await client.query(`
      UPDATE multi_domain_observations SET current_revision_id = $2::uuid, updated_at = now() WHERE observation_id = $1::uuid`,
    [head.observation_id, revisionId]);
  }

  private async insertRevision(client: PoolClient, row: {
    revisionId:           string;
    observationId:        string;
    domain:               MultiDomainObservationDomain;
    revisionNumber:       number;
    entry:                SeededDomainEntry;
    contentHash:          string;
    writtenBy:            string;
    supersedesRevisionId: string | null;
  }): Promise<void> {
    const { entry } = row;
    const thread = SeededDomainObservationRepository.SOURCE_PREFIX + entry.key;
    await client.query(`
      INSERT INTO multi_domain_observation_revisions
        (revision_id, observation_id, domain, scope, revision_number, content, content_hash, level, basis,
         source_thread_id, source_conversation_id, source_agent_id, source_channel_id, from_seq, to_seq, evidence,
         is_current, supersedes_revision_id, supersede_reason, written_by)
      VALUES ($1::uuid, $2::uuid, $3, 'global', $4, $5, $6, $7, $8, $9, $10, $11, NULL, 0, 0, $12, TRUE, $13::uuid, $14, $11)`,
    [row.revisionId, row.observationId, row.domain, row.revisionNumber, entry.content, row.contentHash, entry.level, entry.basis,
      thread, `${ thread }#r${ row.revisionNumber }`, row.writtenBy, entry.evidence, row.supersedesRevisionId,
      row.supersedesRevisionId ? `${ row.writtenBy }: authored text changed` : null]);
  }

  private async reactivate(client: PoolClient, observationId: string): Promise<void> {
    await client.query(`
      UPDATE multi_domain_observations
         SET status = 'active', archived_at = NULL, archived_by = NULL, archive_reason = NULL, updated_at = now()
       WHERE observation_id = $1::uuid AND status = 'archived'`, [observationId]);
  }

  private async archive(client: PoolClient, observationId: string, writtenBy: string, reason: string): Promise<void> {
    await client.query(`
      UPDATE multi_domain_observations
         SET status = 'archived', archived_at = now(), archived_by = $2, archive_reason = $3, updated_at = now()
       WHERE observation_id = $1::uuid AND status = 'active'`, [observationId, writtenBy, reason]);
  }
}
