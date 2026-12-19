// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PoolClient } from 'pg';

/**
 * Adds start-page pinning columns (`pinned`, `pinned_position`), a folder-pinning
 * check constraint, and a partial ordering index to `browser_bookmarks`.
 */
export class AddPinnedBrowserBookmarksMigration {
  private static readonly LOCK_KEY_HIGH = 0x53554c4c; // 'SULL'
  private static readonly LOCK_KEY_LOW = 205;

  static async up(client: Pick<PoolClient, 'query'>): Promise<void> {
    await new AddPinnedBrowserBookmarksMigration(client).applyUp();
  }

  static async down(client: Pick<PoolClient, 'query'>): Promise<void> {
    await new AddPinnedBrowserBookmarksMigration(client).applyDown();
  }

  private constructor(private readonly client: Pick<PoolClient, 'query'>) {}

  private async applyUp(): Promise<void> {
    await this.client.query(
      'SELECT pg_advisory_xact_lock($1::integer, $2::integer)',
      [AddPinnedBrowserBookmarksMigration.LOCK_KEY_HIGH, AddPinnedBrowserBookmarksMigration.LOCK_KEY_LOW],
    );

    await this.client.query(
      'ALTER TABLE browser_bookmarks ADD COLUMN IF NOT EXISTS pinned BOOLEAN NOT NULL DEFAULT FALSE;',
    );
    await this.client.query(
      'ALTER TABLE browser_bookmarks ADD COLUMN IF NOT EXISTS pinned_position DOUBLE PRECISION;',
    );

    await this.client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1
            FROM pg_constraint
           WHERE conname = 'browser_bookmarks_no_pinned_folder'
             AND conrelid = 'browser_bookmarks'::regclass
        ) THEN
          ALTER TABLE browser_bookmarks
            ADD CONSTRAINT browser_bookmarks_no_pinned_folder
            CHECK (kind = 'bookmark' OR (pinned = FALSE AND pinned_position IS NULL));
        END IF;
      END $$;
    `);

    await this.client.query(`
      CREATE INDEX IF NOT EXISTS browser_bookmarks_pinned
      ON browser_bookmarks (pinned_position NULLS LAST, created_at)
      WHERE pinned = TRUE;
    `);
  }

  private async applyDown(): Promise<void> {
    await this.client.query(
      'SELECT pg_advisory_xact_lock($1::integer, $2::integer)',
      [AddPinnedBrowserBookmarksMigration.LOCK_KEY_HIGH, AddPinnedBrowserBookmarksMigration.LOCK_KEY_LOW],
    );

    await this.client.query('DROP INDEX IF EXISTS browser_bookmarks_pinned;');
    await this.client.query('ALTER TABLE browser_bookmarks DROP CONSTRAINT IF EXISTS browser_bookmarks_no_pinned_folder;');
    await this.client.query('ALTER TABLE browser_bookmarks DROP COLUMN IF EXISTS pinned_position;');
    await this.client.query('ALTER TABLE browser_bookmarks DROP COLUMN IF EXISTS pinned;');
  }
}

export const up = AddPinnedBrowserBookmarksMigration.up;
export const down = AddPinnedBrowserBookmarksMigration.down;
