// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { PGlite, type Transaction } from '@electric-sql/pglite';
import type { PoolClient } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { migrationsRegistry } from '../../../database/migrations';
import { up as createBrowserBookmarksTable } from '../../../database/migrations/0099_create_browser_bookmarks';
import {
  down as dropPinnedBrowserBookmarks,
  up as addPinnedBrowserBookmarks,
} from '../../../database/migrations/0205_add_pinned_browser_bookmarks';
import { BrowserBookmarkModel } from '../../../database/models/BrowserBookmarkModel';
import { postgresClient } from '../../../database/PostgresClient';

class EmbeddedTransactionClient {
  constructor(private readonly transaction: Transaction) {}

  query(sql: string, params: unknown[] = []) {
    return this.transaction.query(sql, params);
  }
}

const databases: PGlite[] = [];

function bindPostgresClient(db: PGlite): void {
  vi.spyOn(postgresClient, 'query').mockImplementation(async<T = any>(sql: string, params?: unknown[]) => {
    const result = await db.query<T>(sql, params ?? []);

    return result.rows;
  });
  vi.spyOn(postgresClient, 'queryOne').mockImplementation(async<T = any>(sql: string, params?: unknown[]) => {
    const result = await db.query<T>(sql, params ?? []);

    return result.rows[0] ?? null;
  });
  vi.spyOn(postgresClient, 'transaction').mockImplementation(async<T>(fn: (client: PoolClient) => Promise<T>) => {
    return db.transaction(async(tx) => fn(new EmbeddedTransactionClient(tx) as unknown as PoolClient));
  });
}

afterEach(async() => {
  vi.restoreAllMocks();
  await Promise.all(databases.splice(0).map(db => db.close()));
});

describe('Migration 0205 · pinned browser bookmarks', () => {
  // Story: Existing installs migrate cleanly to add start-page pinning columns, folder check constraint, and partial index without losing bookmarks
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A2, A6, B1; decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2)
  // Catches: missing migration registration, non-idempotent up/down SQL, missing partial index, or DB allowing pinned folders
  it('registers after 0099 as a transactional migration and applies/reverses idempotently with folder-pin constraint and pinned index', async() => {
    const idx0099 = migrationsRegistry.findIndex(entry => entry.name === '0099_create_browser_bookmarks');
    const idx0205 = migrationsRegistry.findIndex(entry => entry.name === '0205_add_pinned_browser_bookmarks');
    const entry0205 = migrationsRegistry[idx0205];

    expect(idx0099).toBeGreaterThanOrEqual(0);
    expect(idx0205).toBeGreaterThan(idx0099);
    expect(typeof entry0205?.up).toBe('function');
    expect(entry0205 && 'transactional' in entry0205 ? entry0205.transactional : undefined).not.toBe(false);

    const db = new PGlite();
    databases.push(db);
    await db.exec(createBrowserBookmarksTable);
    await db.query(
      `INSERT INTO browser_bookmarks (id, kind, title, url, position) VALUES
       ('bm_existing', 'bookmark', 'Existing', 'https://example.com', 1),
       ('folder_existing', 'folder', 'Folder', NULL, 2)`,
    );

    const runUp = () => db.transaction(async(tx) => {
      await addPinnedBrowserBookmarks(new EmbeddedTransactionClient(tx) as unknown as PoolClient);
    });
    const runDown = () => db.transaction(async(tx) => {
      await dropPinnedBrowserBookmarks(new EmbeddedTransactionClient(tx) as unknown as PoolClient);
    });

    await runUp();
    await runUp();

    const existing = await db.query<{ id: string; pinned: boolean; pinned_position: number | null }>(
      'SELECT id, pinned, pinned_position FROM browser_bookmarks ORDER BY id',
    );
    expect(existing.rows).toEqual([
      { id: 'bm_existing', pinned: false, pinned_position: null },
      { id: 'folder_existing', pinned: false, pinned_position: null },
    ]);

    const indexes = await db.query<{ indexname: string }>(
      "SELECT indexname FROM pg_indexes WHERE tablename = 'browser_bookmarks' AND indexname = 'browser_bookmarks_pinned'",
    );
    expect(indexes.rows).toEqual([{ indexname: 'browser_bookmarks_pinned' }]);

    // DB check constraint rejects pinning a folder directly at the database layer.
    await expect(db.query("UPDATE browser_bookmarks SET pinned = TRUE WHERE id = 'folder_existing'")).rejects.toThrow();
    await expect(db.query("UPDATE browser_bookmarks SET pinned_position = 1 WHERE id = 'folder_existing'")).rejects.toThrow();

    await runDown();
    await runDown();

    const columns = await db.query<{ column_name: string }>(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'browser_bookmarks' AND column_name IN ('pinned', 'pinned_position')",
    );
    expect(columns.rows).toEqual([]);
    const remaining = await db.query<{ count: number }>('SELECT count(*)::int AS count FROM browser_bookmarks');
    expect(remaining.rows[0]?.count).toBe(2);
  });
});

