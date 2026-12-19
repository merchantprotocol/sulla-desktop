// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PoolClient } from 'pg';

import { postgresClient } from '../PostgresClient';

export interface MemoryPackRegistryRow {
  slug:         string;
  version:      number;
  source:       string;
  installed_at: string;
  files_hash:   string;
}

/** The query surface the registry reads need from PostgresClient. */
export interface MemoryPackRegistryDatabase {
  query<T = any>(text: string, params?: any[]): Promise<T[]>;
  queryOne<T = any>(text: string, params?: any[]): Promise<T | null>;
}

/**
 * Which memory packs are installed, from where, at which version (subject_memory.packs, kept as the pack registry).
 * The pack's memory itself lives in the eight-domain store (SeededDomainObservationRepository); this table's
 * legacy created_subjects / contributed_aliases columns are no longer written.
 */
export class MemoryPackRegistryRepository {
  static readonly LOCK_NAME = 'subject_memory.packs';

  constructor(private readonly database: MemoryPackRegistryDatabase = postgresClient) {}

  /** Serializes installs and uninstalls for the rest of the caller's transaction. */
  async lock(client: PoolClient): Promise<void> {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [MemoryPackRegistryRepository.LOCK_NAME]);
  }

  async record(client: PoolClient, pack: { slug: string; version: number; source: string; hash: string }): Promise<void> {
    await client.query(`
      INSERT INTO subject_memory.packs (slug, version, source, installed_at, files_hash)
      VALUES ($1, $2, $3, NOW(), $4)
      ON CONFLICT (slug) DO UPDATE SET version = excluded.version, source = excluded.source,
        installed_at = excluded.installed_at, files_hash = excluded.files_hash`,
    [pack.slug, pack.version, pack.source, pack.hash]);
  }

  /** True when the pack was registered. */
  async remove(client: PoolClient, slug: string): Promise<boolean> {
    const result = await client.query('DELETE FROM subject_memory.packs WHERE slug = $1', [slug]);
    return Boolean(result.rowCount);
  }

  list(): Promise<MemoryPackRegistryRow[]> {
    return this.database.query<MemoryPackRegistryRow>('SELECT slug, version, source, installed_at, files_hash FROM subject_memory.packs ORDER BY slug');
  }

  async sourceOf(slug: string): Promise<string | null> {
    return (await this.database.queryOne<{ source: string }>('SELECT source FROM subject_memory.packs WHERE slug = $1', [slug]))?.source ?? null;
  }
}
