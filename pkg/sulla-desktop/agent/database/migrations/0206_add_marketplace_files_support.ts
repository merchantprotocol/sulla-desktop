// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PoolClient } from 'pg';

/**
 * Adds Marketplace Files & Files Apps persistence:
 * 1. Widens `installed_package_items.kind` CHECK constraint to include `'files'`.
 * 2. Creates `installed_files_bundles` with `(authority_id, collection_id, target_path)`
 *    uniqueness to prevent cross-owner targetPath hijacking (MF-6).
 * 3. Creates `installed_files_bundle_entries` tracking per-file installed versions and hashes.
 */
export class AddMarketplaceFilesSupportMigration {
  private static readonly LOCK_KEY_HIGH = 0x53554c4c; // 'SULL'
  private static readonly LOCK_KEY_LOW = 206;

  static async up(client: Pick<PoolClient, 'query'>): Promise<void> {
    await new AddMarketplaceFilesSupportMigration(client).applyUp();
  }

  static async down(client: Pick<PoolClient, 'query'>): Promise<void> {
    await new AddMarketplaceFilesSupportMigration(client).applyDown();
  }

  private constructor(private readonly client: Pick<PoolClient, 'query'>) {}

  private async applyUp(): Promise<void> {
    await this.client.query(
      'SELECT pg_advisory_xact_lock($1::integer, $2::integer)',
      [AddMarketplaceFilesSupportMigration.LOCK_KEY_HIGH, AddMarketplaceFilesSupportMigration.LOCK_KEY_LOW],
    );

    await this.client.query(`
      DO $$
      DECLARE
        constraint_name TEXT;
      BEGIN
        FOR constraint_name IN
          SELECT conname
            FROM pg_constraint
           WHERE conrelid = 'installed_package_items'::regclass
             AND contype = 'c'
             AND pg_get_constraintdef(oid) LIKE '%kind%'
        LOOP
          EXECUTE format('ALTER TABLE installed_package_items DROP CONSTRAINT %I', constraint_name);
        END LOOP;

        ALTER TABLE installed_package_items
          ADD CONSTRAINT installed_package_items_kind_check
          CHECK (kind IN ('agent', 'skill', 'routine', 'function', 'integration', 'recipe', 'files'));
      END $$;
    `);

    await this.client.query(`
      CREATE TABLE IF NOT EXISTS installed_files_bundles (
        slug TEXT PRIMARY KEY,
        template_id TEXT NOT NULL,
        package_slug TEXT REFERENCES installed_packages(slug) ON DELETE CASCADE,
        version TEXT NOT NULL,
        name TEXT NOT NULL,
        authority_id TEXT NOT NULL,
        collection_id TEXT NOT NULL,
        target_path TEXT NOT NULL,
        is_files_app BOOLEAN NOT NULL DEFAULT false,
        manifest JSONB NOT NULL,
        author TEXT,
        installed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        CONSTRAINT installed_files_bundles_target_unique UNIQUE (authority_id, collection_id, target_path)
      );
    `);

    await this.client.query(`
      CREATE INDEX IF NOT EXISTS installed_files_bundles_package_slug_idx
        ON installed_files_bundles (package_slug);
    `);

    await this.client.query(`
      CREATE TABLE IF NOT EXISTS installed_files_bundle_entries (
        bundle_slug TEXT NOT NULL REFERENCES installed_files_bundles(slug) ON DELETE CASCADE,
        relative_path TEXT NOT NULL,
        file_id TEXT NOT NULL,
        installed_version_id TEXT NOT NULL,
        content_sha256 TEXT NOT NULL,
        seed_only BOOLEAN NOT NULL DEFAULT false,
        skipped_existing BOOLEAN NOT NULL DEFAULT false,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (bundle_slug, relative_path)
      );
    `);
  }

  private async applyDown(): Promise<void> {
    await this.client.query(
      'SELECT pg_advisory_xact_lock($1::integer, $2::integer)',
      [AddMarketplaceFilesSupportMigration.LOCK_KEY_HIGH, AddMarketplaceFilesSupportMigration.LOCK_KEY_LOW],
    );

    await this.client.query('DROP TABLE IF EXISTS installed_files_bundle_entries;');
    await this.client.query('DROP INDEX IF EXISTS installed_files_bundles_package_slug_idx;');
    await this.client.query('DROP TABLE IF EXISTS installed_files_bundles;');

    await this.client.query(`DELETE FROM installed_package_items WHERE kind = 'files';`);

    await this.client.query(`
      DO $$
      DECLARE
        constraint_name TEXT;
      BEGIN
        FOR constraint_name IN
          SELECT conname
            FROM pg_constraint
           WHERE conrelid = 'installed_package_items'::regclass
             AND contype = 'c'
             AND pg_get_constraintdef(oid) LIKE '%kind%'
        LOOP
          EXECUTE format('ALTER TABLE installed_package_items DROP CONSTRAINT %I', constraint_name);
        END LOOP;

        ALTER TABLE installed_package_items
          ADD CONSTRAINT installed_package_items_kind_check
          CHECK (kind IN ('agent', 'skill', 'routine', 'function', 'integration', 'recipe'));
      END $$;
    `);
  }
}

export const up = AddMarketplaceFilesSupportMigration.up;
export const down = AddMarketplaceFilesSupportMigration.down;