describe('BrowserBookmarkModel · pinning, atomic reordering, deletion, and hardening', () => {
  let sharedDb: PGlite;

  beforeAll(async() => {
    sharedDb = new PGlite();
    await sharedDb.exec(createBrowserBookmarksTable);
    await sharedDb.transaction(async(tx) => {
      await addPinnedBrowserBookmarks(new EmbeddedTransactionClient(tx) as unknown as PoolClient);
    });
  });

  beforeEach(async() => {
    await sharedDb.exec('TRUNCATE TABLE browser_bookmarks');
    bindPostgresClient(sharedDb);
  });

  afterAll(async() => {
    await sharedDb?.close();
  });

  // Story: Jonathon can pin, unpin, rename, and delete bookmarks while preserving pinned_position ordering in Postgres
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A2, A6, A7; decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2)
  // Catches: broken pinned_position auto-assignment, unpinning leaving stale pinned_position, rename clearing pinned_position, or deleting a pinned item corrupting other pins
  it('supports pinning on create/update, preserving pinnedPosition on rename, clearing on unpin, and clean deletion', async() => {
    const first = await BrowserBookmarkModel.create({
      kind:   'bookmark',
      title:  'Sales Dashboard',
      url:    'sulla-file://file_dash?path=Dashboards%2Fsales.html&name=sales.html',
      pinned: true,
    });
    const second = await BrowserBookmarkModel.create({
      kind:   'bookmark',
      title:  'Morning Prompt',
      url:    'sulla-prompt://What%20should%20I%20focus%20on%3F',
      pinned: true,
    });
    const third = await BrowserBookmarkModel.create({
      kind:  'bookmark',
      title: 'Docs',
      url:   'https://example.com/docs',
    });

    expect(first.pinned).toBe(true);
    expect(first.pinnedPosition).toBe(1);
    expect(second.pinned).toBe(true);
    expect(second.pinnedPosition).toBe(2);
    expect(third.pinned).toBe(false);
    expect(third.pinnedPosition).toBeNull();

    // Pinning an existing unpinned bookmark appends to the end of pinned_position.
    const pinnedThird = await BrowserBookmarkModel.update(third.id, { pinned: true });
    expect(pinnedThird?.pinned).toBe(true);
    expect(pinnedThird?.pinnedPosition).toBe(3);

    // Renaming a pinned bookmark preserves pinned state and pinnedPosition.
    const renamedSecond = await BrowserBookmarkModel.update(second.id, { title: 'Daily Focus' });
    expect(renamedSecond?.title).toBe('Daily Focus');
    expect(renamedSecond?.pinned).toBe(true);
    expect(renamedSecond?.pinnedPosition).toBe(2);

    // Unpinning clears pinned_position to null.
    const unpinnedFirst = await BrowserBookmarkModel.update(first.id, { pinned: false });
    expect(unpinnedFirst?.pinned).toBe(false);
    expect(unpinnedFirst?.pinnedPosition).toBeNull();

    // Deleting a pinned bookmark removes only that bookmark cleanly.
    expect(await BrowserBookmarkModel.remove(second.id)).toBe(true);
    const remaining = await BrowserBookmarkModel.list();
    expect(remaining.map(r => ({ id: r.id, pinned: r.pinned, pinnedPosition: r.pinnedPosition }))).toEqual([
      { id: first.id, pinned: false, pinnedPosition: null },
      { id: third.id, pinned: true, pinnedPosition: 3 },
    ]);
  });

  // Story: Jonathon can reorder pinned start-page pills atomically and concurrently pinned items are never dropped
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A6; decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2)
  // Catches: non-atomic reorder corrupting positions, dropping omitted pinned rows, or accepting unpinned/duplicate/invalid ids
  it('atomically reorders pinned bookmarks 1..N, preserves omitted concurrent pins, and rejects invalid reorder inputs without partial writes', async() => {
    const a = await BrowserBookmarkModel.create({ kind: 'bookmark', title: 'A', url: 'https://a.example', pinned: true });
    const b = await BrowserBookmarkModel.create({ kind: 'bookmark', title: 'B', url: 'https://b.example', pinned: true });
    const c = await BrowserBookmarkModel.create({ kind: 'bookmark', title: 'C', url: 'https://c.example', pinned: true });
    const unpinned = await BrowserBookmarkModel.create({ kind: 'bookmark', title: 'U', url: 'https://u.example' });
    const folder = await BrowserBookmarkModel.create({ kind: 'folder', title: 'Work' });

    // Reorder subset [c, a]; concurrently pinned b is preserved and appended at position 3.
    await BrowserBookmarkModel.reorderPinned([c.id, a.id]);
    const afterPartial = (await BrowserBookmarkModel.list())
      .filter(r => r.pinned)
      .sort((x, y) => (x.pinnedPosition ?? 0) - (y.pinnedPosition ?? 0));
    expect(afterPartial.map(r => [r.id, r.pinnedPosition])).toEqual([
      [c.id, 1],
      [a.id, 2],
      [b.id, 3],
    ]);

    // Invalid reorder attempts throw and leave persisted order untouched.
    await expect(BrowserBookmarkModel.reorderPinned([a.id, a.id])).rejects.toThrow('Duplicate pinned bookmark id');
    await expect(BrowserBookmarkModel.reorderPinned([a.id, unpinned.id])).rejects.toThrow('not a pinned bookmark');
    await expect(BrowserBookmarkModel.reorderPinned([a.id, folder.id])).rejects.toThrow('not a pinned bookmark');
    await expect(BrowserBookmarkModel.reorderPinned([a.id, 'bm_missing'])).rejects.toThrow('not a pinned bookmark');
    await expect(BrowserBookmarkModel.reorderPinned(['   '])).rejects.toThrow('non-empty string');

    const afterFailures = (await BrowserBookmarkModel.list())
      .filter(r => r.pinned)
      .sort((x, y) => (x.pinnedPosition ?? 0) - (y.pinnedPosition ?? 0));
    expect(afterFailures.map(r => [r.id, r.pinnedPosition])).toEqual([
      [c.id, 1],
      [a.id, 2],
      [b.id, 3],
    ]);
  });

  // Story: Attempting to pin a folder or store javascript:/data:/malformed sulla-prompt:// URLs is rejected cleanly without breaking existing bookmarks
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (B1; decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2)
  // Catches: folders becoming pinned, pinnedPosition set on unpinned items, or unsafe URLs corrupting browser_bookmarks
  it('rejects folder pinning, invalid pin fields, and unsafe URLs while keeping existing bookmarks intact', async() => {
    const existing = await BrowserBookmarkModel.create({ kind: 'bookmark', title: 'Safe', url: 'https://safe.example', pinned: true });
    const folder = await BrowserBookmarkModel.create({ kind: 'folder', title: 'Dashboards' });

    await expect(BrowserBookmarkModel.create({ kind: 'folder', title: 'Bad', pinned: true })).rejects.toThrow('Folders cannot be pinned');
    await expect(BrowserBookmarkModel.create({ kind: 'folder', title: 'Bad', pinnedPosition: 1 })).rejects.toThrow('Folders cannot be pinned');
    await expect(BrowserBookmarkModel.update(folder.id, { pinned: true })).rejects.toThrow('Folders cannot be pinned');
    await expect(BrowserBookmarkModel.update(folder.id, { pinnedPosition: 2 })).rejects.toThrow('Folders cannot be pinned');

    await expect(BrowserBookmarkModel.create({ kind: 'bookmark', title: 'BadPos', url: 'https://x.example', pinned: false, pinnedPosition: 1 })).rejects.toThrow('requires pinned to be true');
    await expect(BrowserBookmarkModel.create({ kind: 'bookmark', title: 'BadPos', url: 'https://x.example', pinned: true, pinnedPosition: Number.NaN })).rejects.toThrow('finite number');

    await expect(BrowserBookmarkModel.create({ kind: 'bookmark', title: 'XSS', url: 'javascript:alert(1)', pinned: true })).rejects.toThrow('not allowed');
    await expect(BrowserBookmarkModel.create({ kind: 'bookmark', title: 'Data', url: 'data:text/html,hi', pinned: true })).rejects.toThrow('not allowed');
    await expect(BrowserBookmarkModel.create({ kind: 'bookmark', title: 'EmptyPrompt', url: 'sulla-prompt://   ', pinned: true })).rejects.toThrow('empty');
    await expect(BrowserBookmarkModel.update(existing.id, { url: 'javascript:alert(1)' })).rejects.toThrow('not allowed');

    const rows = await BrowserBookmarkModel.list();
    expect(rows.map(r => ({ id: r.id, url: r.url, pinned: r.pinned }))).toEqual([
      { id: existing.id, url: 'https://safe.example/', pinned: true },
      { id: folder.id, url: null, pinned: false },
    ]);
  });
});
